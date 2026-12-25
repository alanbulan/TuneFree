import { isAndroid } from '../../../../core/ipc/env';
import { useId, type CSSProperties } from 'react';
import {
  LYRIC_FONT_OPTIONS,
  LYRIC_SIZE_MAX,
  LYRIC_SIZE_MIN,
} from '../../../../core/utils/theme';
import MotionChoice from '../../../components/MotionChoice';
import ColorPalette from '../components/ColorPalette';
import CustomSelect from '../components/CustomSelect';
import type { SettingsViewModel } from './useSettingsViewModel';

const themeModes = [
  { label: '浅色模式', value: 'light' as const },
  { label: '深色模式', value: 'dark' as const },
  { label: '跟随系统', value: 'system' as const },
];

export default function AppearanceSettingsCard({ model }: { model: SettingsViewModel['appearance'] }) {
  const indicatorId = useId();

  return (
    <div className="settings-stack">
      <div className="settings-group">
        <div className="settings-group-label">主题外观</div>
        <div className="settings-group-card">
          <div className="settings-row">
            <div className="settings-row-info">
              <span className="settings-row-title">主题模式</span>
              <p className="settings-row-desc">切换浅色、深色或自动跟随系统外观。</p>
            </div>
            <div className="settings-row-control settings-inline-segment">
              {themeModes.map((mode) => (
                <MotionChoice
                  key={mode.value}
                  type="button"
                  className="soft-button settings-toggle-button"
                  selected={model.themeMode === mode.value}
                  indicatorId={`${indicatorId}-theme`}
                  onClick={() => model.setThemeMode(mode.value)}
                >
                  {mode.label}
                </MotionChoice>
              ))}
            </div>
          </div>
          <div className="settings-row is-stacked">
            <div className="settings-row-info">
              <span className="settings-row-title">强调主题色</span>
              <p className="settings-row-desc">选择预设或自定义品牌强调色，即时应用到整个应用。</p>
            </div>
            <ColorPalette value={model.themeColor} onChange={model.setThemeColor} />
          </div>
        </div>
      </div>

      <div className="settings-group">
        <div className="settings-group-label">{isAndroid ? '歌词排版' : '歌词排版与桌面歌词'}</div>
        <div className="settings-group-card">
          <div className="settings-row is-stacked">
            <div className="settings-row-head">
              <span className="settings-row-title">歌词字号</span>
              <span className="settings-value-badge">{model.lyricSize}px</span>
            </div>
            <div className="settings-slider-row">
              <span className="settings-slider-hint">小</span>
              <input
                type="range"
                aria-label="歌词字号大小"
                className="settings-range"
                style={{ '--progress': `${((model.lyricSize - LYRIC_SIZE_MIN) / (LYRIC_SIZE_MAX - LYRIC_SIZE_MIN)) * 100}%` } as CSSProperties}
                min={LYRIC_SIZE_MIN}
                max={LYRIC_SIZE_MAX}
                value={model.lyricSize}
                onChange={(event) => model.setLyricSize(parseInt(event.target.value, 10))}
              />
              <span className="settings-slider-hint is-large">大</span>
            </div>
          </div>
          <div className="settings-row">
            <div className="settings-row-info">
              <span className="settings-row-title">歌词字体</span>
              {!isAndroid && <p className="settings-row-desc">同时应用于全屏歌词与桌面悬浮歌词。</p>}
            </div>
            <div className="settings-row-control settings-select-slot">
              <CustomSelect value={model.lyricFont} options={[...LYRIC_FONT_OPTIONS]} onChange={model.setLyricFont} />
            </div>
          </div>
          {!isAndroid && (
            <>
              <div className="settings-row">
                <div className="settings-row-info">
                  <label htmlFor="show-lyric-toggle" className="settings-row-title">启用桌面歌词</label>
                  <p className="settings-row-desc">在桌面悬浮显示当前播放歌词。</p>
                </div>
                <input
                  type="checkbox"
                  id="show-lyric-toggle"
                  className="settings-switch"
                  checked={model.showDesktopLyric}
                  onChange={(event) => model.setShowDesktopLyric(event.target.checked)}
                />
              </div>
              <div className="settings-row">
                <div className="settings-row-info">
                  <label htmlFor="lock-lyric-toggle" className="settings-row-title">锁定桌面歌词</label>
                  <p className="settings-row-desc">锁定后鼠标将 100% 穿透悬浮窗，右击底部「LRC」可解锁。</p>
                </div>
                <input
                  type="checkbox"
                  id="lock-lyric-toggle"
                  className="settings-switch"
                  checked={model.lockDesktopLyric}
                  onChange={(event) => {
                    const locked = event.target.checked;
                    model.setLockDesktopLyric(locked);
                    model.showToast(locked ? '桌面歌词已锁定（鼠标穿透）' : '桌面歌词已解锁', 'success');
                  }}
                />
              </div>
              <div className="settings-row">
                <div className="settings-row-info">
                  <label htmlFor="stroke-lyric-toggle" className="settings-row-title">歌词描边</label>
                  <p className="settings-row-desc">为透明窗口字幕增加细描边，提升亮色桌面下的可读性。</p>
                </div>
                <input
                  type="checkbox"
                  id="stroke-lyric-toggle"
                  className="settings-switch"
                  checked={model.desktopLyricStroke}
                  onChange={(event) => model.setDesktopLyricStroke(event.target.checked)}
                />
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
