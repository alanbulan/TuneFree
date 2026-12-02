import type { Page } from '@playwright/test';

/** Serve two minutes of valid PCM audio so the browser can verify duration and start playback. */
export async function routePlayableAudio(page: Page, pattern: string) {
  const bytes = 120 * 16000;
  const wav = Buffer.alloc(44 + bytes);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(8000, 24); wav.writeUInt32LE(16000, 28); wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34);
  wav.write('data', 36); wav.writeUInt32LE(bytes, 40);
  await page.route(pattern, (route) => route.fulfill({
    body: wav, contentType: 'audio/wav', headers: { 'access-control-allow-origin': '*' },
  }));
}
