import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setLocalServerInfo } from '../config';
import { fetchNeteaseLyrics, getNeteaseTopLists } from '../netease';
import { proxyFetch, proxyFetchDecoded, proxyFetchJson, proxyFetchJsonWithValidator } from '../proxy';

const fetchMock = vi.fn<typeof fetch>();
const target = 'https://music.163.com/api/test?foo=a%2Bb&n=2';
const backup = 'https://backup.test/?url=';
const useProxy = (value: string) => localStorage.setItem('tunefree_cors_proxy', value);

beforeEach(() => {
  vi.stubGlobal('fetch', fetchMock.mockReset());
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  setLocalServerInfo({ port: 43123, token: 'secret-token' });
});

afterEach(() => {
  setLocalServerInfo({ port: 3002, token: '' });
  localStorage.clear();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('代理路由和令牌', () => {
  it.each([
    'http://127.0.0.1:3002/api/cors-proxy?token=old&url=',
    'http://localhost:3002/api/cors-proxy?url=',
    'https://corsproxy.io/?url=',
    'https://c.corsproxy.io./?url=',
    'bad',
    'ftp://backup.test/?url=',
    'https://user:password@backup.test/?url=',
  ])('忽略陈旧或无效的备用地址 %s', async (value) => {
    useProxy(value);
    fetchMock.mockRejectedValue(new Error('offline'));
    expect(await proxyFetch(target)).toBeNull();
    expect(fetchMock).toHaveBeenCalledOnce();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(`http://127.0.0.1:43123/api/cors-proxy?url=${encodeURIComponent(target)}`);
    expect(new Headers(init?.headers).get('x-tunefree-token')).toBe('secret-token');
    expect(init?.redirect).toBe('error');
    expect(init?.mode).toBeUndefined();
  });

  it('503 JSON 不是成功结果，释放正文后只向备用代理发一次匿名请求', async () => {
    useProxy('https://backup.test/corsproxy.io/?url=');
    const unavailable = new Response('{"error":"busy"}', { status: 503 });
    const cancel = vi.spyOn(unavailable.body!, 'cancel');
    fetchMock.mockResolvedValueOnce(unavailable).mockResolvedValueOnce(new Response('{"value":1}'));
    expect(await proxyFetchJson(target)).toEqual({ value: 1 });
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [url, init] = fetchMock.mock.calls[1];
    expect(url).toBe(`https://backup.test/corsproxy.io/?url=${encodeURIComponent(target)}`);
    expect(init).toMatchObject({ mode: 'cors', credentials: 'omit' });
    expect(new Headers(init?.headers).has('x-tunefree-token')).toBe(false);
  });

  it('自定义请求头不能覆盖、转发本地令牌', async () => {
    useProxy('http://127.0.0.1:3200/custom?url=');
    fetchMock.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(new Response('ok'));
    const response = await proxyFetch(target, { headers: { 'X-TUNEFREE-Token': 'injected' } });
    expect(await response?.text()).toBe('ok');
    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).get('x-tunefree-token')).toBe('secret-token');
    expect(new Headers(fetchMock.mock.calls[1][1]?.headers).has('x-tunefree-token')).toBe(false);
    expect(fetchMock.mock.calls[1][0]).toBe(`http://127.0.0.1:3200/custom?url=${encodeURIComponent(target)}`);
  });
});

describe('错误分类和读取限制', () => {
  it.each([403, 429])('%i 终止匿名请求、榜单重试和歌词直连', async (status) => {
    useProxy(backup);
    const failure = vi.fn();
    fetchMock.mockImplementation(async () => new Response('{"ok":true}', { status }));
    expect(await proxyFetchJson(target, 8000, undefined, failure)).toBeNull();
    expect(failure).toHaveBeenCalledWith(status === 429 ? 'limited' : 'rejected');
    expect(await proxyFetchJsonWithValidator(target)).toBeNull();
    expect(await getNeteaseTopLists()).toEqual([]);
    expect(await fetchNeteaseLyrics(123)).toBe('');
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining(`music.163.com 响应 HTTP ${status}`));
  });

  it('POST 不自动重放，最后的 HTTP 失败保留状态和短错误正文', async () => {
    useProxy(backup);
    fetchMock.mockResolvedValueOnce(new Response('rate limit', { status: 503 }))
      .mockResolvedValueOnce(new Response(null, { status: 429 }));
    const response = await proxyFetch('not a url', { method: 'POST', body: 'data' });
    expect(response?.status).toBe(503);
    expect(await response?.text()).toBe('rate limit');
    expect(console.warn).not.toHaveBeenCalledWith(expect.stringContaining('not a url'));
    const empty = await proxyFetch(target);
    expect(empty?.status).toBe(429);
    expect(await empty?.text()).toBe('');
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('无 Content-Length 的大错误体最多保留 8 KiB，过大成功响应不能成为业务数据', async () => {
    const cancel = vi.fn();
    const oversized = new ReadableStream<Uint8Array>({
      start(stream) { stream.enqueue(new Uint8Array(9000)); }, cancel,
    });
    fetchMock.mockResolvedValueOnce(new Response(oversized, { status: 500 }));
    const errorResponse = await proxyFetch(target);
    expect((await errorResponse?.arrayBuffer())?.byteLength).toBe(8192);
    expect(cancel).toHaveBeenCalledOnce();
    fetchMock.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({
      start(stream) { stream.enqueue(new Uint8Array(16 * 1024 * 1024 + 1)); }, cancel,
    })));
    const response = await proxyFetch(target);
    await expect(response?.text()).rejects.toThrow('代理响应超过大小限制');
    expect(cancel).toHaveBeenCalledTimes(2);
  });

  it('JSONP、假值、结构校验及自定义解码使用相同状态策略', async () => {
    fetchMock.mockResolvedValueOnce(new Response('callback({"value":1});'));
    expect(await proxyFetchJson(target)).toEqual({ value: 1 });
    fetchMock.mockResolvedValueOnce(new Response('callback(bad)'));
    expect(await proxyFetchJson(target)).toBeNull();
    fetchMock.mockResolvedValueOnce(new Response('false'));
    expect(await proxyFetchJson(target)).toBe(false);
    const failure = vi.fn();
    fetchMock.mockResolvedValueOnce(new Response(''));
    expect(await proxyFetchJson(target, 8000, undefined, failure)).toBeNull();
    expect(failure).toHaveBeenCalledWith('invalid');
    useProxy(backup);
    fetchMock.mockResolvedValueOnce(new Response('false')).mockResolvedValueOnce(new Response('true'));
    expect(await proxyFetchJsonWithValidator(target, {}, (data): data is true => data === true)).toBe(true);
    fetchMock.mockResolvedValueOnce(new Response('null')).mockResolvedValueOnce(new Response('cover'));
    expect(await proxyFetchDecoded(target, async (response) => {
      const text = await response.text();
      return text === 'null' ? null : text;
    })).toBe('cover');
  });

  it('超时可以切换备用，最终失败保留超时类别', async () => {
    vi.useFakeTimers();
    useProxy(backup);
    const failure = vi.fn();
    fetchMock.mockImplementation(async () => new Response(new ReadableStream()));
    const pending = proxyFetchJson(target, 100, undefined, failure);
    await vi.advanceTimersByTimeAsync(201);
    expect(await pending).toBeNull();
    expect(failure).toHaveBeenCalledWith('timeout');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('自定义解码提前放弃时释放正文，拒绝和取消均不进入备用代理', async () => {
    vi.useFakeTimers();
    const cancel = vi.fn();
    fetchMock.mockResolvedValueOnce(new Response(new ReadableStream({ cancel })));
    expect(await proxyFetchDecoded(target, async () => null)).toBeNull();
    expect(cancel).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    useProxy(backup);
    fetchMock.mockResolvedValueOnce(new Response('missing', { status: 404 }));
    expect(await proxyFetchJson(target)).toBeNull();
    const controller = new AbortController();
    controller.abort('cancelled');
    await expect(proxyFetch(target, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('匿名榜单缺少封面和歌曲元数据时仍能展示，并且不再请求其他代理', async () => {
    useProxy(backup);
    fetchMock.mockResolvedValueOnce(new Response('{"list":[{"id":1}]}'));
    expect(await getNeteaseTopLists()).toEqual([
      { id: '1', name: '', updateFrequency: '', picUrl: '', coverImgUrl: '' },
    ]);
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each(['raw', 'json'])('%s 主动取消不再访问备用代理', async (mode) => {
    useProxy(backup);
    const controller = new AbortController();
    fetchMock.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    }));
    const request = mode === 'raw' ? proxyFetch(target, { signal: controller.signal })
      : proxyFetchJson(target, 8000, controller.signal);
    controller.abort();
    await expect(request).rejects.toMatchObject({ name: 'AbortError' });
    await expect(proxyFetchJsonWithValidator(target, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
    expect(fetchMock).toHaveBeenCalledOnce();
  });
});
