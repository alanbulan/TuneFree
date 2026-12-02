import type { LibraryView } from '../../types';
import FavoritesView from './FavoritesView';
import PlaylistsView from './PlaylistsView';
import DownloadsView from './DownloadsView';
import SourcesView from './SourcesView';
import SettingsView from './SettingsView';
import AboutView from './AboutView';
import AccountsView from './AccountsView';

const viewMeta: Partial<Record<LibraryView, { description: string; title: string }>> = {
  accounts: { description: '用自己的音乐账号听歌，喜欢的歌单也在这里。', title: '平台账号' },
  about: { description: '版本信息、技术栈与开源致谢。', title: '关于' },
};

interface DesktopLibraryProps {
  activeView: LibraryView;
}

export default function DesktopLibrary({ activeView }: DesktopLibraryProps) {
  const meta = viewMeta[activeView];

  return (
    <div className="library-view-shell">
      {meta && (
        <div className="page-header library-page-header">
          <div>
            <h1 className="page-title">{meta.title}</h1>
            <p className="page-description">{meta.description}</p>
          </div>
        </div>
      )}

      {activeView === 'favorites' && <FavoritesView />}
      {activeView === 'playlists' && <PlaylistsView />}
      {activeView === 'downloads' && <DownloadsView />}
      {activeView === 'sources' && <SourcesView />}
      {activeView === 'accounts' && <AccountsView />}
      {activeView === 'settings' && <SettingsView />}
      {activeView === 'about' && <AboutView />}
    </div>
  );
}
