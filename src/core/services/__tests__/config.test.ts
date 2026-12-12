import { afterEach, describe, expect, it } from 'vitest';
import {
  getLocalServerBase,
  buildLocalServerHeaders,
  LOCAL_SERVER_TOKEN_HEADER,
  localMediaUrl,
  setLocalServerInfo,
} from '../config';

describe('local server config', () => {
  afterEach(() => {
    setLocalServerInfo({ port: 3002, token: '' });
  });

  it('updates all local server URL exports together', () => {
    setLocalServerInfo({ port: 43123, token: 'abc123' });

    expect(getLocalServerBase()).toBe('http://127.0.0.1:43123');
    expect(localMediaUrl('song')).toBe('http://127.0.0.1:43123/api/cors-proxy?token=abc123&url=song');
    expect(buildLocalServerHeaders()).toEqual({ 'x-tunefree-token': 'abc123' });
  });

  it('keeps the complete target in the url query parameter', () => {
    setLocalServerInfo({ port: 43123, token: 'tok' });

    const target = 'https://music.163.com/api?a=1&b=2';
    const parsed = new URL(localMediaUrl(target));

    expect(parsed.searchParams.get('token')).toBe('tok');
    expect(parsed.searchParams.get('url')).toBe(target);
  });

  it('URL-encodes the token inside the proxy prefix', () => {
    setLocalServerInfo({ port: 3010, token: 'a&b=c' });

    expect(localMediaUrl('song')).toBe(
      'http://127.0.0.1:3010/api/cors-proxy?token=a%26b%3Dc&url=song',
    );
  });

  it('falls back to an empty token for browser dev environments', () => {
    expect(localMediaUrl('song')).toBe('http://127.0.0.1:3002/api/cors-proxy?token=&url=song');
    expect(buildLocalServerHeaders()).toEqual({});
  });

  it('exposes the token header only when a token is present', () => {
    setLocalServerInfo({ port: 3002, token: 'deadbeef' });

    expect(buildLocalServerHeaders()).toEqual({
      [LOCAL_SERVER_TOKEN_HEADER]: 'deadbeef',
    });
    expect(LOCAL_SERVER_TOKEN_HEADER).toBe('x-tunefree-token');
  });

  it.each([0, 65536, 1.5, Number.NaN])('rejects invalid port %s', (port) => {
    expect(() => setLocalServerInfo({ port, token: '' })).toThrow(
      'Invalid local server port',
    );
  });
});
