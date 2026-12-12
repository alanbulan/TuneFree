import {
  BlobSource, BufferTarget, EncodedAudioPacketSource, EncodedPacketSink,
  FLAC, Input, MP4, Mp4OutputFormat, Output, type EncodedPacket,
} from 'mediabunny';

async function muxFlac(config: AudioDecoderConfig, packets: AsyncIterable<EncodedPacket> | EncodedPacket[], signal: AbortSignal) {
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() });
  try {
    const source = new EncodedAudioPacketSource('flac');
    output.addAudioTrack(source, { decoderConfig: config });
    await output.start();
    for await (const packet of packets) {
      signal.throwIfAborted();
      await source.add(packet);
    }
    await output.finalize();
    signal.throwIfAborted();
    return output.target.buffer!;
  } catch (error) {
    await output.cancel();
    signal.throwIfAborted();
    throw error;
  }
}

async function readFlacTrack(input: Input) {
  const track = await input.getPrimaryAudioTrack();
  const config = await track?.getDecoderConfig();
  if (!track || !config) throw new Error('FLAC 音轨信息不完整');
  return { config, packets: new EncodedPacketSink(track) };
}

export const indexFlacForPlayback = async (file: Blob, signal: AbortSignal): Promise<Blob> => {
  signal.throwIfAborted();
  const input = new Input({ formats: [FLAC], source: new BlobSource(file) });
  const cancel = () => input.dispose();
  signal.addEventListener('abort', cancel, { once: true });
  try {
    const { config, packets } = await readFlacTrack(input);
    const data = await muxFlac(config, packets.packets(), signal);
    return new Blob([data], { type: 'audio/mp4' });
  } finally {
    signal.removeEventListener('abort', cancel);
    input.dispose();
    signal.throwIfAborted();
  }
};

export async function* flacSpectrumSegments(file: Blob, start: number, signal: AbortSignal) {
  const input = new Input({ formats: [MP4], source: new BlobSource(file, { maxCacheSize: 512 * 1024 }) });
  try {
    const { config, packets } = await readFlacTrack(input);
    let current = await packets.getPacket(start);
    while (current && !signal.aborted) {
      const timestamp = current.timestamp;
      const frames: EncodedPacket[] = [];
      do {
        frames.push(current.clone({ timestamp: current.timestamp - timestamp }));
        current = await packets.getNextPacket(current);
        signal.throwIfAborted();
      } while (current && current.timestamp - timestamp < 1);
      yield { timestamp, data: await muxFlac(config, frames, signal) };
    }
  } finally {
    input.dispose();
  }
}
