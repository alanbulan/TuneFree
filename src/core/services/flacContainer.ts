import {
  BlobSource, BufferTarget, EncodedAudioPacketSource, EncodedPacketSink,
  FLAC, Input, Mp4OutputFormat, Output,
} from 'mediabunny';

/** Copy compressed FLAC frames into an indexed container. No decoding, resampling or re-encoding. */
export const indexFlacForPlayback = async (file: Blob, signal: AbortSignal): Promise<Blob> => {
  signal.throwIfAborted();
  const input = new Input({ formats: [FLAC], source: new BlobSource(file) });
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: 'in-memory' }), target: new BufferTarget() });
  const cancel = () => { input.dispose(); void output.cancel(); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    const track = await input.getPrimaryAudioTrack();
    const config = await track?.getDecoderConfig();
    if (!track || !config) throw new Error('FLAC 音轨信息不完整');
    const source = new EncodedAudioPacketSource('flac');
    output.addAudioTrack(source, { decoderConfig: config });
    await output.start();
    for await (const packet of new EncodedPacketSink(track).packets()) {
      signal.throwIfAborted();
      await source.add(packet);
    }
    await output.finalize();
    signal.throwIfAborted();
    return new Blob([output.target.buffer!], { type: 'audio/mp4' });
  } catch (error) {
    await output.cancel();
    signal.throwIfAborted();
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    input.dispose();
  }
};
