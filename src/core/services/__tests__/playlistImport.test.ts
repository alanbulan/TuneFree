import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../proxy', () => ({ proxyFetch: vi.fn(), proxyFetchJson: vi.fn(), proxyFetchJsonWithValidator: vi.fn() }));
vi.mock('../qq', () => ({ qqMusicuFetch: vi.fn() }));
import { importPlaylist, PlaylistImportError, getPlaylistImportErrorMessage, parsePlaylistImportInput } from '../playlistImport';
import { qqMusicuFetch } from '../qq';
import { proxyFetch, proxyFetchJson, proxyFetchJsonWithValidator } from '../proxy';

const track = (id: number) => ({ id, name: `歌曲 ${id}`, ar: [{ name: '歌手' }], al: { name: '专辑', picUrl: 'http://p.music.126.net/cover.jpg' } });
beforeEach(() => { vi.resetAllMocks(); vi.spyOn(console, 'warn').mockImplementation(() => {}); });
afterEach(() => vi.restoreAllMocks());

describe('在线歌单导入入口', () => {
  it('网易截断歌单分批补齐，保留稳定身份和封面', async () => {
    const ids = Array.from({ length: 202 }, (_, index) => index + 1);
    vi.mocked(proxyFetchJson).mockResolvedValueOnce({ playlist: {
      name: '完整歌单', tracks: [track(1)], trackIds: ids.map((id) => ({ id })),
    } }).mockResolvedValueOnce({ songs: ids.slice(1, 101).map(track) })
      .mockResolvedValueOnce({ songs: ids.slice(101, 201).map(track) })
      .mockResolvedValueOnce({ songs: [track(202)] });
    const result = await importPlaylist('netease', 'https://music.163.com/playlist?id=123');
    expect(result.name).toBe('完整歌单');
    expect(result.songs).toHaveLength(202);
    expect(new Set(result.songs.map((song) => song.id)).size).toBe(202);
    expect(result.songs[0]).toMatchObject({ id: '1', source: 'netease', pic: 'https://p.music.126.net/cover.jpg' });
    expect(proxyFetchJson).toHaveBeenCalledTimes(4);
    expect(proxyFetchJsonWithValidator).not.toHaveBeenCalled();
  });

  it('乱序详情只接受请求过的曲目，按原序保留整曲时长，重试只请求缺失项', async () => {
    vi.mocked(proxyFetchJson).mockResolvedValueOnce({ playlist: {
      tracks: [track(3), { ...track(1), dt: 62000 }], trackIds: [1, 2, 3, 4, 5].map((id) => ({ id })),
    } }).mockResolvedValueOnce({ songs: [track(5), { ...track(2), duration: 240000 }, track(7)] })
      .mockResolvedValueOnce({ songs: [track(4)] });
    const part = await importPlaylist('netease', '123');
    expect(part.songs.map((song) => song.id)).toEqual(['1', '2', '3', '5']);
    expect(part.songs.slice(0, 2).map((song) => song.durationSeconds)).toEqual([62, 240]);
    expect(part.gaps?.missing).toBe(1);
    const result = await part.gaps!.retry!();
    expect(result.songs.map((song) => song.id)).toEqual(['1', '2', '3', '4', '5']);
    expect(result.gaps).toBeUndefined();
    expect(vi.mocked(proxyFetchJson).mock.calls.map(([url]) => url.split('ids=')[1])).toEqual([undefined, '[2,4,5]', '[4]']);
  });

  it('网易分批失败不覆盖成功批次，付费状态本身不代表歌曲不可用', async () => {
    const ids = Array.from({ length: 103 }, (_, index) => index + 1);
    vi.mocked(proxyFetchJson).mockResolvedValueOnce({ playlist: {
      trackIds: [...ids, 1].map((id) => ({ id })), tracks: [{ ...track(1), fee: 1 }, { ...track(2), privilege: { st: -200 } }],
    } }).mockRejectedValueOnce(new Error('timeout')).mockResolvedValueOnce({ songs: [track(103)] })
      .mockResolvedValueOnce({ songs: ids.slice(2, 102).map(track) });
    const part = await importPlaylist('netease', '123');
    expect(part.songs.map((song) => song.id)).toEqual(['1', '103']);
    expect(part.gaps).toMatchObject({ missing: 100, unavailable: 1, duplicates: 1 });
    const result = await part.gaps!.retry!();
    expect(result.songs).toHaveLength(102);
    expect(result.gaps).toEqual({ missing: 0, unavailable: 1, duplicates: 1 });
    expect(proxyFetchJson).toHaveBeenCalledTimes(4);
  });

  it('详情全部缺失时保留 ID 顺序用于重试，不用其他来源的短列表覆盖', async () => {
    vi.mocked(proxyFetchJson).mockResolvedValueOnce({ playlist: { trackIds: [{ id: 1 }] } })
      .mockResolvedValueOnce(null).mockResolvedValueOnce({ songs: [{ id: 1, name: '单曲', artists: [{ name: '歌手' }] }] });
    const part = await importPlaylist('netease', '123');
    expect(part.songs).toEqual([]);
    expect(part.gaps?.missing).toBe(1);
    const result = await part.gaps!.retry!();
    expect(result.songs).toMatchObject([{ id: '1', artist: '歌手', album: '', pic: '' }]);
    expect(proxyFetchJsonWithValidator).not.toHaveBeenCalled();
  });

  it('网易总数不足或未知时不猜测，拒绝异常的 ID 与总数', async () => {
    vi.mocked(proxyFetchJson).mockResolvedValueOnce({ playlist: { tracks: [track(1)], trackCount: 3 } })
      .mockResolvedValueOnce({ playlist: { tracks: [track(1)] } })
      .mockResolvedValueOnce({ playlist: { trackIds: [{ id: '1&extra=true' }] } })
      .mockResolvedValueOnce({ playlist: { trackCount: 10001 } });
    expect((await importPlaylist('netease', '42')).gaps?.missing).toBe(2);
    expect((await importPlaylist('netease', '42')).gaps?.missing).toBeNull();
    await expect(importPlaylist('netease', '42')).rejects.toMatchObject({ code: 'remoteFormat' });
    await expect(importPlaylist('netease', '42')).rejects.toMatchObject({ code: 'remoteFormat' });
    expect(proxyFetchJson).toHaveBeenCalledTimes(4);
  });

  it('无效链接和选错平台都不会发起请求', async () => {
    for (const [input, code] of [[' ', 'invalidInput'], ['https://y.qq.com/playlist/4', 'sourceMismatch'], ['://', 'invalidInput']]) {
      await expect(importPlaylist('netease', input)).rejects.toMatchObject({ code });
    }
    expect(getPlaylistImportErrorMessage(new PlaylistImportError('sourceMismatch'))).toBe('链接与所选音源不一致');
    expect(proxyFetchJson).not.toHaveBeenCalled();
  });

  it('直连失败后执行描述符，过滤禁止透传的头', async () => {
    vi.mocked(proxyFetchJson).mockRejectedValue(new DOMException('正文超时', 'TimeoutError'));
    vi.mocked(proxyFetchJsonWithValidator).mockResolvedValue({ data: {
      method: 'POST', url: 'https://example.com/playlists/{{id}}', params: { id: '{{id}}' },
      headers: { Host: 'untrusted', 'X-Playlist': '{{id}}' }, body: { id: '{{parseInt(id)}}' },
    } });
    vi.mocked(proxyFetch).mockResolvedValue(new Response(JSON.stringify({ name: '后备歌单', songs: [track(5)] })));
    const result = await importPlaylist('netease', '123');
    expect(result.songs).toHaveLength(1);
    expect(proxyFetch).toHaveBeenCalledWith('https://example.com/playlists/123?id=123', {
      method: 'POST', headers: { 'X-Playlist': '123', 'Content-Type': 'application/json' }, body: '{"id":123}',
    });
  });

  it('后备描述符返回平台原始歌单时仍按 trackIds 补齐和排序', async () => {
    vi.mocked(proxyFetchJson).mockResolvedValueOnce(null).mockResolvedValueOnce({ songs: [track(2)] });
    vi.mocked(proxyFetchJsonWithValidator).mockResolvedValue({ data: { url: 'https://example.test/playlist' } });
    vi.mocked(proxyFetch).mockResolvedValueOnce(new Response(JSON.stringify({ playlist: {
      name: '后备完整歌单', trackIds: [{ id: 1 }, { id: 2 }, { id: 3 }], tracks: [track(3), track(1)],
    } })));
    const result = await importPlaylist('netease', '42');
    expect(result.songs.map((song) => song.id)).toEqual(['1', '2', '3']);
    expect(result.gaps).toBeUndefined();
  });

  it('两条请求路径正文失败时返回网络错误，不生成可保存的空歌单', async () => {
    vi.mocked(proxyFetchJson).mockRejectedValue(new DOMException('正文超时', 'TimeoutError'));
    vi.mocked(proxyFetchJsonWithValidator).mockRejectedValue(new Error('network'));
    await expect(importPlaylist('netease', '123')).rejects.toMatchObject({ code: 'network' });
  });

  it('有效但空的歌单返回明确空结果，非法输入不发请求', async () => {
    vi.mocked(proxyFetchJson).mockResolvedValue({ playlist: { tracks: [], trackIds: [] } });
    vi.mocked(proxyFetchJsonWithValidator).mockResolvedValue({ data: null });
    await expect(importPlaylist('netease', '123')).rejects.toMatchObject({ code: 'emptyPlaylist' });
    vi.clearAllMocks();
    await expect(importPlaylist('unsupported', '123')).rejects.toMatchObject({ code: 'unsupportedSource' });
    expect(proxyFetchJson).not.toHaveBeenCalled();
  });
});

describe('QQ、酷我和描述符格式', () => {
  it('QQ 数字 ID 和字符 ID 均保留实际身份，空直连结果进入后备', async () => {
    vi.mocked(qqMusicuFetch).mockResolvedValueOnce({ songlist: [{ songmid: 'm1', name: '歌', singer: [{ name: '人' }] }], dirinfo: { title: 'QQ歌单' } });
    expect((await importPlaylist('qq', 'https://y.qq.com/n/ryqq/playlist/123')).name).toBe('QQ歌单');
    expect(qqMusicuFetch).toHaveBeenCalledWith(expect.objectContaining({ param: expect.objectContaining({ disstid: 123 }) }));
    vi.mocked(qqMusicuFetch).mockResolvedValueOnce({ data: { songList: [{ mid: 'm2', name: '另一首' }] } });
    expect((await importPlaylist('qq', 'list_abc')).name).toBe('list_abc');
    for (const data of [null, {}]) { vi.mocked(qqMusicuFetch).mockResolvedValueOnce(data); await expect(importPlaylist('qq', '42')).rejects.toMatchObject({ code: 'emptyPlaylist' }); }
    vi.mocked(qqMusicuFetch).mockRejectedValueOnce(new PlaylistImportError('unsupportedSource'));
    await expect(importPlaylist('qq', '42')).rejects.toMatchObject({ code: 'unsupportedSource' });
    for (const source of ['toString', 'constructor', '__proto__']) expect(() => parsePlaylistImportInput(source, '42')).toThrow('unsupportedSource');
  });
  it.each([
    '{"title":"酷我","musiclist":[{"rid":1,"name":"歌曲"}]}',
    "{'title':'酷我','musiclist':[{'rid':1,'name':'歌曲'}]}",
    'callback({"title":"酷我","musiclist":[{"rid":1,"name":"歌曲"}]});',
  ])('酷我兼容 JSON、单引号和 JSONP %#', async (text) => {
    vi.mocked(proxyFetch).mockResolvedValueOnce(new Response(text));
    expect(await importPlaylist('kuwo', 'https://www.kuwo.cn/playlist_detail/123')).toMatchObject({ name: '酷我', songs: [{ id: '1', source: 'kuwo' }] });
    expect(proxyFetch).toHaveBeenCalledTimes(1);
  });
  it('QQ 第 501 首失败后仅重试其所在页，不重复抓取前 500 首', async () => {
    const first = Array.from({ length: 500 }, (_, index) => ({ mid: `m${index}`, name: '歌曲' }));
    vi.mocked(qqMusicuFetch).mockResolvedValueOnce({ songlist: first, total_song_num: 501, hasmore: 1 })
      .mockRejectedValueOnce(new Error('timeout'))
      .mockResolvedValueOnce({ songlist: [{ songInfo: { mid: 'm500', name: '短曲', interval: 62 } }], total_song_num: 501, hasmore: 0 });
    const part = await importPlaylist('qq', '123');
    expect(part.gaps?.missing).toBe(1);
    const complete = await part.gaps!.retry!();
    expect(complete.songs).toHaveLength(501);
    expect(complete.songs[500]).toMatchObject({ id: 'm500', durationSeconds: 62 });
    expect(complete.gaps).toBeUndefined();
    expect(vi.mocked(qqMusicuFetch).mock.calls.map(([body]) => (body.param as { song_begin: number }).song_begin)).toEqual([0, 500, 500]);
  });
  it('QQ 游标未前进时停止，不把重复返回的页面算进已导入数', async () => {
    vi.mocked(qqMusicuFetch).mockResolvedValue({ songlist: [{ mid: 'm1', name: '歌曲' }], hasmore: 1, total_song_num: 3 });
    const part = await importPlaylist('qq', '123');
    expect(part.songs).toHaveLength(1);
    expect(part.gaps?.missing).toBe(2);
    expect(qqMusicuFetch).toHaveBeenCalledTimes(2);
  });
  it('QQ 分页总数变化、缺页和超量响应均不会被算作完整', async () => {
    const first = { songlist: [{ mid: 'm1', name: '一' }], hasmore: 1, total_song_num: 2 };
    const second = { songlist: [{ mid: 'm2', name: '二' }], hasmore: 0 };
    vi.mocked(qqMusicuFetch).mockResolvedValueOnce(first)
      .mockResolvedValueOnce({ ...second, total_song_num: 3 })
      .mockResolvedValueOnce({ songlist: [] })
      .mockResolvedValueOnce({ songlist: [...second.songlist, ...first.songlist] })
      .mockResolvedValueOnce(second);
    let result = await importPlaylist('qq', 'qq42');
    for (let attempt = 0; attempt < 3; attempt++) {
      expect(result.gaps?.missing).toBe(1);
      expect(result.songs.map((song) => song.name)).toEqual(['一']);
      result = await result.gaps!.retry!();
    }
    expect(result.songs.map((song) => song.name)).toEqual(['一', '二']);
    expect(result.gaps).toBeUndefined();
  });
  it('即使平台无总数且每页都声称还有下一页，也会在有限请求后停下', async () => {
    let index = 0;
    vi.mocked(qqMusicuFetch).mockImplementation(async () => ({ songlist: [{ mid: `m${++index}`, name: '歌曲' }], hasmore: true }));
    const result = await importPlaylist('qq', 'qq42');
    expect(result.songs).toHaveLength(100);
    expect(result.gaps?.missing).toBeNull();
    expect(result.gaps?.retry).toBeUndefined();
    expect(qqMusicuFetch).toHaveBeenCalledTimes(100);
  });
  it('酷我缺少可用身份和重复项单独计数，不生成可播放的假 ID', async () => {
    vi.mocked(proxyFetch).mockResolvedValueOnce(new Response(JSON.stringify({ total: 5, musiclist: [
      { rid: 1, name: '可播放' }, { id: 'MUSIC_1', name: '重复' }, { id: 'MUSIC_x', name: '错误 ID' },
      { name: '无 ID' }, { rid: 3 },
    ] })));
    const result = await importPlaylist('kuwo', 'https://kuwo.cn/pl.svc?pid=22');
    expect(result.songs).toMatchObject([{ id: '1', name: '可播放' }]);
    expect(result.gaps).toMatchObject({ missing: 0, unavailable: 3, duplicates: 1 });
  });
  it('酷我按页取齐 501 首，统一 MUSIC_ 前缀，保留原始顺序且不补封面', async () => {
    const first = Array.from({ length: 500 }, (_, index) => ({ id: `MUSIC_${index + 1}`, name: '歌曲' }));
    for (const musiclist of [first, [{ id: 'MUSIC_501', name: "Don't Stop", song_duration: 62 }]]) {
      vi.mocked(proxyFetch).mockResolvedValueOnce(new Response(JSON.stringify({ musiclist, total: '501', validtotal: 0 })));
    }
    const result = await importPlaylist('kuwo', '123');
    expect(result.songs).toHaveLength(501);
    expect(result.songs[500]).toMatchObject({ id: '501', name: "Don't Stop", durationSeconds: 62 });
    expect(result.gaps).toBeUndefined();
    expect(vi.mocked(proxyFetch).mock.calls.map(([url]) => new URL(url).searchParams.get('pn'))).toEqual(['0', '1']);
  });
  it('酷我错误结构、无歌曲和无响应不会生成歌单', async () => {
    for (const text of ['bad', 'callback(invalid)', '{}', null]) {
      vi.mocked(proxyFetch).mockResolvedValueOnce(text === null ? null : new Response(text));
      await expect(importPlaylist('kuwo', '123')).rejects.toMatchObject({ code: 'emptyPlaylist' });
    }
  });
  it('描述符模板保留值类型，不执行远端表达式代码，支持 JSONP 与 data 数组', async () => {
    vi.mocked(proxyFetchJsonWithValidator).mockImplementation(async (_url, _options, validator) => {
      expect(validator?.({})).toBe(true); expect(validator?.(null)).toBe(false);
      return { data: { method: 'POST', url: 'https://example.test/list?raw={{id}}',
        body: { text: 'ID={{id}}', values: ['{{missing || id}}', '{{missing || 12}}', "{{missing || 'literal'}}", '{{missing || absent}}', "{{'quoted'}}", 1, null] } } };
    });
    vi.mocked(proxyFetch).mockResolvedValueOnce(new Response('callback({"data":[{"id":1,"name":"歌曲"}]});'));
    const result = await importPlaylist('netease', '123'); expect(result.songs[0].id).toBe('1');
    expect(JSON.parse(String(vi.mocked(proxyFetch).mock.lastCall![1]?.body))).toEqual({ text: 'ID=123', values: ['123', 12, 'literal', '', 'quoted', 1, null] });
    vi.mocked(proxyFetchJsonWithValidator).mockResolvedValue({ data: { method: 'POST', url: 'https://example.test', body: 'id={{id}}' } });
    vi.mocked(proxyFetch).mockResolvedValueOnce(new Response('{"songs":[{"id":1,"name":"歌"}]}'));
    await importPlaylist('netease', '123'); expect(vi.mocked(proxyFetch).mock.lastCall![1]?.body).toBe('id=123');
    for (const text of ['callback(bad)', '{}']) { vi.mocked(proxyFetch).mockResolvedValueOnce(new Response(text)); await expect(importPlaylist('netease', '123')).rejects.toMatchObject({ code: 'emptyPlaylist' }); }
  });
});
