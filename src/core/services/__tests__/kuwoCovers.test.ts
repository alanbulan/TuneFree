import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { deferred } from '../../__tests__/deferred';
import { fetchKuwoCover } from '../kuwoCovers';

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => vi.unstubAllGlobals());

describe('按需查找酷我封面', () => {
  it('相同 ID 共用请求，单个取消不影响其他读者，成功结果可复用', async () => {
    const reply = deferred<Response>();
    fetchMock.mockReturnValueOnce(reply.promise);
    const controller = new AbortController();
    const first = fetchKuwoCover(10, controller.signal);
    const second = fetchKuwoCover('10');
    controller.abort();
    expect(await first).toBe('');
    expect(fetchMock.mock.calls[0][1]?.signal?.aborted).toBe(false);
    reply.resolve(new Response(' http://img.test/10.jpg '));
    expect(await second).toBe('http://img.test/10.jpg');
    expect(await fetchKuwoCover(10)).toBe('http://img.test/10.jpg');
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ credentials: 'omit', headers: expect.anything() });
  });

  it('满载时中止在途和排队任务，取消后的重试不会被旧回包覆盖', async () => {
    const started: number[] = [];
    const replies = new Map<number, ReturnType<typeof deferred<Response>>>();
    fetchMock.mockImplementation((url, options) => {
      const target = new URL(String(url)).searchParams.get('url')!;
      const id = Number(new URL(target).searchParams.get('rid'));
      started.push(id);
      const reply = deferred<Response>();
      replies.set(id, reply);
      options?.signal?.addEventListener('abort', () => reply.reject(options.signal?.reason));
      return reply.promise;
    });
    const active = new AbortController();
    const waiting = new AbortController();
    const first = fetchKuwoCover('21', active.signal);
    const others = [22, 23, 24].map((id) => fetchKuwoCover(id));
    const queued = fetchKuwoCover('25', waiting.signal);
    const next = fetchKuwoCover('26');
    expect(started).toEqual([21, 22, 23, 24]);
    waiting.abort();
    active.abort();
    const retry = fetchKuwoCover('21');
    expect(await Promise.all([first, queued])).toEqual(['', '']);
    await vi.waitFor(() => expect(started).toEqual([21, 22, 23, 24, 26]));
    for (const id of [22, 23, 24, 26]) replies.get(id)!.resolve(new Response(`https://img.test/${id}`));
    expect(await Promise.all([...others, next])).toEqual([22, 23, 24, 26].map((id) => `https://img.test/${id}`));
    expect(started).toEqual([21, 22, 23, 24, 26, 21]);
    replies.get(21)!.resolve(new Response('https://img.test/new'));
    expect(await retry).toBe('https://img.test/new');
  });

  it('跳过临时 ID、空 ID 和已取消任务，错误、空响应和无效地址不缓存', async () => {
    const cancelled = new AbortController();
    cancelled.abort();
    expect(await fetchKuwoCover('', cancelled.signal)).toBe('');
    expect(await fetchKuwoCover('temp_24')).toBe('');
    expect(await fetchKuwoCover(32, cancelled.signal)).toBe('');
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(new Response('not an image'))
      .mockResolvedValueOnce(new Response('https://img.test/error', { status: 404 }))
      .mockResolvedValueOnce(new Response('https://img.test/32'));
    for (let index = 0; index < 3; index += 1) expect(await fetchKuwoCover(32)).toBe('');
    expect(await fetchKuwoCover(32)).toBe('https://img.test/32');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });
});
