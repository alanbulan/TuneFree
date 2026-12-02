import { describe, expect, it } from 'vitest';
import { DARK_THEME_SURFACES, hexToRgb, minContrastRatio } from '../colorContrast';
import { resolveThemeTokens } from '../theme';
import { readLyricDisplayMode } from '../lyricDisplayMode';
import { getImgReferrerPolicy } from '../../services/utils';
import { normalizeBitrate } from '../../services/gdStudioModel';

describe('显示数据归一化', () => {
  it('绿色主题在深色背景校正文字色后保持绿色色相并达到对比度', () => {
    const tokens = resolveThemeTokens('dark', '#008800', true);
    expect(tokens.accent).toBe('#008800');
    const [r, g, b] = hexToRgb(tokens.accentText);
    expect(g).toBeGreaterThan(r);
    expect(g).toBeGreaterThan(b);
    expect(minContrastRatio([r, g, b], DARK_THEME_SURFACES)).toBeGreaterThanOrEqual(4.5);
  });
  it('读取歌词偏好失败时仍可展示逐行歌词', () => {
    expect(readLyricDisplayMode({ getItem: () => { throw new DOMException('被拒绝', 'SecurityError'); } })).toBe('line');
  });
  it('网易图片隐藏来源，不支持的音质采用默认码率', () => {
    expect(getImgReferrerPolicy('https://p1.music.126.net/cover.jpg')).toBe('no-referrer');
    expect(getImgReferrerPolicy('https://netease.com/cover.jpg')).toBe('no-referrer');
    expect(normalizeBitrate('legacy')).toBe('320');
  });
});
