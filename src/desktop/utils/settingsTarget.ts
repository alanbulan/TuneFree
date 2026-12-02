export type SettingsTabId = 'general' | 'appearance' | 'playback' | 'recommendation' | 'advanced';

let pendingSettingsTab: SettingsTabId | null = null;

/** 供跨页面入口（如首页「配置 AI」）指定下一次打开设置页时默认落定的分组。 */
export function requestSettingsTab(tab: SettingsTabId): void {
  pendingSettingsTab = tab;
}

/** 读取并消费一次性目标分组，避免后续从侧边栏进入设置页时沿用旧目标。 */
export function consumeRequestedSettingsTab(): SettingsTabId | null {
  const tab = pendingSettingsTab;
  pendingSettingsTab = null;
  return tab;
}
