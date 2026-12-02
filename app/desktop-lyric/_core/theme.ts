import {
  applyStoredThemeToDocument,
  DEFAULT_THEME_PREFERENCES,
  resolveThemeTokens,
} from '../../../src/core/utils/theme';
import type { DesktopLyricStyleState } from './types';

export const readAndApplyDesktopLyricTheme = (): DesktopLyricStyleState => {
  if (typeof window === 'undefined') {
    return {
      size: DEFAULT_THEME_PREFERENCES.lyricSize,
      font: 'system-ui',
      lock: false,
      stroke: DEFAULT_THEME_PREFERENCES.desktopLyricStroke,
    };
  }

  const root = document.documentElement;
  const { preferences } = applyStoredThemeToDocument(localStorage, root);
  // 悬浮歌词叠在暗色阴影/描边之上，始终按深色背景可读性计算强调文字色。
  const lyricAccent = resolveThemeTokens('dark', preferences.themeColor, true).accentText;
  root.style.setProperty('--desktop-lyric-accent', lyricAccent);
  return {
    size: preferences.lyricSize,
    font: preferences.lyricFont,
    lock: preferences.lockDesktopLyric,
    stroke: preferences.desktopLyricStroke,
  };
};
