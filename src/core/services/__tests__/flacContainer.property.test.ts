// @vitest-environment node
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { BlobSource, EncodedPacketSink, FLAC, Input, MP4, type EncodedPacket } from 'mediabunny';
import { indexFlacForPlayback } from '../flacContainer';

describe('无损容器与时间轴不变量', () => {
  it('重新封装保留每个压缩帧、采样率和总时长，任意跳转定位到同一帧', async () => {
    const file = new Blob([new Uint8Array(readFileSync(new URL('../../../../scripts/fixtures/audio-clock.flac', import.meta.url)))]);
    const result = await indexFlacForPlayback(file, new AbortController().signal);
    const input = new Input({ formats: [FLAC], source: new BlobSource(file) });
    const output = new Input({ formats: [MP4], source: new BlobSource(result) });
    try {
      const original = (await input.getPrimaryAudioTrack())!;
      const indexed = (await output.getPrimaryAudioTrack())!;
      expect(indexed.codec).toBe('flac');
      expect(await indexed.getDecoderConfig()).toEqual(await original.getDecoderConfig());
      expect(await indexed.getSampleRate()).toBe(44100);
      expect(await indexed.getNumberOfChannels()).toBe(1);
      expect(await output.computeDuration()).toBeCloseTo(12, 8);
      const source = new EncodedPacketSink(original), target = new EncodedPacketSink(indexed);
      const before: EncodedPacket[] = [], after: EncodedPacket[] = [];
      for await (const packet of source.packets()) before.push(packet);
      for await (const packet of target.packets()) after.push(packet);
      expect(after).toHaveLength(before.length);
      after.forEach((packet, i) => {
        expect(packet.data).toEqual(before[i]!.data);
        expect(packet.timestamp).toBeCloseTo(before[i]!.timestamp, 8);
        expect(packet.duration).toBeCloseTo(before[i]!.duration, 8);
      });
      await fc.assert(fc.asyncProperty(fc.double({ min: 0, max: 11.99, noNaN: true }), async (time) => {
        const a = await source.getPacket(time), b = await target.getPacket(time);
        expect(b?.data).toEqual(a?.data);
        expect(b?.timestamp).toBeCloseTo(a!.timestamp, 8);
      }), { numRuns: 100, seed: 5120348 });
    } finally { input.dispose(); output.dispose(); }
  });
});
