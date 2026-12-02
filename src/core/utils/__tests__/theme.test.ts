import { describe, expect, it } from 'vitest';
import {
  bestOnColor,
  contrastRatio,
  DARK_THEME_SURFACES,
  hexToRgb,
  LIGHT_THEME_SURFACES,
  minContrastRatio,
} from '../colorContrast';
import {
  DEFAULT_THEME_PREFERENCES,
  LYRIC_FONT_OPTIONS,
  PRESET_COLORS,
  applyThemeVariables,
  buildThemeSnapshot,
  clampLyricSize,
  isLowContrastAccent,
  normalizeLyricFont,
  normalizeThemeColor,
  normalizeThemeMode,
  readThemePreferences,
  resolveThemeIsDark,
  resolveThemeTokens,
  THEME_STORAGE_KEYS,
  writeThemeSnapshot,
} from '../theme';

const createStorage = (entries: Record<string, string>): Storage => ({
  getItem: (key: string) => entries[key] ?? null,
  setItem: () => {},
  removeItem: () => {},
  clear: () => {},
  key: () => null,
  length: 0,
}) as Storage;

const createTarget = () => {
  const properties: Record<string, string> = {};
  const element = {
    style: {
      setProperty: (name: string, value: string) => {
        properties[name] = value;
      },
    },
  } as unknown as HTMLElement;
  return { element, properties };
};

describe('normalizeLyricFont', () => {
  it('accepts every value offered by the appearance dropdown', () => {
    for (const option of LYRIC_FONT_OPTIONS) {
      expect(normalizeLyricFont(option.value)).toBe(option.value);
    }
    expect(normalizeLyricFont(DEFAULT_THEME_PREFERENCES.lyricFont))
      .toBe(DEFAULT_THEME_PREFERENCES.lyricFont);
  });

  it('rejects arbitrary strings that could break out of the CSS value', () => {
    expect(normalizeLyricFont('serif; } html { display: none; } /*'))
      .toBe(DEFAULT_THEME_PREFERENCES.lyricFont);
    expect(normalizeLyricFont('Comic Sans MS')).toBe(DEFAULT_THEME_PREFERENCES.lyricFont);
    expect(normalizeLyricFont('')).toBe(DEFAULT_THEME_PREFERENCES.lyricFont);
    expect(normalizeLyricFont(null)).toBe(DEFAULT_THEME_PREFERENCES.lyricFont);
    expect(normalizeLyricFont(42)).toBe(DEFAULT_THEME_PREFERENCES.lyricFont);
  });

  it('tolerates surrounding whitespace on whitelisted values', () => {
    const font = LYRIC_FONT_OPTIONS[1].value;
    expect(normalizeLyricFont(`  ${font}  `)).toBe(font);
  });
});

describe('readThemePreferences', () => {
  it('upgrades the old default once and preserves later font choices', () => {
    localStorage.clear();
    expect(readThemePreferences(localStorage).lyricSize).toBe(32);
    localStorage.clear();
    localStorage.setItem(THEME_STORAGE_KEYS.lyricSize, '22');
    expect(readThemePreferences(localStorage).lyricSize).toBe(32);
    expect(localStorage.getItem(THEME_STORAGE_KEYS.lyricSize)).toBe('32');
    localStorage.setItem(THEME_STORAGE_KEYS.lyricSize, '22');
    expect(readThemePreferences(localStorage).lyricSize).toBe(22);
    localStorage.clear();
    localStorage.setItem(THEME_STORAGE_KEYS.lyricSize, '28');
    expect(readThemePreferences(localStorage).lyricSize).toBe(28);
    localStorage.clear();
  });

  it('falls back to defaults for tampered storage values', () => {
    const preferences = readThemePreferences(createStorage({
      [THEME_STORAGE_KEYS.mode]: 'neon',
      [THEME_STORAGE_KEYS.color]: 'not-a-color',
      [THEME_STORAGE_KEYS.lyricSize]: '999',
      [THEME_STORAGE_KEYS.lyricFont]: 'evil}',
    }));
    expect(preferences.themeMode).toBe(DEFAULT_THEME_PREFERENCES.themeMode);
    expect(preferences.themeColor).toBe(DEFAULT_THEME_PREFERENCES.themeColor);
    expect(preferences.lyricSize).toBe(64);
    expect(preferences.lyricFont).toBe(DEFAULT_THEME_PREFERENCES.lyricFont);
    expect(preferences.showDesktopLyric).toBe(false);
  });

  it('keeps valid stored values', () => {
    const font = LYRIC_FONT_OPTIONS[2].value;
    const preferences = readThemePreferences(createStorage({
      [THEME_STORAGE_KEYS.mode]: 'dark',
      [THEME_STORAGE_KEYS.color]: '#00c7be',
      [THEME_STORAGE_KEYS.lyricSize]: '28',
      [THEME_STORAGE_KEYS.lyricFont]: font,
      [THEME_STORAGE_KEYS.showDesktopLyric]: 'true',
      [THEME_STORAGE_KEYS.lockDesktopLyric]: 'true',
      [THEME_STORAGE_KEYS.desktopLyricStroke]: 'true',
    }));
    expect(preferences).toEqual({
      themeMode: 'dark',
      themeColor: '#00c7be',
      lyricSize: 28,
      lyricFont: font,
      showDesktopLyric: true,
      lockDesktopLyric: true,
      desktopLyricStroke: true,
    });
  });
});

describe('applyThemeVariables', () => {
  it('writes accent, accent-text and on-accent tokens through setProperty without !important', () => {
    const { element, properties } = createTarget();
    const tokens = resolveThemeTokens('light', '#007aff', false);

    applyThemeVariables(element, tokens);

    expect(properties['--accent']).toBe('#007aff');
    expect(properties['--accent-rgb']).toBe('0, 122, 255');
    expect(properties['--accent-soft']).toBe('rgba(0, 122, 255,.12)');
    expect(properties['--accent-text']).toBe(tokens.accentText);
    expect(properties['--on-accent']).toBe(tokens.onAccent);
  });

  it('sanitizes the lyric font before it reaches the CSS custom property', () => {
    const { element, properties } = createTarget();
    const tokens = resolveThemeTokens('dark', '#fa233b', true);

    applyThemeVariables(element, tokens, { lyricSize: 999, lyricFont: 'x; }*{display:none}' });

    expect(properties['--lyric-font-size']).toBe('64px');
    expect(properties['--lyric-font-family']).toBe(DEFAULT_THEME_PREFERENCES.lyricFont);
  });
});

describe('theme resolution helpers', () => {
  it('resolves dark mode from the explicit mode or the system preference', () => {
    expect(resolveThemeIsDark('dark', false)).toBe(true);
    expect(resolveThemeIsDark('light', true)).toBe(false);
    expect(resolveThemeIsDark('system', true)).toBe(true);
    expect(resolveThemeIsDark('system', false)).toBe(false);
  });

  it('preserves user accent fill and guarantees contrast targets for every preset in light and dark mode', () => {
    for (const preset of PRESET_COLORS) {
      for (const isDark of [false, true]) {
        const mode = isDark ? 'dark' : 'light';
        const surfaces = isDark ? DARK_THEME_SURFACES : LIGHT_THEME_SURFACES;
        const tokens = resolveThemeTokens(mode, preset.color, isDark);
        expect(tokens.accent).toBe(preset.color);
        expect(minContrastRatio(hexToRgb(tokens.accentText), surfaces)).toBeGreaterThanOrEqual(4.5);
        expect(tokens.onAccent).toBe(bestOnColor(hexToRgb(tokens.accent)));
        expect(contrastRatio(hexToRgb(tokens.onAccent), hexToRgb(tokens.accent))).toBeGreaterThanOrEqual(3);
      }
    }
  });

  it('flags low-contrast accents accurately across light and dark modes', () => {
    expect(isLowContrastAccent('light', '#ffcc00', false)).toBe(true);
    expect(isLowContrastAccent('light', '#5856d6', false)).toBe(false);
    expect(isLowContrastAccent('dark', '#00c7be', true)).toBe(false);
    expect(isLowContrastAccent('dark', '#1d1d42', true)).toBe(true);
  });

  it('builds and persists boot snapshots safely', () => {
    const store: Record<string, string> = {};
    const storage = {
      ...createStorage(store),
      setItem: (k: string, v: string) => { store[k] = v; },
    } as Storage;
    const snapshot = buildThemeSnapshot({
      themeMode: 'system',
      themeColor: '#ffcc00',
      lyricSize: 30,
      lyricFont: LYRIC_FONT_OPTIONS[0].value,
    });
    expect(snapshot.mode).toBe('system');
    expect(snapshot.light['--accent']).toBe('#ffcc00');
    expect(snapshot.light['--accent-text']).not.toBe('#ffcc00');
    expect(snapshot.dark['--on-accent']).toBe('#000000');

    writeThemeSnapshot(storage, {
      themeMode: 'light',
      themeColor: '#fa233b',
      lyricSize: 32,
      lyricFont: LYRIC_FONT_OPTIONS[0].value,
    });
    expect(JSON.parse(store[THEME_STORAGE_KEYS.snapshot]).mode).toBe('light');

    const failingStorage = {
      ...createStorage({}),
      setItem: () => { throw new Error('quota'); },
    } as Storage;
    expect(() => writeThemeSnapshot(failingStorage, DEFAULT_THEME_PREFERENCES)).not.toThrow();
  });

  it('normalizes modes, colors and sizes', () => {
    expect(normalizeThemeMode('light')).toBe('light');
    expect(normalizeThemeMode('sepia')).toBe(DEFAULT_THEME_PREFERENCES.themeMode);
    expect(normalizeThemeColor('red')).toBe('#fa233b');
    expect(normalizeThemeColor('#ABC')).toBe('#aabbcc');
    expect(clampLyricSize(4)).toBe(14);
    expect(clampLyricSize('20')).toBe(20);
  });
});
