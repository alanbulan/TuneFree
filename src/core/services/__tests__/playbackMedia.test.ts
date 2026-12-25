// @vitest-environment node
import { readFileSync } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { preparePlaybackMedia } from '../playbackMedia';
import { indexFlacForPlayback } from '../flacContainer';

const flac = new Uint8Array(readFileSync(new URL('../../../../scripts/fixtures/audio-clock.flac', import.meta.url)));
const mac = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15';
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

describe('原生无损播放容器', () => {
  it('旧版车机 WebView 缺少原生 throwIfAborted 时仍能播放并响应取消', async () => {
    vi.stubGlobal('navigator', { userAgent: 'Android 11; wv Chrome/91.0' });
    const controller = new AbortController();
    Object.defineProperty(controller.signal, 'throwIfAborted', { value: undefined });
    const url = 'https://audio.test/song.mp3';
    const media = await preparePlaybackMedia(url, '320k', controller.signal);
    expect(media.url).toBe(url);
    media.dispose();
    controller.abort();
    await expect(preparePlaybackMedia(url, '320k', controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  });

  it.each([`${mac} Chrome/130.0`, 'Mozilla/5.0 Windows Chrome/130', 'Linux AppleWebKit/605.1.15'])('其它引擎沿用流式播放 %s', async (userAgent) => {
    vi.stubGlobal('navigator', { userAgent });
    const fetcher = vi.fn(); vi.stubGlobal('fetch', fetcher);
    const result = await preparePlaybackMedia('https://audio.test/song.flac', 'flac', new AbortController().signal);
    expect(result.url).toBe('https://audio.test/song.flac'); result.dispose();
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('macOS 普通有损音源仍然直接播放', async () => {
    vi.stubGlobal('navigator', { userAgent: mac });
    const result = await preparePlaybackMedia('https://audio.test/song.mp3', '320k', new AbortController().signal);
    expect(result.url).toBe('https://audio.test/song.mp3'); result.dispose();
  });

  it('macOS 的实际 FLAC 转为可精确跳转的容器，用完释放 URL', async () => {
    vi.stubGlobal('navigator', { userAgent: mac });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(flac)));
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:indexed');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const result = await preparePlaybackMedia('https://audio.test/stream', 'flac24bit', new AbortController().signal);
    const output = create.mock.calls[0]![0] as Blob;
    expect(output.type).toBe('audio/mp4');
    const spectrum = result.spectrum!(8.2, new AbortController().signal);
    expect((await spectrum.next()).value).toMatchObject({ timestamp: expect.closeTo(8.17, 2) });
    await spectrum.return();
    expect(new TextDecoder().decode((await output.arrayBuffer()).slice(4, 8))).toBe('ftyp');
    expect(result.url).toBe('blob:indexed'); result.dispose();
    expect(revoke).toHaveBeenCalledExactlyOnceWith('blob:indexed');
  });

  it.each(['https://audio.test/song.flac', 'http://127.0.0.1:3002/api/cors-proxy?url=https%3A%2F%2Faudio.test%2Fsong.flac%3Fauth%3Dx'])('音源实际返回 MP3 时保留原始字节 %s', async (url) => {
    vi.stubGlobal('navigator', { userAgent: mac });
    const body = new Uint8Array([0xff, 0xfb, 0x90, 0x64]);
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(body, { headers: { 'content-type': 'audio/mpeg' } })));
    const create = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mp3');
    const result = await preparePlaybackMedia(url, '320k', new AbortController().signal);
    const output = create.mock.calls[0]![0] as Blob;
    expect(new Uint8Array(await output.arrayBuffer())).toEqual(body);
    expect(output.type).toBe('audio/mpeg'); result.dispose();
  });

  it('失败和取消不会创建可播放资源，取消原因不被包装成媒体错误', async () => {
    vi.stubGlobal('navigator', { userAgent: mac });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status: 403 })));
    const create = vi.spyOn(URL, 'createObjectURL');
    await expect(preparePlaybackMedia('https://audio.test/x', 'flac', new AbortController().signal)).rejects.toThrow('403');
    const controller = new AbortController(); controller.abort();
    await expect(preparePlaybackMedia('https://audio.test/x', 'flac', controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    await expect(indexFlacForPlayback(new Blob([flac]), controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    await expect(indexFlacForPlayback(new Blob(['fLaC']), new AbortController().signal)).rejects.toThrow();
    const during = new AbortController();
    const processing = indexFlacForPlayback(new Blob([flac]), during.signal);
    during.abort();
    await expect(processing).rejects.toMatchObject({ name: 'AbortError' });
    expect(create).not.toHaveBeenCalled();
  });
});
