import { afterEach, describe, expect, it, vi } from 'vitest';
import { detectDesktopPlatform, hasWindowsCaptionFont, isMacPlatform } from '../platform';

const stubUserAgent = (ua: string) => {
  vi.stubGlobal('navigator', { userAgent: ua });
};

describe('platform detection helpers', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('identifies macOS, Windows, Linux/other and SSR environments', () => {
    stubUserAgent('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)');
    expect(detectDesktopPlatform()).toBe('macos');
    expect(isMacPlatform()).toBe(true);

    stubUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64)');
    expect(detectDesktopPlatform()).toBe('windows');
    expect(isMacPlatform()).toBe(false);

    stubUserAgent('Mozilla/5.0 (X11; Linux x86_64)');
    expect(detectDesktopPlatform()).toBe('other');
    expect(isMacPlatform()).toBe(false);

    vi.stubGlobal('navigator', undefined);
    expect(detectDesktopPlatform()).toBe('other');
  });

  it('checks Windows caption icon fonts with graceful fallbacks', () => {
    const check = vi.fn((font: string) => font.includes('Segoe Fluent Icons'));
    Object.defineProperty(document, 'fonts', { configurable: true, value: { check } });
    expect(hasWindowsCaptionFont()).toBe(true);

    check.mockImplementation((font: string) => font.includes('Segoe MDL2 Assets'));
    expect(hasWindowsCaptionFont()).toBe(true);

    check.mockReturnValue(false);
    expect(hasWindowsCaptionFont()).toBe(false);

    check.mockImplementation(() => {
      throw new Error('font check unsupported');
    });
    expect(hasWindowsCaptionFont()).toBe(false);

    Object.defineProperty(document, 'fonts', { configurable: true, value: undefined });
    expect(hasWindowsCaptionFont()).toBe(false);

    vi.stubGlobal('document', undefined);
    expect(hasWindowsCaptionFont()).toBe(false);
  });
});
