export type DesktopPlatform = 'macos' | 'windows' | 'other';

/** 按 UA 同步识别桌面平台（与 src/main.tsx 的 macOS 判断保持一致），供标题栏与快捷键首帧使用。 */
export const detectDesktopPlatform = (): DesktopPlatform => {
  if (typeof navigator === 'undefined') return 'other';
  const ua = navigator.userAgent;
  if (/Macintosh|MacIntel|Mac OS X/i.test(ua)) return 'macos';
  if (/Windows/i.test(ua)) return 'windows';
  return 'other';
};

export const isMacPlatform = (): boolean => detectDesktopPlatform() === 'macos';

/** 检查系统是否已安装 Windows 11/10 原生图标字体，避免在无字体环境出现缺字方块。 */
export const hasWindowsCaptionFont = (): boolean => {
  if (typeof document === 'undefined' || !document.fonts?.check) return false;
  try {
    return (
      document.fonts.check('10px "Segoe Fluent Icons"')
      || document.fonts.check('10px "Segoe MDL2 Assets"')
    );
  } catch {
    return false;
  }
};
