import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getSongPlaybackUrl, parseSongFull } from '../resolver';
import { registerBuiltinProviders, setCustomProviders } from '../sources/registry';
import { BUILTIN_PROVIDERS } from '../sources/builtin';
const account = vi.hoisted(() => vi.fn());
vi.mock('../accountResolution', () => ({ resolveAccountUrl: account }));
const script = { kind: 'lx' as const, id: 'lx:fixture', label: 'fixture', platforms: ['netease'],
  getUrl: vi.fn(), getLyrics: vi.fn(), getPic: vi.fn() };
beforeEach(() => {
  vi.resetAllMocks(); registerBuiltinProviders([]); setCustomProviders([{ platform: 'netease', provider: script }]);
  script.getUrl.mockResolvedValue('https://script.test/a.mp3'); script.getLyrics.mockResolvedValue('歌词'); script.getPic.mockResolvedValue('封面');
  account.mockResolvedValue({ url: 'https://m701.music.126.net/account.mp3', quality: '128k', state: 'connected' });
});
afterEach(() => { registerBuiltinProviders(BUILTIN_PROVIDERS); setCustomProviders([]); });
it('playback and download prefer the account and its actual quality', async () => {
  expect(await getSongPlaybackUrl(1, 'netease', '320k')).toEqual({ url: 'https://m701.music.126.net/account.mp3', quality: '128k' });
  expect(await parseSongFull(1, 'netease', '320k', { pic: 'https://cover.test/a.jpg', lyricId: 'LRC' }, { deferMetadata: true }))
    .toMatchObject({ url: 'https://m701.music.126.net/account.mp3', playbackAccount: 'netease', playbackQuality: '128k', lrc: '', pic: 'https://cover.test/a.jpg', resolvedLyricId: 'LRC' });
  expect(script.getUrl).not.toHaveBeenCalled();
  expect(script.getLyrics).not.toHaveBeenCalled();
  expect(script.getPic).not.toHaveBeenCalled();
  setCustomProviders([]);
  expect(await getSongPlaybackUrl(1, 'netease')).toEqual({ url: 'https://m701.music.126.net/account.mp3', quality: '128k' });
});
it('account resolution keeps existing lyrics and missing quality optional', async () => {
  account.mockResolvedValue({ url: 'https://m701.music.126.net/account.mp3' });
  const result = await parseSongFull(1, 'netease');
  expect(result).toMatchObject({ lrc: '歌词', pic: '' });
  expect(result?.playbackQuality).toBeUndefined();
  expect(await getSongPlaybackUrl(1, 'netease', 'flac')).toEqual({ url: 'https://m701.music.126.net/account.mp3', quality: 'flac' });
});
it('unavailable and rejected account URLs continue to the next script once per request', async () => {
  const options = { rejectedUrls: ['https://m701.music.126.net/account.mp3'], deferMetadata: true };
  expect(await parseSongFull(1, 'netease', '320k', undefined, options)).toMatchObject({ url: 'https://script.test/a.mp3' });
  expect(await getSongPlaybackUrl(1, 'netease', '320k', undefined, options)).toEqual({ url: 'https://script.test/a.mp3', quality: '320k' });
  expect(script.getUrl).toHaveBeenCalledTimes(2);
  account.mockResolvedValue({ url: null, message: '账号已失效' });
  script.getUrl.mockResolvedValue(null); script.getPic.mockResolvedValue('');
  expect(await parseSongFull(1, 'netease', '320k', undefined, { deferMetadata: true })).toMatchObject({ url: null, playbackNotice: '账号已失效' });
  expect(await parseSongFull(1, 'netease')).toMatchObject({ playbackNotice: '账号已失效' });
});
it('cross-platform matching keeps the account and actual quality of the song that starts playback', async () => {
  setCustomProviders([]);
  registerBuiltinProviders([{ kind: 'native', id: 'fixture:qq', label: 'QQ fixture', platforms: ['qq'],
    searchPlatforms: ['qq'], fallback: true,
    search: async () => [{ id: 'QQMID', source: 'qq', name: '同一首歌', artist: '同一歌手', album: '专辑' }] }]);
  account.mockImplementation(async (request) => request.platform === 'qq'
    ? { url: 'https://ws.stream.qqmusic.qq.com/account.mp3', quality: '128k', state: 'connected' }
    : { url: null, quality: null, state: 'not_connected' });
  expect(await parseSongFull(1, 'netease', '320k', { name: '同一首歌', artist: '同一歌手' }, { deferMetadata: true }))
    .toMatchObject({ resolvedSource: 'qq', resolvedId: 'QQMID', playbackAccount: 'qq', playbackQuality: '128k' });
  expect(await getSongPlaybackUrl(1, 'netease', '320k', { name: '同一首歌', artist: '同一歌手' }))
    .toEqual({ url: 'https://ws.stream.qqmusic.qq.com/account.mp3', quality: '128k' });
});

it('试播账号地址会让位给同一首歌可核验的来源', async () => {
  setCustomProviders([]);
  registerBuiltinProviders([{ ...script, kind: 'native', id: 'native-fixture' }]);
  const verifyMedia = vi.fn(async (url: string) => {
    if (url.includes('/account.mp3')) throw new Error('只有试听');
    return 231;
  });
  expect(await parseSongFull(1, 'netease', '320k', { durationSeconds: 231 }, { deferMetadata: true, verifyMedia }))
    .toMatchObject({ url: 'https://script.test/a.mp3' });
  expect(verifyMedia.mock.calls.map(([url]) => url)).toEqual([
    'https://m701.music.126.net/account.mp3', 'https://script.test/a.mp3',
  ]);
});

it('SEC-6：账号返回被拦截的本地回环地址时不会回退为原地址播放', async () => {
  account.mockResolvedValue({ url: 'http://127.0.0.1:3002/api/secret', quality: '320k', state: 'connected' });
  script.getUrl.mockResolvedValue(null);
  expect(await getSongPlaybackUrl(1, 'netease', '320k')).toBeNull();
});

it.each([parseSongFull, getSongPlaybackUrl])('取消后不再尝试下一音源或接收迟到的账号地址', async (resolve) => {
  const controller = new AbortController();
  const verifyMedia = vi.fn(async () => { controller.abort(); return 230; });
  await expect(resolve(1, 'netease', '320k', { name: '歌曲' }, { signal: controller.signal, verifyMedia }))
    .rejects.toMatchObject({ name: 'AbortError' });
  expect(verifyMedia).toHaveBeenCalledOnce();
  expect(script.getUrl).not.toHaveBeenCalled();
});

it.each([parseSongFull, getSongPlaybackUrl])('酷我账号和下载保留上游签名原址，不传回环令牌', async (resolve) => {
  const url = 'http://sycdn.kuwo.cn/music.flac?sig=a%2Fb+c&key=1&key=2';
  account.mockResolvedValue({ url, quality: 'flac' });
  await expect(resolve(1, 'kuwo', 'flac', undefined, { deferMetadata: true })).resolves.toMatchObject({ url });
});
