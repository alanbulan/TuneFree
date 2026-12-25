import { isAndroid } from '../../../../core/ipc/env';
import { useId } from 'react';
import type { CloseBehavior } from '../../../../core/contexts/DesktopPreferencesContext';
import MotionChoice from '../../../components/MotionChoice';
import { isMacPlatform } from '../../../utils/platform';
import type { SettingsViewModel } from './useSettingsViewModel';

const closeBehaviorOptions: Array<{ label: string; value: CloseBehavior; hint: string }> = [
  { label: '每次询问', value: 'ask', hint: '关闭时弹出选择，可临时决定后台运行或退出。' },
  { label: '后台运行', value: 'tray', hint: '关闭主窗口后继续播放，再次打开 TuneFree 或点击系统托盘可恢复窗口。' },
  { label: '退出应用', value: 'exit', hint: '关闭主窗口时彻底退出，桌面歌词也会关闭。' },
];

const lyricDisplayModes = [
  { label: '逐行显示', value: 'line' as const },
  { label: '逐字动态', value: 'karaoke' as const },
];

export function GeneralSettingsCard({ model }: { model: SettingsViewModel['core'] }) {
  const indicatorId = useId();
  const activeCloseBehavior = closeBehaviorOptions.find((option) => option.value === model.closeBehavior);

  return (
    <div className="settings-stack">
      <div className="settings-group">
        <div className="settings-group-label">{isAndroid ? '音乐伙伴' : '窗口与常驻行为'}</div>
        <div className="settings-group-card">
          {!isAndroid && (
            <div className="settings-row is-stacked">
              <div className="settings-row-info">
                <span className="settings-row-title">关闭主窗口时</span>
                <p className="settings-row-desc">{activeCloseBehavior?.hint}</p>
              </div>
              <div className="settings-option-row is-wrap">
                {closeBehaviorOptions.map((option) => (
                  <MotionChoice
                    key={option.value}
                    type="button"
                    className="soft-button settings-toggle-button"
                    selected={model.closeBehavior === option.value}
                    indicatorId={indicatorId}
                    onClick={() => {
                      model.setCloseBehavior(option.value);
                      model.showToast(`关闭行为已设置为：${option.label}`, 'success');
                    }}
                  >
                    {option.label}
                  </MotionChoice>
                ))}
              </div>
            </div>
          )}
          <div className="settings-row">
            <div className="settings-row-info">
              <label htmlFor="pet-toggle" className="settings-row-title">显示音乐伙伴</label>
              <p className="settings-row-desc">
                Bloub 会随音乐与 AI 推荐切换状态；点击打招呼，拖动调整位置，右键可打开动作面板。
              </p>
            </div>
            <input
              type="checkbox"
              id="pet-toggle"
              className="settings-switch"
              checked={model.tempShowPet}
              onChange={(event) => model.setTempShowPet(event.target.checked)}
            />
          </div>
        </div>
      </div>
    </div>
  );
}

export function PlaybackSettingsCard({
  core,
  appearance,
}: {
  core: SettingsViewModel['core'];
  appearance: SettingsViewModel['appearance'];
}) {
  const indicatorId = useId();
  const modKey = isMacPlatform() ? '⌘' : 'Ctrl';

  return (
    <div className="settings-stack">
      <div className="settings-group">
        <div className="settings-group-label">歌词与本地下载</div>
        <div className="settings-group-card">
          <div className="settings-row">
            <div className="settings-row-info">
              <span className="settings-row-title">歌词显示方式</span>
              <p className="settings-row-desc">逐字动态仅在歌词源提供真实逐字时间轴时生效。</p>
            </div>
            <div className="settings-row-control settings-inline-segment">
              {lyricDisplayModes.map((option) => (
                <MotionChoice
                  key={option.value}
                  type="button"
                  className="soft-button settings-toggle-button"
                  selected={appearance.lyricDisplayMode === option.value}
                  indicatorId={`${indicatorId}-lyrics`}
                  onClick={() => appearance.changeLyricDisplayMode(option.value, option.label)}
                >
                  {option.label}
                </MotionChoice>
              ))}
            </div>
          </div>
          <div className="settings-row is-stacked">
            <div className="settings-row-info">
              <span className="settings-row-title">本地下载目录</span>
              <p className="settings-row-desc">默认下载到当前应用目录，播放时优先读取已缓存的本地文件。</p>
            </div>
            {!isAndroid && (
              <div className="settings-path-row">
                <input className="panel-input settings-path-input" readOnly value={core.downloadPath} placeholder="获取下载路径中..." />
                <button type="button" className="soft-button settings-path-button" onClick={() => void core.selectDownloadDir()}>
                  更改目录
                </button>
                <button type="button" className="soft-button settings-path-button" onClick={() => void core.resetDownloadDir()}>
                  恢复默认
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {!isAndroid && (
        <div className="settings-group">
          <div className="settings-group-label">键盘快捷键</div>
          <div className="settings-group-card">
            <dl className="settings-shortcut-list">
              <div><dt>播放 / 暂停</dt><dd><kbd>Space</kbd></dd></div>
              <div><dt>快退 / 快进 5 秒</dt><dd><kbd>←</kbd> / <kbd>→</kbd></dd></div>
              <div><dt>上一首 / 下一首</dt><dd><kbd>{modKey}+←</kbd> / <kbd>{modKey}+→</kbd></dd></div>
              <div><dt>聚焦搜索</dt><dd><kbd>{modKey}+F</kbd> / <kbd>{modKey}+K</kbd></dd></div>
              <div><dt>喜欢当前歌曲</dt><dd><kbd>{modKey}+L</kbd></dd></div>
            </dl>
          </div>
        </div>
      )}
    </div>
  );
}

export function AdvancedNetworkCard({ model }: { model: SettingsViewModel['core'] }) {
  return (
    <div className="settings-group">
      <div className="settings-group-label">网络与代理</div>
      <div className="settings-group-card">
        <div className="settings-row is-stacked">
          <div className="settings-row-info">
            <label htmlFor="cors-proxy-input" className="settings-row-title">CORS 代理</label>
            <p className="settings-row-desc">仅在需要自建转发代理时填写；留空将使用本地内置服务。</p>
          </div>
          <div className="settings-path-row">
            <input
              id="cors-proxy-input"
              className="panel-input settings-path-input"
              placeholder="留空使用内置代理（推荐）"
              value={model.tempProxy}
              onChange={(event) => model.setTempProxy(event.target.value)}
            />
            <button type="button" className="primary-button settings-path-button" onClick={model.saveCoreSettings}>
              保存配置
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
