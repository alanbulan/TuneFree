import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// 与 resolver.test.ts 相同的隔离方式：屏蔽平台模块，只验证解析编排。
vi.mock('../netease', () => ({ searchNetease: vi.fn(), fetchNeteaseLyrics: vi.fn() }));
vi.mock('../qq', () => ({ searchQQ: vi.fn(), fetchQQLyrics: vi.fn(), qqMusicuFetch: vi.fn() }));
vi.mock('../kuwo', () => ({ searchKuwo: vi.fn(), fetchKuwoLyrics: vi.fn() }));
vi.mock('../kugou', () => ({ searchKugou: vi.fn() }));
vi.mock('../migu', () => ({ searchMigu: vi.fn() }));

import { getLyrics, getSongPlaybackUrl, parseSongFull } from '../resolver';
import { fetchNativeLyrics } from '../sources/nativeLyrics';
import { fetchNeteaseLyrics, searchNetease } from '../netease';
import { searchQQ } from '../qq';
import { searchKuwo } from '../kuwo';
import { searchKugou } from '../kugou';
import { searchMigu } from '../migu';
import { BUILTIN_PROVIDERS } from '../sources/builtin';
import { nativeProvider } from '../sources/nativeProvider';
import { registerBuiltinProviders, setCustomProviders } from '../sources/registry';
import type { MusicProvider } from '../sources/types';

const songMeta = {
  name: '江南',
  artist: '林俊杰',
  album: '第二天堂',
  pic: '',
  picId: '',
  urlId: '',
  lyricId: '',
};

const provider = (overrides: Partial<MusicProvider> = {}): MusicProvider => ({
  kind: 'lx',
  id: 'lx:script',
  label: '自定义音源',
  platforms: [],
  getUrl: async () => null,
  ...overrides,
});

const register = (platform: string, entry: Partial<MusicProvider>): void => {
  setCustomProviders([
    {
      provider: provider({ platforms: [platform], ...entry }),
      platform,
    },
  ]);
};

describe('自定义音源接入解析链路', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.clearAllMocks();
    setCustomProviders([]);
    fetchMock = vi.fn(async () => new Response(JSON.stringify({ url: 'https://native.test/x.mp3' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.mocked(searchNetease).mockResolvedValue([]);
    vi.mocked(searchQQ).mockResolvedValue([]);
    vi.mocked(searchKuwo).mockResolvedValue([]);
    vi.mocked(searchKugou).mockResolvedValue([]);
    vi.mocked(searchMigu).mockResolvedValue([]);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    registerBuiltinProviders(BUILTIN_PROVIDERS);
    setCustomProviders([]);
    vi.restoreAllMocks();
  });

  it('命中自定义音源后立即返回，不再请求内置接口', async () => {
    register('netease', { getUrl: async () => 'https://custom.test/a.mp3' });

    await expect(getSongPlaybackUrl(1, 'netease', '320k', songMeta)).resolves.toEqual({ url: 'https://custom.test/a.mp3', quality: '320k' });
    expect(fetchMock).not.toHaveBeenCalled();

    // 其它平台没有自定义音源，仍走内置解析。
    await expect(getSongPlaybackUrl(2, 'qq', '320k', songMeta)).resolves.toEqual({ url: 'https://native.test/x.mp3', quality: '320k' });
    expect(fetchMock).toHaveBeenCalled();
  });

  it('自定义音源失败先尝试同平台原生解析', async () => {
    register('netease', {
      getUrl: async () => {
        throw new Error('源接口 500');
      },
    });
    vi.mocked(searchQQ).mockResolvedValue([
      { id: 'qq-1', name: '江南', artist: '林俊杰', album: '', source: 'qq' },
    ]);

    await expect(getSongPlaybackUrl(1, 'netease', '320k', songMeta)).resolves.toEqual({ url: 'https://native.test/x.mp3', quality: '320k' });
    // 同平台可用时，不再跨平台匹配其他版本。
    const requested = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(requested.some((url) => url.includes('platform=netease'))).toBe(true);
    expect(requested.some((url) => url.includes('platform=qq'))).toBe(false);
  });

  it.each([false, true])('被排除的地址不能把自己的音质传给下个音源（预加载 %s）', async (isPreload) => {
    const rejected = 'https://custom.test/rejected.mp3';
    register('netease', { getUrl: async (request) => {
      request.onResolvedQuality?.('flac');
      return rejected;
    } });
    const url = 'https://native.test/full.mp3';
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({ url, quality: '128k' })));
    const options = { isPreload, rejectedUrls: [rejected], deferMetadata: true };
    await expect(parseSongFull(1, 'netease', '320k', songMeta, options)).resolves.toMatchObject({
      url, playbackQuality: '128k',
    });
    await expect(getSongPlaybackUrl(1, 'netease', '320k', songMeta, options)).resolves.toEqual({ url, quality: '128k' });
  });

  it('旧 JOOX 歌名用简体跨源搜索，排除同名翻唱和 Live 版并保留原录音身份', async () => {
    const target = { name: '不能説的祕密', artist: '周杰倫', album: '不能説的·祕密' };
    vi.mocked(searchQQ).mockImplementation(async (query) => query === '不能说的秘密 周杰伦' ? [
      { id: 'cover', source: 'qq', name: '不能说的秘密', artist: '另一位', album: '' },
      { id: 'live', source: 'qq', name: '不能说的秘密（Live）', artist: '周杰伦', album: '' },
      { id: 'original', source: 'qq', name: '不能说的秘密', artist: '周杰伦', album: '不能说的秘密', durationSeconds: 296 },
    ] : []);
    const verifyMedia = vi.fn(async () => 296);
    const parsed = await parseSongFull('joox-id', 'joox', '128k', target, { deferMetadata: true, verifyMedia });
    expect(parsed).toMatchObject({ resolvedSource: 'qq', resolvedId: 'original', resolvedSongMeta: { durationSeconds: 296 } });
    expect(verifyMedia).toHaveBeenCalledWith('https://native.test/x.mp3', 296, expect.any(AbortSignal));
    expect(target).toEqual({ name: '不能説的祕密', artist: '周杰倫', album: '不能説的·祕密' });
  });

  it('旧收藏缺少时长时，跨源换源不信任 60 秒候选元数据，拒绝 1 分钟试听并改选整曲', async () => {
    const oldFavorite = { name: '晴天', artist: '周杰伦', album: '叶惠美' };
    vi.mocked(searchQQ).mockResolvedValue([
      { id: 'trial-60', source: 'qq', name: '晴天', artist: '周杰伦', album: '叶惠美', durationSeconds: 60 },
      { id: 'full-269', source: 'qq', name: '晴天', artist: '周杰伦', album: '叶惠美', durationSeconds: 269 },
    ]);
    fetchMock.mockImplementation(async (input) => {
      const id = new URL(String(input)).searchParams.get('id');
      return new Response(JSON.stringify({ url: `https://native.test/${id}.mp3` }));
    });
    const verifyMedia = vi.fn(async (url: string, expected?: number) => {
      if (url.includes('trial-60')) {
        // 模拟真实 60 秒音频：由于不应传入 expected=60，未核验短音频必须被拒。
        expect(expected).toBeUndefined();
        throw new Error('音频只有 60 秒，无法确认是整曲，已跳过');
      }
      expect(expected).toBe(269);
      return 269;
    });

    const parsed = await parseSongFull('old-id', 'joox', '320k', oldFavorite, { deferMetadata: true, verifyMedia });
    expect(parsed).toMatchObject({ resolvedSource: 'qq', resolvedId: 'full-269', url: 'https://native.test/full-269.mp3' });
    expect(verifyMedia).toHaveBeenCalledTimes(2);
  });

  it('自定义音源已有真实逐字时立即使用，不再请求原生歌词', async () => {
    const lyrics = '[1000,1000](1000,500,0)自定义(1500,500,0)歌词';
    register('netease', { getLyrics: async () => lyrics });

    await expect(getLyrics(1, 'netease', songMeta)).resolves.toBe(lyrics);
    expect(fetchNeteaseLyrics).not.toHaveBeenCalled();
  });

  it('空平台ID只使用姓名和真实录音时长的外部兜底，不向平台发空ID请求', async () => {
    const platformLyrics = vi.fn(async () => '平台不应调用');
    register('netease', { getLyrics: platformLyrics });
    fetchMock.mockImplementation(async () => new Response(JSON.stringify({
      trackName: '江南', artistName: '林俊杰', albumName: '第二天堂', duration: 268,
      syncedLyrics: '[00:01]风到这里就是粘',
    })));
    await expect(getLyrics('', 'netease', { ...songMeta, durationSeconds: 268 })).resolves.toBe('[00:01]风到这里就是粘');
    expect(platformLyrics).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(String(fetchMock.mock.calls[0][0])).toContain('lrclib.net/api/get');
  });

  it('自定义音源提供封面时填充缺失的封面', async () => {
    register('netease', {
      getUrl: async () => 'https://custom.test/a.mp3',
      getPic: async () => 'https://custom.test/cover.jpg',
    });

    await expect(parseSongFull(1, 'netease', '320k', songMeta)).resolves.toMatchObject({
      url: 'https://custom.test/a.mp3',
      pic: 'https://custom.test/cover.jpg',
    });
  });

  it('延后元数据的播放解析不等待封面，也不请求歌词', async () => {
    const getPic = vi.fn(async () => 'https://custom.test/cover.jpg');
    const getLyrics = vi.fn(async () => '歌词');
    register('netease', { getUrl: async () => 'https://custom.test/a.mp3', getPic, getLyrics });
    await expect(parseSongFull(1, 'netease', '320k', songMeta, { deferMetadata: true })).resolves.toMatchObject({
      url: 'https://custom.test/a.mp3', pic: '', lrc: '',
    });
    expect(getPic).not.toHaveBeenCalled();
    expect(getLyrics).not.toHaveBeenCalled();
  });

  it('自定义歌词接收歌曲 id、独立歌词 id 与当前播放音质', async () => {
    const customLyrics = vi.fn(async () => '歌词');
    register('netease', { getLyrics: customLyrics });
    await getLyrics('song-id', 'netease', { ...songMeta, lyricId: 'lyric-id' }, { quality: 'flac' });
    expect(customLyrics).toHaveBeenCalledWith(expect.objectContaining({ id: 'song-id', lyricId: 'lyric-id', quality: 'flac' }));
  });

  it('SEC-6：被拒绝的回环地址不会回退为原始 url 用于播放或下载', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ url: 'http://127.0.0.1:3002/api/secret' }), { status: 200 }));
    register('kugou', {
      getUrl: async () => 'http://127.0.0.1:3002/api/secret',
      nameMatch: true,
    });
    await expect(getSongPlaybackUrl('42', 'netease', '320k', songMeta)).resolves.toBeNull();
  });

  it('按歌名匹配兜底：缺 id 时使用开启该能力的音源，并保留原曲目身份', async () => {
    // 让内置解析先失败，才会走到跨源兜底的末段。
    fetchMock.mockResolvedValue(new Response('{}', { status: 200 }));
    register('kugou', {
      getUrl: async (request) => {
        if (request.id !== '') return null;
        request.onResolvedQuality?.('128k');
        return 'https://custom.test/by-name.mp3';
      },
      nameMatch: true,
    });

    await expect(parseSongFull('42', 'netease', '320k', songMeta)).resolves.toMatchObject({
      url: 'https://custom.test/by-name.mp3',
      playbackQuality: '128k',
      resolvedSource: 'netease',
      resolvedId: '42',
    });
  });

  it('刚刚播放失败的地址贯穿到音源请求，按歌名匹配也不再采用它', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 200 }));
    const byName = vi.fn(async () => 'https://custom.test/by-name.mp3');
    register('kugou', { getUrl: byName, nameMatch: true });

    await expect(getSongPlaybackUrl('42', 'netease', '320k', songMeta, {
      rejectedUrls: ['https://custom.test/by-name.mp3'],
    })).resolves.toBeNull();
    expect(byName).toHaveBeenCalled();

    const direct = vi.fn(async () => 'https://custom.test/direct.mp3');
    register('netease', { getUrl: direct });
    await parseSongFull('42', 'netease', '320k', songMeta, { forceRefresh: true, rejectedUrls: ['https://dead.test/a.mp3'] });
    expect(direct).toHaveBeenCalledWith(expect.objectContaining({
      forceRefresh: true, rejectedUrls: ['https://dead.test/a.mp3'],
    }));
  });

  it('按歌名匹配兜底：失败、抛错与无候选都不影响最终结果', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 200 }));
    register('kugou', { getUrl: async () => null, nameMatch: true });
    await expect(getSongPlaybackUrl('42', 'netease', '320k', songMeta)).resolves.toBeNull();

    register('kugou', {
      getUrl: async () => {
        throw new Error('按歌名匹配炸了');
      },
      nameMatch: true,
    });
    await expect(getSongPlaybackUrl('42', 'netease', '320k', songMeta)).resolves.toBeNull();

    register('kugou', { getUrl: async () => 'https://custom.test/by-name.mp3' });
    await expect(getSongPlaybackUrl('42', 'netease', '320k', songMeta)).resolves.toBeNull();

    setCustomProviders([]);
    await expect(getSongPlaybackUrl('42', 'netease', '320k', { ...songMeta, name: '' })).resolves.toBeNull();
  });

  it('跨源兜底：只有启用了 kg / mg 自定义音源时才去搜这两个平台', async () => {
    // 让内置解析先失败，才会走到跨源兜底。
    fetchMock.mockResolvedValue(new Response('{}', { status: 200 }));
    // 没有自定义音源：兜底不去搜索酷狗/咪咕
    await expect(getSongPlaybackUrl('42', 'qq', '320k', songMeta)).resolves.toBeNull();
    expect(searchKugou).not.toHaveBeenCalled();
    expect(searchMigu).not.toHaveBeenCalled();

    vi.mocked(searchKugou).mockResolvedValue([
      { id: 'KUGOU_HASH', source: 'kugou', name: '江南', artist: '林俊杰', album: '', hash: 'KUGOU_HASH' },
    ]);
    register('kugou', { getUrl: async (request) => (request.platform === 'kugou' ? 'https://custom.test/kg.mp3' : null) });

    await expect(getSongPlaybackUrl('42', 'qq', '320k', songMeta)).resolves.toEqual({ url: 'https://custom.test/kg.mp3', quality: '320k' });
    expect(searchKugou).toHaveBeenCalled();
    // 咪咕没有启用自定义音源，仍然不会被搜索
    expect(searchMigu).not.toHaveBeenCalled();
  });

  it('没有任何可搜索的兜底平台时，直接走按歌名匹配', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 200 }));
    // 只留解析能力、拿掉所有搜索声明，模拟「兜底无候选」的极端注册表状态
    registerBuiltinProviders([{ ...nativeProvider, searchPlatforms: [] }]);
    register('kugou', {
      getUrl: async (request) => (request.id === '' ? 'https://custom.test/by-name.mp3' : null),
      nameMatch: true,
    });

    await expect(getSongPlaybackUrl('42', 'netease', '320k', songMeta)).resolves.toEqual({
      url: 'https://custom.test/by-name.mp3', quality: '320k',
    });
    expect(searchKugou).not.toHaveBeenCalled();
    expect(searchNetease).not.toHaveBeenCalled();
  });

  it('歌词缓存命中时不再触发平台请求', async () => {
    vi.mocked(fetchNeteaseLyrics).mockResolvedValue('[00:00]歌词');

    await expect(fetchNativeLyrics(7, 'netease')).resolves.toBe('[00:00]歌词');
    await expect(fetchNativeLyrics(7, 'netease')).resolves.toBe('[00:00]歌词');
    expect(fetchNeteaseLyrics).toHaveBeenCalledTimes(1);
  });
});
