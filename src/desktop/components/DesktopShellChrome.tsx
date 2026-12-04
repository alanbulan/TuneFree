import { useId, type FormEvent } from 'react';
import { AnimatePresence, motion } from 'framer-motion';
import { BoxesIcon, HomeIcon, InfoIcon, LibraryIcon, SearchIcon,
  SettingsIcon, SidebarCollapseIcon, SidebarExpandIcon } from '../../core/components/Icons';
import { BookHeart, CircleUserRound, FolderDown, Laptop, Minus, Moon, Square, Sun, TextSearch, X } from 'lucide-react';
import { useTheme } from '../../core/contexts/ThemeContext';
import { getCurrentWindow, isTauri } from '../../core/ipc';
import type { DesktopView } from '../types';
import { detectDesktopPlatform, hasWindowsCaptionFont } from '../utils/platform';
import MotionChoice from './MotionChoice';
import Tooltip from './Tooltip';

const navItems: { view: DesktopView; label: string; icon: React.ReactNode }[] = [
  { view: 'home', label: '首页', icon: <HomeIcon size={17} /> },
  { view: 'search', label: '搜索', icon: <SearchIcon size={17} /> },
  { view: 'favorites', label: '收藏', icon: <BookHeart size={17} /> },
  { view: 'playlists', label: '歌单', icon: <LibraryIcon size={17} /> },
  { view: 'downloads', label: '下载', icon: <FolderDown size={17} /> },
  { view: 'sources', label: '音源', icon: <BoxesIcon size={17} /> },
  { view: 'accounts', label: '账号', icon: <CircleUserRound size={17} /> },
  { view: 'settings', label: '设置', icon: <SettingsIcon size={17} /> },
  { view: 'about', label: '关于', icon: <InfoIcon size={17} /> },
];

const navGroups = [
  { label: '发现', items: navItems.slice(0, 2) },
  { label: '音乐库', items: navItems.slice(2, 7) },
  { label: '', items: navItems.slice(7) },
];

const handleWindowControl = async (action: 'minimize' | 'maximize' | 'close') => {
  if (!isTauri()) return;
  try {
    const appWindow = getCurrentWindow();
    if (action === 'minimize') await appWindow.minimize();
    else if (action === 'maximize') await appWindow.toggleMaximize();
    else await appWindow.close();
  } catch (error) {
    console.error('Failed to control window:', error);
  }
};

function CaptionGlyph({ action, useFluentFont }: { action: 'minimize' | 'maximize' | 'close'; useFluentFont: boolean }) {
  if (useFluentFont) {
    const glyph = action === 'minimize' ? '\uE921' : action === 'maximize' ? '\uE922' : '\uE8BB';
    return <span className="win-caption-glyph" aria-hidden="true">{glyph}</span>;
  }
  if (action === 'minimize') return <Minus size={12} strokeWidth={1.6} aria-hidden="true" />;
  if (action === 'maximize') return <Square size={10} strokeWidth={1.6} aria-hidden="true" />;
  return <X size={12} strokeWidth={1.6} aria-hidden="true" />;
}

interface WindowBarProps {
  view: DesktopView;
  commandQuery: string;
  onCommandQueryChange: (query: string) => void;
  onCommandSearch: (event: FormEvent<HTMLFormElement>) => void;
  sidebarCollapsed: boolean;
  onToggleSidebar: () => void;
}

export function WindowBar({ view, commandQuery, onCommandQueryChange, onCommandSearch, sidebarCollapsed, onToggleSidebar }: WindowBarProps) {
  const { themeMode, setThemeMode } = useTheme();
  const native = isTauri();
  const platform = detectDesktopPlatform();
  const isNativeMac = native && platform === 'macos';
  const showCustomControls = native && !isNativeMac;
  const useFluentFont = platform === 'windows' && hasWindowsCaptionFont();
  const themeLabel = themeMode === 'light' ? '浅色' : themeMode === 'dark' ? '深色' : '随系统';
  const nextThemeMode = themeMode === 'light' ? 'dark' : themeMode === 'dark' ? 'system' : 'light';
  const nextThemeLabel = nextThemeMode === 'light' ? '浅色' : nextThemeMode === 'dark' ? '深色' : '随系统';
  return (
    <header className={`window-bar${isNativeMac ? ' is-macos' : ''}${showCustomControls ? ' has-caption-controls' : ''}`} data-tauri-drag-region>
      <div className="window-bar-leading" data-tauri-drag-region>
        {platform === 'windows' && <SidebarTopline collapsed={sidebarCollapsed} onToggle={onToggleSidebar} draggable />}
      </div>
      <div className="window-bar-search-zone" data-tauri-drag-region>
        {view !== 'search' && (
          <form className="command-search" onSubmit={onCommandSearch}>
            <TextSearch size={14} />
            <input aria-label="搜索音乐" value={commandQuery}
              onChange={(event) => onCommandQueryChange(event.target.value)} placeholder="搜索歌曲、歌手或专辑" />
          </form>
        )}
        <div className="window-bar-drag-filler" data-tauri-drag-region />
      </div>
      <div className="window-bar-trailing" data-tauri-drag-region>
        <Tooltip label={`当前主题：${themeLabel}\n点击切换到${nextThemeLabel}`} side="bottom">
          <button type="button" className="theme-toggle-btn"
            aria-label={`当前主题：${themeLabel}，点击切换到${nextThemeLabel}`}
            onClick={() => setThemeMode(nextThemeMode)}>
            <AnimatePresence initial={false} mode="wait">
              <motion.span key={themeMode} className="theme-mode-icon"
                initial={{ opacity: 0, rotate: -35, scale: 0.8 }} animate={{ opacity: 1, rotate: 0, scale: 1 }}
                exit={{ opacity: 0, rotate: 35, scale: 0.8 }} transition={{ duration: 0.14 }}>
                {themeMode === 'light' ? <Sun size={15} /> : themeMode === 'dark' ? <Moon size={15} /> : <Laptop size={15} />}
              </motion.span>
            </AnimatePresence>
          </button>
        </Tooltip>
        {showCustomControls && (
          <div className="window-controls">
            <Tooltip label="最小化" side="bottom">
              <button type="button" className="win-btn minimize" onClick={() => void handleWindowControl('minimize')} aria-label="最小化">
                <CaptionGlyph action="minimize" useFluentFont={useFluentFont} />
              </button>
            </Tooltip>
            <Tooltip label="最大化" side="bottom">
              <button type="button" className="win-btn maximize" onClick={() => void handleWindowControl('maximize')} aria-label="最大化">
                <CaptionGlyph action="maximize" useFluentFont={useFluentFont} />
              </button>
            </Tooltip>
            <Tooltip label="关闭" side="bottom">
              <button type="button" className="win-btn close" onClick={() => void handleWindowControl('close')} aria-label="关闭">
                <CaptionGlyph action="close" useFluentFont={useFluentFont} />
              </button>
            </Tooltip>
          </div>
        )}
      </div>
    </header>
  );
}

interface SidebarProps {
  view: DesktopView;
  collapsed: boolean;
  onToggle: () => void;
  onViewChange: (view: DesktopView) => void;
  showTopline: boolean;
}

function SidebarTopline({ collapsed, onToggle, draggable = false }: {
  collapsed: boolean;
  onToggle: () => void;
  draggable?: boolean;
}) {
  return (
    <div className="sidebar-topline" data-tauri-drag-region={draggable || undefined}>
      <div className="sidebar-brand" aria-label="TuneFree Desktop" data-tauri-drag-region={draggable || undefined}>
        <img className="brand-mark" src="/icon.svg" alt="" aria-hidden="true"
          draggable={draggable ? false : undefined} data-tauri-drag-region={draggable || undefined} />
        <span className="sidebar-title" data-tauri-drag-region={draggable || undefined}>TuneFree</span>
      </div>
      <Tooltip label={collapsed ? '展开侧边菜单' : '收起侧边菜单'}>
        <button type="button" className="sidebar-toggle"
          aria-label={collapsed ? '展开侧边菜单' : '收起侧边菜单'} onClick={onToggle}>
          {collapsed ? <SidebarExpandIcon size={16} /> : <SidebarCollapseIcon size={16} />}
        </button>
      </Tooltip>
    </div>
  );
}

export function DesktopSidebar({ view, collapsed, onToggle, onViewChange, showTopline }: SidebarProps) {
  const indicatorId = useId();
  return (
    <aside className="sidebar">
      {showTopline && <SidebarTopline collapsed={collapsed} onToggle={onToggle} />}
      <nav className="sidebar-navigation" aria-label="主导航">
        {navGroups.map((group, index) => (
          <div className="sidebar-nav-section" key={group.label || 'app'}>
            {group.label && <p className="sidebar-section-title">{group.label}</p>}
            <div className={`nav-group${index === 2 ? ' nav-group-secondary' : ''}`}>
              {group.items.map((item) => (
                <Tooltip key={item.view} label={item.label} disabled={!collapsed}>
                  <MotionChoice selected={view === item.view} indicatorId={`${indicatorId}-${collapsed ? 'collapsed' : 'expanded'}`}
                    className="nav-button" aria-label={item.label} aria-pressed={undefined}
                    aria-current={view === item.view ? 'page' : undefined}
                    onClick={() => onViewChange(item.view)}>
                    {item.icon}<span>{item.label}</span>
                  </MotionChoice>
                </Tooltip>
              ))}
            </div>
          </div>
        ))}
      </nav>
    </aside>
  );
}
