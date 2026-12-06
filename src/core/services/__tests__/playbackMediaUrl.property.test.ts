import * as fc from 'fast-check';
import { afterEach, describe, expect, it } from 'vitest';
import { propertyConfig } from '@/core/__tests__/propertyConfig';
import { setLocalServerInfo } from '@/core/services/config';
import { PLAYBACK_PROXY_HOSTS, normalizeProxyPlayableUrl } from '@/core/services/playbackMediaUrl';
import { stableMusicUrl } from '@/core/services/musicUrl';

const opaque = fc.array(fc.constantFrom('a', 'Z', '0', '+', '%2F', '%26', '=', '_', '-', '.'),
  { maxLength: 30 }).map(parts => parts.join(''));

afterEach(() => setLocalServerInfo({ port: 3002, token: '' }));

describe('playback URL properties', () => {
  it('preserves opaque signed queries through nested proxies and session replacement', () => {
    fc.assert(fc.property(fc.constantFrom(...PLAYBACK_PROXY_HOSTS), opaque,
      fc.string({ maxLength: 30 }), fc.integer({ min: 1024, max: 65535 }),
      fc.integer({ min: 0, max: 6 }), (host, signature, token, port, nesting) => {
        const upstream = `https://stream.${host}/a%2Fb.mp3?sig=${signature}&empty=&key=x%26y&key=second`;
        let nested = upstream;
        for (let depth = 0; depth < nesting; depth += 1) {
          nested = `http://localhost:3002/api/cors-proxy?token=old&url=${encodeURIComponent(nested)}`;
        }
        setLocalServerInfo({ port, token });
        const playable = normalizeProxyPlayableUrl(nested);
        const parsed = new URL(playable);
        expect(parsed.hostname).toBe('127.0.0.1');
        expect(parsed.port).toBe(String(port));
        expect(parsed.searchParams.get('url')).toBe(upstream);
        expect(parsed.searchParams.get('token')).toBe(token);
        expect(stableMusicUrl(playable)).toBe(upstream);
        expect(normalizeProxyPlayableUrl(playable)).toBe(playable);
      }), propertyConfig);
  });

  it('lookalike domains and userinfo never acquire trusted-CDN proxy treatment', () => {
    fc.assert(fc.property(fc.constantFrom(...PLAYBACK_PROXY_HOSTS), opaque, (host, signature) => {
      const values = [
        `https://${host}.example.com/a?sig=${signature}`,
        `https://${host}@example.com/a?sig=${signature}`,
        `https://not${host}invalid/a?sig=${signature}`,
        `ftp://${host}/a?sig=${signature}`,
      ];
      for (const value of values) expect(normalizeProxyPlayableUrl(value)).toBe(value);
    }), propertyConfig);
  });
});
