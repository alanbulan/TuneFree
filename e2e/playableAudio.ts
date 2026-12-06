import type { Page } from '@playwright/test';

/** Serve two minutes of valid PCM audio so the browser can verify duration and start playback. */
export async function routePlayableAudio(page: Page, pattern: string) {
  const bytes = 120 * 16000;
  const wav = Buffer.alloc(44 + bytes);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(bytes, 40);
  await page.route(pattern, (route) => {
    const range = route.request().headers().range?.match(/^bytes=(\d+)-(\d*)$/);
    const start = range ? Number(range[1]) : 0;
    const end = range?.[2] ? Math.min(Number(range[2]), wav.length - 1) : wav.length - 1;
    return route.fulfill({
      status: range ? 206 : 200, body: wav.subarray(start, end + 1), contentType: 'audio/wav',
      headers: { 'access-control-allow-origin': '*', 'accept-ranges': 'bytes',
        ...(range ? { 'content-range': `bytes ${start}-${end}/${wav.length}` } : {}) },
    });
  });
}
