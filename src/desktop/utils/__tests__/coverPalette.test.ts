import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearCoverPaletteCache,
  extractCoverPalette,
  extractPaletteFromPixels,
  resolveCoverExtractionUrl,
} from '../coverPalette';
import { useCoverPalette } from '../../hooks/useCoverPalette';

const ipcMocks = vi.hoisted(() => ({ tauri: false }));

vi.mock('../../../core/ipc', () => ({
  isTauri: () => ipcMocks.tauri,
}));

const makePixels = (entries: Array<[number, number, number, number, number]>) => {
  const list: number[] = [];
  for (const [r, g, b, a, count] of entries) {
    for (let i = 0; i < count; i += 1) list.push(r, g, b, a);
  }
  return new Uint8ClampedArray(list);
};

class FakeImage {
  static behavior: 'load' | 'error' | 'hang' = 'load';
  static lastSrc = '';
  crossOrigin = '';
  referrerPolicy = '';
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;

  set src(value: string) {
    FakeImage.lastSrc = value;
    if (FakeImage.behavior === 'hang') return;
    queueMicrotask(() => {
      if (FakeImage.behavior === 'load') this.onload?.();
      else this.onerror?.();
    });
  }
}

describe('coverPalette extraction and useCoverPalette', () => {
  beforeEach(() => {
    clearCoverPaletteCache();
    ipcMocks.tauri = false;
    FakeImage.behavior = 'load';
    FakeImage.lastSrc = '';
    vi.stubGlobal('Image', FakeImage);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('routes allowed remote hosts through local CORS proxy only inside Tauri', () => {
    const netease = 'https://p1.music.126.net/cover.jpg';
    expect(resolveCoverExtractionUrl(netease)).toBe(netease);

    ipcMocks.tauri = true;
    const proxied = resolveCoverExtractionUrl(netease);
    expect(proxied).toContain('/api/cors-proxy');
    expect(proxied).toContain(encodeURIComponent(netease));
    expect(resolveCoverExtractionUrl('https://kuwo.cn/a.jpg')).toContain('/api/cors-proxy');
    expect(resolveCoverExtractionUrl('http://127.0.0.1:3101/cover.jpg')).toBe('http://127.0.0.1:3101/cover.jpg');
    expect(resolveCoverExtractionUrl('http://localhost:3101/cover.jpg')).toBe('http://localhost:3101/cover.jpg');
    expect(resolveCoverExtractionUrl('https://example.com/cover.jpg')).toBe('https://example.com/cover.jpg');
    expect(resolveCoverExtractionUrl('data:image/png;base64,AA==')).toBe('data:image/png;base64,AA==');
    expect(resolveCoverExtractionUrl('http://[::1')).toBe('http://[::1');
  });

  it('extracts up to three distinct representative colors and handles edge buffers', () => {
    // Fully transparent -> null
    expect(extractPaletteFromPixels(makePixels([[255, 0, 0, 0, 16]]))).toBeNull();

    // Three distinct colors
    const distinct = extractPaletteFromPixels(makePixels([
      [220, 40, 60, 255, 20],
      [30, 140, 230, 255, 16],
      [40, 200, 110, 255, 12],
      [0, 0, 0, 255, 4],
    ]));
    expect(distinct).toEqual(['220, 40, 60', '30, 140, 230', '40, 200, 110']);

    // Two nearby buckets + monochrome padding
    const similar = extractPaletteFromPixels(makePixels([
      [200, 50, 50, 255, 10],
      [220, 60, 60, 255, 8],
    ]));
    expect(similar).toEqual(['200, 50, 50', '220, 60, 60', '200, 50, 50']);

    // Single solid bucket repeats primary color
    const mono = extractPaletteFromPixels(makePixels([[100, 100, 100, 255, 8]]));
    expect(mono).toEqual(['100, 100, 100', '100, 100, 100', '100, 100, 100']);
  });

  it('extracts palette via 32x32 canvas, caches results, evicts old entries and handles failures', async () => {
    const pixelData = makePixels([
      [240, 60, 80, 255, 10],
      [50, 130, 240, 255, 10],
      [70, 210, 140, 255, 10],
    ]);
    const drawImage = vi.fn();
    const getImageData = vi.fn(() => ({ data: pixelData }));
    const getContext = vi.fn<() => { drawImage: typeof drawImage; getImageData: typeof getImageData } | null>(() => ({
      drawImage,
      getImageData,
    }));
    const toDataURL = vi.fn(() => 'data:image/jpeg;base64,thumb');

    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tagName: string) => {
      if (tagName === 'canvas') {
        return { width: 0, height: 0, getContext, toDataURL } as unknown as HTMLCanvasElement;
      }
      return origCreateElement(tagName);
    });

    // Empty src -> null
    expect(await extractCoverPalette('   ')).toBeNull();

    // Success + cache hit
    const first = await extractCoverPalette('https://example.com/1.jpg');
    expect(first).toEqual({
      colors: ['50, 130, 240', '240, 60, 80', '70, 210, 140'],
      thumbDataUrl: 'data:image/jpeg;base64,thumb',
    });
    expect(drawImage).toHaveBeenCalledTimes(1);
    const cached = await extractCoverPalette('https://example.com/1.jpg');
    expect(cached).toEqual(first);
    expect(drawImage).toHaveBeenCalledTimes(1);

    // Pre-aborted and mid-flight aborted signals
    const preAborted = new AbortController();
    preAborted.abort();
    expect(await extractCoverPalette('https://example.com/aborted.jpg', preAborted.signal)).toBeNull();

    FakeImage.behavior = 'hang';
    const midAbort = new AbortController();
    const pending = extractCoverPalette('https://example.com/hang.jpg', midAbort.signal);
    midAbort.abort();
    expect(await pending).toBeNull();

    // Image load error
    FakeImage.behavior = 'error';
    expect(await extractCoverPalette('https://example.com/error.jpg')).toBeNull();

    // Null 2d context -> cached null
    FakeImage.behavior = 'load';
    getContext.mockReturnValueOnce(null);
    expect(await extractCoverPalette('https://example.com/no-ctx.jpg')).toBeNull();
    expect(await extractCoverPalette('https://example.com/no-ctx.jpg')).toBeNull();

    // Fully transparent pixels -> null
    getImageData.mockReturnValueOnce({ data: makePixels([[0, 0, 0, 0, 4]]) });
    expect(await extractCoverPalette('https://example.com/empty.jpg')).toBeNull();

    // CORS canvas taint SecurityError caught cleanly
    getImageData.mockImplementationOnce(() => {
      throw new DOMException('Tainted canvas', 'SecurityError');
    });
    expect(await extractCoverPalette('https://example.com/tainted.jpg')).toBeNull();

    // Cache eviction beyond 32 entries
    for (let i = 0; i < 35; i += 1) {
      await extractCoverPalette(`https://example.com/evict-${i}.jpg`);
    }
    expect(await extractCoverPalette('https://example.com/evict-34.jpg')).toBeTruthy();
  });

  it('useCoverPalette resolves palette for cover url, resets when empty and cancels on unmount', async () => {
    const pixelData = makePixels([[200, 80, 90, 255, 12]]);
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tagName: string) => {
      if (tagName === 'canvas') {
        return {
          width: 0,
          height: 0,
          getContext: () => ({ drawImage: vi.fn(), getImageData: () => ({ data: pixelData }) }),
          toDataURL: () => 'data:image/jpeg;base64,ok',
        } as unknown as HTMLCanvasElement;
      }
      return origCreateElement(tagName);
    });

    const { result, rerender, unmount } = renderHook(({ src }: { src?: string }) => useCoverPalette(src), {
      initialProps: { src: undefined as string | undefined },
    });
    expect(result.current).toBeNull();

    rerender({ src: 'https://example.com/hook.jpg' });
    await act(async () => {});
    expect(result.current?.thumbDataUrl).toBe('data:image/jpeg;base64,ok');

    rerender({ src: '' });
    expect(result.current).toBeNull();

    // 命中缓存时首帧同步返回，无需再次等待异步提取
    rerender({ src: 'https://example.com/hook.jpg' });
    expect(result.current?.thumbDataUrl).toBe('data:image/jpeg;base64,ok');

    FakeImage.behavior = 'hang';
    rerender({ src: 'https://example.com/cancel.jpg' });
    unmount();
    await act(async () => {});
  });
});
