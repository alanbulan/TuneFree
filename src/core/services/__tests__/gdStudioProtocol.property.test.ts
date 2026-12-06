import { createHash } from 'node:crypto';
import * as fc from 'fast-check';
import { expect, it, vi } from 'vitest';
import { propertyConfig } from '../../__tests__/propertyConfig';
import { buildGDStudioRequestBody, calculateMD5 } from '../gdStudioClient';
import { resolveAutosource } from '../gdStudioExtras';

const network = vi.hoisted(() => ({ proxy: vi.fn() }));
vi.mock('../proxy', async original => ({
  ...await original<typeof import('../proxy')>(), proxyFetch: network.proxy,
}));

const text = fc.array(fc.oneof(fc.string({ maxLength: 12 }),
  fc.constantFrom('中文', '🎵', '%20', '%', '+', '&', '=', '|', "'", '(', ')', '\u0000')),
{ maxLength: 40 }).map(parts => parts.join(''));
const md5 = (value: string) => createHash('md5').update(value, 'utf8').digest('hex');

it('the WebView-compatible MD5 matches an independent implementation across UTF-8 and block boundaries', async () => {
  await fc.assert(fc.asyncProperty(text, async value => {
    expect(await calculateMD5(value)).toBe(md5(value));
  }), { ...propertyConfig, examples: [55, 56, 63, 64, 65, 127, 128].flatMap(size => [
    ['a'.repeat(size)], ['歌'.repeat(size)],
  ]) });
});

it('form decoding once recovers every original field while the signature uses the canonical encoded subject', async () => {
  await fc.assert(fc.asyncProperty(text, text, fc.constantFrom('name', 'id', 'types'),
    fc.constantFrom('qq', 'netease', 'kuwo', 'embeat'),
    fc.integer({ min: 1_600_000_000_000, max: 2_000_000_000_000 }),
    async (value, other, field, source, timestamp) => {
      const params = { [field]: value, source, extra: other };
      const before = { ...params };
      const body = await buildGDStudioRequestBody(params, timestamp);
      const decoded = new URLSearchParams(body.toString());
      expect(decoded.get(field)).toBe(value);
      expect(decoded.get('extra')).toBe(other);
      expect(decoded.get('source')).toBe(source === 'qq' ? 'tencent' : source);
      const encoded = encodeURIComponent(value).replace(/['()]/g,
        character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
      expect(decoded.get('s')).toBe(md5(`${String(timestamp).slice(0, 9)}|music.gdstudio.org|20260616|${encoded}`)
        .slice(-8).toUpperCase());
      expect(params).toEqual(before);
    }), propertyConfig);
});

it('an explicit nonempty signature is preserved without additional encoding', async () => {
  await fc.assert(fc.asyncProperty(text.filter(value => value.length > 0), text, async (signature, name) => {
    const body = await buildGDStudioRequestBody({ name, s: signature }, 1_800_000_000_000);
    expect(new URLSearchParams(body.toString()).get('s')).toBe(signature);
  }), propertyConfig);
});

it('autosource preserves raw names through its complete signed POST request', async () => {
  vi.stubGlobal('fetch', vi.fn(async () => new Response('1800000000')));
  vi.spyOn(Date, 'now').mockReturnValue(1_800_000_000_000);
  network.proxy.mockImplementation(async () => new Response(JSON.stringify({ url: 'https://audio.test/full.mp3' })));
  try {
    await fc.assert(fc.asyncProperty(text, text, text, async (name, artist, album) => {
      network.proxy.mockClear();
      await expect(resolveAutosource({ name, artist, album, source: 'embeat' })).resolves.toMatchObject({
        url: 'https://audio.test/full.mp3',
      });
      expect(network.proxy).toHaveBeenCalledOnce();
      const request = network.proxy.mock.calls[0][1];
      expect(request.method).toBe('POST');
      const body = new URLSearchParams(request.body);
      const subject = [name, ...(artist ? [artist] : []), ...(album ? [album] : [])].join(' | ');
      expect(body.get('name')).toBe(subject);
      const encoded = encodeURIComponent(subject).replace(/['()]/g,
        character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`);
      expect(body.get('s')).toBe(md5(`180000000|music.gdstudio.org|20260616|${encoded}`).slice(-8).toUpperCase());
    }), propertyConfig);
  } finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); }
});
