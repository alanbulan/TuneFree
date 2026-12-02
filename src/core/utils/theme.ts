import {
  bestOnColor,
  ensureReadableHex,
  hexToRgb,
  isValidHex,
  normalizeHex,
} from './colorContrast';

export { isValidHex } from './colorContrast';

export type ThemeMode = 'light' | 'dark' | 'system';
export type ThemeColor = string; // Any hex color like '#fa233b'

export interface ThemePreferences {
  themeMode: ThemeMode;
  themeColor: ThemeColor;
  lyricSize: number;
  lyricFont: string;
  showDesktopLyric: boolean;
  lockDesktopLyric: boolean;
  desktopLyricStroke: boolean;
}

export interface ThemeTokens {
  accent: string;
  accentRgb: string;
  accentText: string;
  onAccent: '#000000' | '#ffffff';
  play: string;
  danger: string;
  dangerRgb: string;
}

export interface ThemeSnapshot {
  v: 1;
  mode: ThemeMode;
  light: Record<string, string>;
  dark: Record<string, string>;
  lyric: {
    '--lyric-font-size': string;
    '--lyric-font-family': string;
  };
}

export const THEME_STORAGE_KEYS = {
  mode: 'tunefree_theme_mode',
  color: 'tunefree_theme_color',
  lyricSize: 'tunefree_lyric_size',
  lyricSizeRevision: 'tunefree_lyric_size_revision',
  lyricFont: 'tunefree_lyric_font',
  showDesktopLyric: 'tunefree_show_desktop_lyric',
  lockDesktopLyric: 'tunefree_lock_desktop_lyric',
  desktopLyricStroke: 'tunefree_desktop_lyric_stroke',
  snapshot: 'tunefree_theme_snapshot',
} as const;

export const DEFAULT_ACCENT_COLOR = '#fa233b';
export const DEFAULT_DANGER_COLOR = '#fa233b';
export const LYRIC_SIZE_MIN = 14;
export const LYRIC_SIZE_MAX = 64;

export const DEFAULT_THEME_PREFERENCES: ThemePreferences = {
  themeMode: 'system',
  themeColor: DEFAULT_ACCENT_COLOR,
  lyricSize: 32,
  lyricFont: 'system-ui',
  showDesktopLyric: false,
  lockDesktopLyric: false,
  desktopLyricStroke: false,
};

/**
 * Preset color palette for the theme color picker.
 * 12 curated colors covering the full hue spectrum.
 */
export const PRESET_COLORS: ReadonlyArray<{ name: string; color: string }> = [
  { name: '玫瑰红', color: '#fa233b' },
  { name: '樱花粉', color: '#ff2d55' },
  { name: '珊瑚橙', color: '#ff6b35' },
  { name: '活力橙', color: '#ff9500' },
  { name: '柠檬黄', color: '#ffcc00' },
  { name: '极光绿', color: '#34c759' },
  { name: '薄荷青', color: '#00c7be' },
  { name: '星海蓝', color: '#007aff' },
  { name: '靛蓝', color: '#5856d6' },
  { name: '丁香紫', color: '#af52de' },
  { name: '玫瑰金', color: '#bf5959' },
  { name: '石墨灰', color: '#8e8e93' },
];

/**
 * Whitelisted lyric font stacks, mirroring the appearance-settings dropdown.
 * lyricFont ends up interpolated into CSS custom properties, so any value
 * outside this list (tampered localStorage, legacy data) falls back to the
 * default instead of being injected verbatim.
 */
export const LYRIC_FONT_OPTIONS: ReadonlyArray<{ label: string; value: string }> = [
  { label: '系统默认', value: 'system-ui, -apple-system, BlinkMacSystemFont, sans-serif' },
  { label: '优雅苹方', value: '"PingFang SC", "Helvetica Neue", sans-serif' },
  { label: '微软雅黑', value: '"Microsoft YaHei", sans-serif' },
  { label: '宋体', value: '"SimSun", serif' },
  { label: '华文细黑', value: '"STXihei", "STHeiti", sans-serif' },
];

/**
 * Legacy named colors for backward compatibility with old localStorage values.
 */
const LEGACY_COLOR_MAP: Record<string, string> = {
  red: '#fa233b',
  blue: '#007aff',
  green: '#34c759',
  purple: '#af52de',
  orange: '#ff9500',
};

/** Convert hex to "r, g, b" string for use in CSS rgba(). */
export const hexToRgbStr = (hex: string): string => {
  const [r, g, b] = hexToRgb(hex);
  return `${r}, ${g}, ${b}`;
};

/**
 * Resolve any input (legacy named color or hex string) to a valid hex color.
 */
export const resolveHexColor = (value: unknown): string => {
  if (typeof value === 'string') {
    const legacy = LEGACY_COLOR_MAP[value];
    if (legacy) return legacy;
    if (isValidHex(value)) return normalizeHex(value);
  }
  return DEFAULT_ACCENT_COLOR;
};

// ─── Theme normalization & resolution ────────────────────────────

const THEME_MODES = new Set<ThemeMode>(['light', 'dark', 'system']);

export const normalizeThemeMode = (value: unknown): ThemeMode => {
  return typeof value === 'string' && THEME_MODES.has(value as ThemeMode)
    ? (value as ThemeMode)
    : DEFAULT_THEME_PREFERENCES.themeMode;
};

export const normalizeThemeColor = (value: unknown): ThemeColor => {
  return resolveHexColor(value);
};

const LYRIC_FONT_WHITELIST = new Set<string>([
  DEFAULT_THEME_PREFERENCES.lyricFont,
  ...LYRIC_FONT_OPTIONS.map((option) => option.value),
]);

export const normalizeLyricFont = (value: unknown): string => {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (LYRIC_FONT_WHITELIST.has(trimmed)) return trimmed;
  }
  return DEFAULT_THEME_PREFERENCES.lyricFont;
};

export const clampLyricSize = (value: unknown): number => {
  const numeric = typeof value === 'number' ? value : parseInt(String(value ?? ''), 10);
  if (!Number.isFinite(numeric)) return DEFAULT_THEME_PREFERENCES.lyricSize;
  return Math.max(LYRIC_SIZE_MIN, Math.min(LYRIC_SIZE_MAX, numeric));
};

export const getSystemPrefersDark = () => {
  if (typeof window === 'undefined' || !window.matchMedia) return false;
  return window.matchMedia('(prefers-color-scheme: dark)').matches;
};

export const resolveThemeIsDark = (mode: ThemeMode, systemPrefersDark = getSystemPrefersDark()) => {
  return mode === 'dark' || (mode === 'system' && systemPrefersDark);
};

/**
 * Resolve the three accent tokens (`--accent` fill, `--on-accent` foreground,
 * `--accent-text` contrast-adjusted text/icon colour) plus semantic danger.
 */
export const resolveThemeTokens = (
  mode: ThemeMode,
  color: ThemeColor,
  isDark = resolveThemeIsDark(mode),
): ThemeTokens => {
  const accentHex = resolveHexColor(color);
  const accentRgb = hexToRgbStr(accentHex);
  const onAccent = bestOnColor(hexToRgb(accentHex));
  const accentText = ensureReadableHex(accentHex, isDark);

  // Danger stays red while meeting AA contrast against both background and card.
  const dangerHex = ensureReadableHex(DEFAULT_DANGER_COLOR, isDark);
  const dangerRgb = hexToRgbStr(dangerHex);

  return {
    accent: accentHex,
    accentRgb,
    accentText,
    onAccent,
    play: accentHex,
    danger: dangerHex,
    dangerRgb,
  };
};

/** True when the chosen accent fails 4.5:1 on current surfaces and text uses an adjusted shade. */
export const isLowContrastAccent = (
  mode: ThemeMode,
  color: ThemeColor,
  isDark = resolveThemeIsDark(mode),
): boolean => {
  const tokens = resolveThemeTokens(mode, color, isDark);
  return tokens.accentText !== tokens.accent;
};

export const toThemeCssVariables = (tokens: ThemeTokens): Record<string, string> => ({
  '--accent': tokens.accent,
  '--accent-rgb': tokens.accentRgb,
  '--accent-text': tokens.accentText,
  '--on-accent': tokens.onAccent,
  '--play': tokens.play,
  '--danger': tokens.danger,
  '--danger-rgb': tokens.dangerRgb,
  '--accent-soft': `rgba(${tokens.accentRgb},.12)`,
});

export const buildThemeSnapshot = (
  preferences: Pick<ThemePreferences, 'themeMode' | 'themeColor' | 'lyricSize' | 'lyricFont'>,
): ThemeSnapshot => {
  const mode = normalizeThemeMode(preferences.themeMode);
  const color = normalizeThemeColor(preferences.themeColor);
  return {
    v: 1,
    mode,
    light: toThemeCssVariables(resolveThemeTokens(mode, color, false)),
    dark: toThemeCssVariables(resolveThemeTokens(mode, color, true)),
    lyric: {
      '--lyric-font-size': `${clampLyricSize(preferences.lyricSize)}px`,
      '--lyric-font-family': normalizeLyricFont(preferences.lyricFont),
    },
  };
};

export const writeThemeSnapshot = (
  storage: Storage,
  preferences: Pick<ThemePreferences, 'themeMode' | 'themeColor' | 'lyricSize' | 'lyricFont'>,
): void => {
  try {
    storage.setItem(THEME_STORAGE_KEYS.snapshot, JSON.stringify(buildThemeSnapshot(preferences)));
  } catch {
    // 写入配额受限时静默忽略：首帧仍可通过 CSS 默认变量正常渲染。
  }
};

export const applyThemeClasses = (target: HTMLElement, isDark: boolean) => {
  target.classList.toggle('dark-theme', isDark);
  target.classList.toggle('light-theme', !isDark);
};

export const applyThemeVariables = (
  target: HTMLElement,
  tokens: ThemeTokens,
  lyric?: Pick<ThemePreferences, 'lyricSize' | 'lyricFont'>,
) => {
  for (const [name, value] of Object.entries(toThemeCssVariables(tokens))) {
    target.style.setProperty(name, value);
  }

  if (lyric) {
    target.style.setProperty('--lyric-font-size', `${clampLyricSize(lyric.lyricSize)}px`);
    target.style.setProperty('--lyric-font-family', normalizeLyricFont(lyric.lyricFont));
  }
};

export const readThemePreferences = (storage: Storage): ThemePreferences => {
  let storedSize = storage.getItem(THEME_STORAGE_KEYS.lyricSize);
  // 旧版默认 22px 只升级一次；之后用户主动选回 22px 时应保持原值。
  if (storage.getItem(THEME_STORAGE_KEYS.lyricSizeRevision) !== '2') {
    if (storedSize === '22') {
      storedSize = String(DEFAULT_THEME_PREFERENCES.lyricSize);
      storage.setItem(THEME_STORAGE_KEYS.lyricSize, storedSize);
    }
    storage.setItem(THEME_STORAGE_KEYS.lyricSizeRevision, '2');
  }
  return {
    themeMode: normalizeThemeMode(storage.getItem(THEME_STORAGE_KEYS.mode)),
    themeColor: normalizeThemeColor(storage.getItem(THEME_STORAGE_KEYS.color)),
    lyricSize: clampLyricSize(storedSize),
    lyricFont: normalizeLyricFont(storage.getItem(THEME_STORAGE_KEYS.lyricFont)),
    showDesktopLyric: storage.getItem(THEME_STORAGE_KEYS.showDesktopLyric) === 'true',
    lockDesktopLyric: storage.getItem(THEME_STORAGE_KEYS.lockDesktopLyric) === 'true',
    desktopLyricStroke: storage.getItem(THEME_STORAGE_KEYS.desktopLyricStroke) === 'true',
  };
};

export const applyStoredThemeToDocument = (storage: Storage, target: HTMLElement) => {
  const preferences = readThemePreferences(storage);
  const isDark = resolveThemeIsDark(preferences.themeMode);
  const tokens = resolveThemeTokens(preferences.themeMode, preferences.themeColor, isDark);

  applyThemeClasses(target, isDark);
  applyThemeVariables(target, tokens, {
    lyricSize: preferences.lyricSize,
    lyricFont: preferences.lyricFont,
  });

  return { preferences, isDark, tokens };
};
