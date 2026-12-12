import { useEffect, useState } from 'react';
import { MotionConfig } from 'framer-motion';
import { DesktopPreferencesProvider } from '../core/contexts/DesktopPreferencesContext';
import { LibraryProvider } from '../core/contexts/LibraryContext';
import { PlayerProvider } from '../core/contexts/PlayerContext';
import { ThemeProvider } from '../core/contexts/ThemeContext';
import { invokeCommand, isTauri, toIpcError } from '../core/ipc';
import { setLocalServerInfo } from '../core/services/config';
import { DialogProvider } from './components/DialogHost';
import DesktopShell from './components/DesktopShell';
import { DesktopShortcuts } from './components/DesktopShortcuts';
import { RecommendationSyncBridge } from './components/RecommendationSyncBridge';
import { RecommendationRuntime } from './components/RecommendationRuntime';
import { LibrarySaveNotice } from './components/LibrarySaveNotice';
import { MusicSourceRuntime } from './components/MusicSourceRuntime';
import { ToastProvider } from './components/ToastHost';
import { DownloadProvider } from './hooks/useSongDownload';
import type { DesktopView } from './types';

const viewPaths: Record<DesktopView, string> = {
  home: '/',
  search: '/search',
  favorites: '/library',
  playlists: '/library/playlists',
  downloads: '/library/downloads',
  sources: '/library/sources',
  accounts: '/library/accounts',
  settings: '/library/settings',
  about: '/library/about',
};

const routeViews = (Object.keys(viewPaths) as DesktopView[])
  .filter((view) => view !== 'home')
  .sort((left, right) => viewPaths[right].length - viewPaths[left].length);

const getViewFromPath = (fallback: DesktopView): DesktopView => {
  if (typeof window === 'undefined') return fallback;
  const path = window.location.pathname;
  return routeViews.find((view) => path.startsWith(viewPaths[view])) ?? fallback;
};

export default function DesktopApp({ initialView = 'home' }: { initialView?: DesktopView }) {
  const [view, setView] = useState<DesktopView>(() => getViewFromPath(initialView));
  const [isReady, setIsReady] = useState(false);
  const [serverReady, setServerReady] = useState(() => !isTauri());
  const [serverError, setServerError] = useState('');

  useEffect(() => {
    if (!isTauri()) return;

    let cancelled = false;
    void invokeCommand('get_local_server_info')
      .then((info) => {
        if (cancelled) return;
        setLocalServerInfo(info);
        setServerReady(true);
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setServerError(`本地音乐服务启动失败：${toIpcError(error).message}`);
      });

    return () => {
      cancelled = true;
    };
  }, []);

  useEffect(() => {
    const timer = setTimeout(() => {
      setIsReady(true);
    }, 120);
    return () => clearTimeout(timer);
  }, []);

  useEffect(() => {
    if (!serverReady || !isReady || !isTauri()) return;
    // Effects run after React commits the shell. Verify that mount explicitly;
    // an occluded WKWebView suspends rAF even when its native window is visible.
    if (!document.querySelector('.app-root.is-ready .desktop-shell')) return;
    const confirmReady = () => {
      void invokeCommand('mark_frontend_ready').catch((error: unknown) => {
        console.error('确认主界面启动就绪失败', error);
      });
    };
    if (document.visibilityState === 'hidden') {
      const timer = setTimeout(confirmReady, 0);
      return () => clearTimeout(timer);
    }
    const frame = requestAnimationFrame(confirmReady);
    return () => cancelAnimationFrame(frame);
  }, [isReady, serverReady]);

  // 禁用右键和刷新等浏览器原生行为，确保原生桌面体验
  useEffect(() => {
    if (!isTauri()) return;

    const handleContextMenu = (event: MouseEvent) => {
      event.preventDefault();
    };

    const handleKeyDown = (event: KeyboardEvent) => {
      const key = event.key.toLowerCase();
      if (event.key === 'F5' || (event.ctrlKey && (key === 'r' || (event.shiftKey && key === 'i')))) {
        event.preventDefault();
      }
    };

    document.addEventListener('contextmenu', handleContextMenu);
    document.addEventListener('keydown', handleKeyDown);

    return () => {
      document.removeEventListener('contextmenu', handleContextMenu);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, []);

  useEffect(() => {
    const syncViewFromPath = () => setView(getViewFromPath(initialView));
    window.addEventListener('popstate', syncViewFromPath);
    return () => window.removeEventListener('popstate', syncViewFromPath);
  }, [initialView]);

  const handleViewChange = (nextView: DesktopView) => {
    setView(nextView);
    const nextPath = viewPaths[nextView];
    if (window.location.pathname !== nextPath) {
      window.history.pushState({}, '', nextPath);
    }
  };

  if (!serverReady) {
    return (
      <div className="desktop-app is-booting">
        <p className={`boot-notice ${serverError ? 'is-error' : ''}`}>
          {serverError || '正在启动本地音乐服务…'}
        </p>
      </div>
    );
  }

  return (
    <MotionConfig reducedMotion="user">
    <ThemeProvider>
      <DesktopPreferencesProvider>
        <LibraryProvider>
          <PlayerProvider>
            <DialogProvider>
              <ToastProvider>
                <DownloadProvider>
                  <RecommendationSyncBridge />
                  <RecommendationRuntime />
                  <MusicSourceRuntime />
                  <LibrarySaveNotice />
                  <DesktopShortcuts onViewChange={handleViewChange} />
                  <div className={`desktop-app app-root ${isReady ? 'is-ready' : ''}`}>
                    <DesktopShell view={view} onViewChange={handleViewChange} />
                  </div>
                </DownloadProvider>
              </ToastProvider>
            </DialogProvider>
          </PlayerProvider>
        </LibraryProvider>
      </DesktopPreferencesProvider>
    </ThemeProvider>
    </MotionConfig>
  );
}
