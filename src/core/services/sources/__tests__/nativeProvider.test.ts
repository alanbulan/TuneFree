import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { NATIVE_PLATFORMS, nativeProvider } from '../nativeProvider';

describe('nativeProvider', () => {
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    fetchMock = vi.fn(async () => new Response(JSON.stringify({ url: 'https://cdn.test/a.mp3' }), { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('只认内置解析支持的平台', () => {
    expect(NATIVE_PLATFORMS).toEqual(['netease', 'qq', 'kuwo']);
    expect(nativeProvider.platforms).toEqual(['netease', 'qq', 'kuwo']);
  });

  it('不支持的平台直接返回 null，不发起请求', async () => {
    await expect(nativeProvider.getUrl!({ platform: 'kugou', id: 1, quality: '320k' })).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('只有真实酷我 ID 参与封面查询，不同来源同 ID 不共用封面', async () => {
    fetchMock.mockResolvedValueOnce(new Response('https://img.test/9.jpg'));
    const request = { id: 9, platform: 'kuwo', quality: '320k' };
    expect(await nativeProvider.getPic!(request)).toBe('https://img.test/9.jpg');
    expect(await nativeProvider.getPic!({ ...request, platform: 'qq' })).toBe('');
    expect(await nativeProvider.getPic!({ ...request, id: 'temp_song' })).toBe('');
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('原生解析返回源地址，播放器再按媒体用途决定代理', async () => {
    const url = 'http://media.kuwo.cn/song.flac';
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ url })));
    expect(await nativeProvider.getUrl!({ platform: 'kuwo', id: 9, quality: 'flac' })).toBe(url);
  });

  it('取消后的歌曲不再发歌词请求', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(nativeProvider.getLyrics!({ platform: 'kuwo', id: 9, quality: '320k', signal: controller.signal }))
      .rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('支持平台返回规范化后的地址', async () => {
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ url: 'https://cdn.test/a.mp3', quality: '128k' })));
    const onResolvedQuality = vi.fn();
    await expect(nativeProvider.getUrl!({ platform: 'qq', id: 'mid-1', quality: '320k', onResolvedQuality })).resolves.toBe(
      'https://cdn.test/a.mp3',
    );
    expect(String(fetchMock.mock.calls[0][0])).toContain('platform=qq');
    expect(onResolvedQuality).toHaveBeenCalledWith('128k');
  });

  it('QQ 曲目 MID 和媒体文件 MID 分别传入原生解析', async () => {
    await nativeProvider.getUrl!({ platform: 'qq', id: 'song-mid', strMediaMid: 'media-mid', quality: '320k' });
    const url = String(fetchMock.mock.calls[0][0]);
    expect(url).toContain('id=song-mid');
    expect(url).toContain('mediaMid=media-mid');
  });

  it('搜索与榜单：只认自己声明的平台', async () => {
    await expect(nativeProvider.search!('词', 'kugou', 1, 5)).resolves.toEqual([]);
    await expect(nativeProvider.topLists!('kugou')).resolves.toEqual([]);
    await expect(nativeProvider.topListDetail!(1, 'kugou')).resolves.toEqual([]);
  });

  it('没有可播放地址时返回 null', async () => {
    fetchMock.mockResolvedValue(new Response('{}', { status: 200 }));
    await expect(nativeProvider.getUrl!({ platform: 'netease', id: 1, quality: '320k' })).resolves.toBeNull();

    fetchMock.mockResolvedValue(new Response('{}', { status: 500 }));
    await expect(nativeProvider.getUrl!({ platform: 'netease', id: 1, quality: '320k' })).resolves.toBeNull();

    fetchMock.mockResolvedValue(new Response(JSON.stringify({ url: 'http://127.0.0.1:3002/api/secret' }), { status: 200 }));
    await expect(nativeProvider.getUrl!({ platform: 'netease', id: 1, quality: '320k' })).resolves.toBeNull();
  });
});
