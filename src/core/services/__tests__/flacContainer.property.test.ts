// @vitest-environment node
import { readFileSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import * as fc from 'fast-check';
import { BlobSource, EncodedAudioPacketSource, EncodedPacketSink, FLAC, Input, MP4, type EncodedPacket } from 'mediabunny';
import { flacSpectrumSegments, indexFlacForPlayback } from '../flacContainer';

describe('无损容器与时间轴不变量', () => {
  it('写入帧失败时不发布残缺容器，原始输入可以重新封装', async () => {
    const file = new Blob([new Uint8Array(readFileSync(new URL('../../../../scripts/fixtures/audio-clock.flac', import.meta.url)))]);
    const signal = new AbortController().signal;
    const write = vi.spyOn(EncodedAudioPacketSource.prototype, 'add').mockRejectedValueOnce(new Error('帧写入失败'));
    try {
      await expect(indexFlacForPlayback(file, signal)).rejects.toThrow('帧写入失败');
    } finally { write.mockRestore(); }
    expect((await indexFlacForPlayback(file, signal)).size).toBeGreaterThan(0);
  });

  it('从跳转所在帧开始分段，保留完整帧和时间，取消后不再产出片段', async () => {
    const file = new Blob([new Uint8Array(readFileSync(new URL('../../../../scripts/fixtures/audio-clock.flac', import.meta.url)))]);
    const controller = new AbortController();
    const indexed = await indexFlacForPlayback(file, controller.signal);
    const input = new Input({ formats: [MP4], source: new BlobSource(indexed) });
    try {
      const sink = new EncodedPacketSink((await input.getPrimaryAudioTrack())!);
      let frame = await sink.getPacket(8.2);
      for await (const { timestamp, data } of flacSpectrumSegments(indexed, 8.2, controller.signal)) {
        expect(timestamp).toBe(frame?.timestamp);
        const part = new Input({ formats: [MP4], source: new BlobSource(new Blob([data])) });
        try {
          const duration = await part.computeDuration();
          expect(duration).toBeGreaterThan(0);
          expect(duration).toBeLessThan(1.1);
          const packets = new EncodedPacketSink((await part.getPrimaryAudioTrack())!);
          for await (const packet of packets.packets()) {
            expect(packet.timestamp + timestamp).toBeCloseTo(frame!.timestamp, 6);
            expect(packet.data).toEqual(frame!.data);
            frame = await sink.getNextPacket(frame!);
          }
        } finally { part.dispose(); }
      }
      expect(frame).toBeNull();
      const segments = flacSpectrumSegments(indexed, 0, controller.signal);
      expect((await segments.next()).done).toBe(false);
      controller.abort();
      expect((await segments.next()).done).toBe(true);
    } finally { input.dispose(); }
  });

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
