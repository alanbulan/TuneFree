import { useId, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { motion } from 'framer-motion';
import { BrainCircuit, Palette, SlidersHorizontal, Wrench } from 'lucide-react';
import { MusicIcon } from '../../../core/components/Icons';
import RecommendationTaskProgressCard from './components/RecommendationTaskProgressCard';
import AppearanceSettingsCard from './settings/AppearanceSettingsCard';
import {
  AdvancedNetworkCard,
  GeneralSettingsCard,
  PlaybackSettingsCard,
} from './settings/DownloadSettingsCard';
import RecommendationSettingsCard from './settings/RecommendationSettingsCard';
import StorageAndBackupColumn from './settings/StorageAndBackupColumn';
import { useSettingsViewModel } from './settings/useSettingsViewModel';
import { consumeRequestedSettingsTab, type SettingsTabId } from '../../utils/settingsTarget';

const SETTINGS_TABS = [
  { id: 'general', label: '通用', icon: <SlidersHorizontal size={14} aria-hidden="true" /> },
  { id: 'appearance', label: '外观与歌词', icon: <Palette size={14} aria-hidden="true" /> },
  { id: 'playback', label: '播放', icon: <MusicIcon size={14} /> },
  { id: 'recommendation', label: '推荐与 AI', icon: <BrainCircuit size={14} aria-hidden="true" /> },
  { id: 'advanced', label: '高级', icon: <Wrench size={14} aria-hidden="true" /> },
] as const satisfies ReadonlyArray<{ id: SettingsTabId; label: string; icon: ReactNode }>;

const KEY_OFFSETS: Record<string, -1 | 1> = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 };

export default function SettingsView() {
  const model = useSettingsViewModel();
  const [activeTab, setActiveTab] = useState<SettingsTabId>(() => consumeRequestedSettingsTab() ?? 'general');
  const indicatorId = useId();
  const tabsRef = useRef<HTMLDivElement>(null);

  const handleTabKeyDown = (event: KeyboardEvent<HTMLButtonElement>) => {
    const offset = KEY_OFFSETS[event.key] ?? (event.key === 'Home' || event.key === 'End' ? 0 : null);
    if (offset === null) return;
    event.preventDefault();
    const current = SETTINGS_TABS.findIndex((tab) => tab.id === activeTab);
    const nextIndex = event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? SETTINGS_TABS.length - 1
        : (current + offset + SETTINGS_TABS.length) % SETTINGS_TABS.length;
    const nextTab = SETTINGS_TABS[nextIndex];
    setActiveTab(nextTab.id);
    tabsRef.current?.querySelector<HTMLButtonElement>(`#settings-tab-${nextTab.id}`)?.focus();
  };

  return (
    <div className="settings-page">
      <header className="settings-header">
        <div className="settings-heading">
          <h1 className="page-title">设置</h1>
          <p className="page-description">让 TuneFree 更合你的习惯。</p>
        </div>
        <div
          ref={tabsRef}
          className="settings-segmented"
          role="tablist"
          aria-label="设置分组"
        >
          {SETTINGS_TABS.map((tab) => {
            const selected = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                id={`settings-tab-${tab.id}`}
                type="button"
                role="tab"
                aria-selected={selected}
                tabIndex={selected ? 0 : -1}
                className={`settings-tab${selected ? ' is-active' : ''}`}
                onClick={() => setActiveTab(tab.id)}
                onKeyDown={handleTabKeyDown}
              >
                {selected && (
                  <motion.span
                    layoutId={`${indicatorId}-pill`}
                    className="settings-tab-pill"
                    transition={{ type: 'spring', stiffness: 460, damping: 36 }}
                    aria-hidden="true"
                  />
                )}
                <span className="settings-tab-content">
                  {tab.icon}
                  <span>{tab.label}</span>
                </span>
              </button>
            );
          })}
        </div>
      </header>

      <motion.section
        key={activeTab}
        id={`settings-panel-${activeTab}`}
        role="tabpanel"
        aria-labelledby={`settings-tab-${activeTab}`}
        className="settings-panel"
        initial={{ opacity: 0, y: 6 }}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.16, ease: [0.2, 0.8, 0.2, 1] }}
      >
        {activeTab === 'general' && <GeneralSettingsCard model={model.core} />}
        {activeTab === 'appearance' && <AppearanceSettingsCard model={model.appearance} />}
        {activeTab === 'playback' && <PlaybackSettingsCard core={model.core} appearance={model.appearance} />}
        {activeTab === 'recommendation' && (
          <>
            <RecommendationSettingsCard model={model.recommendation} />
            <RecommendationTaskProgressCard />
          </>
        )}
        {activeTab === 'advanced' && (
          <>
            <AdvancedNetworkCard model={model.core} />
            <StorageAndBackupColumn model={model.backup} />
          </>
        )}
      </motion.section>
    </div>
  );
}
