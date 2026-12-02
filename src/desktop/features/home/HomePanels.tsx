import { useId, useMemo, useRef, useSyncExternalStore } from 'react';
import { ArrowRight, BrainCircuit, ListStart, LoaderCircle, MessageCircleHeart, ScanSearch } from 'lucide-react';
import { MusicIcon } from '../../../core/components/Icons';
import { getImgReferrerPolicy } from '../../../core/services/api';
import { subscribeMusicSources } from '../../../core/services/sources/manager';
import { getSourceGeneration, topListPlatforms } from '../../../core/services/sources/registry';
import type { Song, TopList } from '../../../core/types';
import { getMusicSourceLabel } from '../../../core/utils/musicSource';
import MotionChoice from '../../components/MotionChoice';
import Tooltip from '../../components/Tooltip';
import VirtualRail from '../../components/VirtualRail';
import ListeningPortraitCard from './ListeningPortraitCard';

export function HomeHero({
  greeting, favoritesCount, playlistsCount, firstSong, selectionName, onPlay, onOpenSettings, onOpenFavorites, onOpenPlaylists,
}: {
  greeting: string;
  favoritesCount: number;
  playlistsCount: number;
  firstSong?: Song;
  selectionName: string;
  onPlay: (song: Song) => void;
  onOpenSettings: () => void;
  onOpenFavorites: () => void;
  onOpenPlaylists: () => void;
}) {
  return (
    <section className="hero-grid">
      <div className="hero-card">
        <p className="eyebrow">让音乐陪你度过此刻</p>
        <h1 className="hero-title">{greeting}</h1>
        <p className="hero-copy">从熟悉的旋律，到下一首心动。</p>
        {firstSong && (
          <Tooltip label={`播放 ${selectionName || '当前歌单'}`}>
            <button type="button" className="primary-button hero-play"
              onClick={() => onPlay(firstSong)}>
              <ListStart size={15} aria-hidden="true" /> 播放当前歌单
            </button>
          </Tooltip>
        )}
      </div>
      <ListeningPortraitCard onOpenSettings={onOpenSettings} />
      <div className="stat-card home-library-stats" aria-label="我的音乐库">
        <button type="button" className="home-library-stat-button" onClick={onOpenFavorites}>
          <span>收藏歌曲</span><strong>{favoritesCount}</strong>
        </button>
        <button type="button" className="home-library-stat-button" onClick={onOpenPlaylists}>
          <span>我的歌单</span><strong>{playlistsCount}</strong>
        </button>
      </div>
    </section>
  );
}

/**
 * 首页音源标签。
 *
 * 平台部分从注册表的 `topListPlatforms()` 派生——首页展示的是榜单，所以取
 * 「有榜单能力」的平台，而不是所有可搜索平台。写死清单会和搜索页的来源
 * 各说各话（这正是之前哔哩哔哩混进来的原因），派生之后两边始终一致。
 *
 * 订阅源代数：注册表是可变的（内置脚本异步就绪、用户导入 / 停用音源），
 * 不订阅的话标签会一直停在首次渲染的那份清单上。
 */
const buildHomeSources = (_generation: number) => [
  ...topListPlatforms().map((key) => ({ key, label: getMusicSourceLabel(key) })),
  { key: 'recommendation', label: '为你推荐' },
  { key: 'embeat', label: 'AI 搜歌' },
];

export function HomeSourceTabs({ activeSource, onChange }: { activeSource: string; onChange: (source: string) => void }) {
  const indicatorId = useId();
  const sourceGeneration = useSyncExternalStore(subscribeMusicSources, getSourceGeneration, getSourceGeneration);
  const sources = useMemo(() => buildHomeSources(sourceGeneration), [sourceGeneration]);
  return (
    <div className="section-header home-source-header">
      <h2 className="section-title">发现音乐</h2>
      <div className="source-switch" role="group" aria-label="选择音源或推荐方式">
        {sources.map((source) => (
          <MotionChoice key={source.key} indicatorId={indicatorId} selected={activeSource === source.key}
            className={`source-chip${source.key === 'recommendation' ? ' source-chip-divider' : ''}`}
            onClick={() => onChange(source.key)}>
            {source.key === 'recommendation' && <BrainCircuit size={14} />}
            {source.key === 'embeat' && <ScanSearch size={14} aria-hidden="true" />}
            <span>{source.label}</span>
          </MotionChoice>
        ))}
      </div>
    </div>
  );
}

const contextTags = ['下雨天的咖啡馆', '沉浸写代码', '晨起舒缓轻音乐', '夜晚散步'];

export function ContextSearchPanel({
  query, loading, onQueryChange, onSearch, onCancel,
}: {
  query: string;
  loading: boolean;
  onQueryChange: (query: string) => void;
  onSearch: (query: string) => void;
  onCancel: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const fillPrompt = (prompt: string) => {
    onQueryChange(prompt);
    inputRef.current?.focus();
  };
  return (
    <section className="context-search-panel" aria-labelledby="context-search-title">
      <div className="context-search-head">
        <div className="context-heading">
          <span className="context-heading-icon" aria-hidden="true"><MessageCircleHeart size={21} /></span>
          <div>
            <h3 id="context-search-title">这一刻，想听什么？</h3>
            <p>一种心情、一个场景，让音乐跟上你的此刻。</p>
          </div>
        </div>
      </div>
      <form className="context-search-form" onSubmit={(event) => {
        event.preventDefault();
        if (!loading && query.trim()) onSearch(query.trim());
      }}>
        <input ref={inputRef} type="text" className="context-search-input" value={query}
          aria-label="描述想听的音乐" disabled={loading}
          onChange={(event) => onQueryChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && event.nativeEvent.isComposing) event.preventDefault();
          }}
          placeholder="例如：适合雨天独处的轻柔爵士" />
        {loading ? (
          <button type="button" className="soft-button context-search-submit" onClick={onCancel}>停止生成</button>
        ) : (
          <button type="submit" className="primary-button context-search-submit" disabled={!query.trim()}>
            生成歌单 <ArrowRight size={16} />
          </button>
        )}
      </form>
      <div className="context-tag-row">
        <span className="context-tag-label">试试</span>
        {contextTags.map((tag) => (
          <button key={tag} type="button" className="context-tag" disabled={loading}
            onClick={() => fillPrompt(tag)}>{tag}</button>
        ))}
      </div>
      <p className="context-search-status" role="status">
        {loading ? <><LoaderCircle size={14} className="context-loading-icon" /> 正在为你挑选音乐…</>
          : '选择一个灵感，或用自己的话描述。准备好后，按 Enter 生成。'}
      </p>
    </section>
  );
}

export function HomeTopListRail({
  activeSource, topLists, loadingLists, browseError, selectedTopListId, onSelect, onRetry,
}: {
  activeSource: string;
  topLists: TopList[];
  loadingLists: boolean;
  browseError: string;
  selectedTopListId: string | null;
  onSelect: (list: TopList) => void;
  onRetry: () => void;
}) {
  if (loadingLists && topLists.length === 0) {
    return (
      <div className="toplist-grid skeleton-rail" aria-busy="true" aria-label="榜单加载中">
        {Array.from({ length: 9 }).map((_, index) => (
          <div className="toplist-card skeleton-toplist-card" key={index}>
            <div className="cover-tile skeleton-block" /><span className="skeleton-line skeleton-card-title" /><span className="skeleton-line skeleton-card-subtitle" />
          </div>
        ))}
      </div>
    );
  }
  if (topLists.length === 0) {
    return (
      <div className="empty-state toplist-empty">
        <div className="toplist-empty-body">
          <p>{browseError ? '当前音源榜单加载失败，可稍后重试或切换其他音源。' : '当前音源暂无可用榜单，请稍后重试或切换其他音源。'}</p>
          <button type="button" className="soft-button" onClick={onRetry}>重新加载</button>
        </div>
      </div>
    );
  }
  return (
    <VirtualRail
      items={topLists}
      itemWidth={164}
      itemHeight={236}
      className="toplist-grid"
      getKey={(list) => String(list.id)}
      renderItem={(list, _index, style) => {
        const cover = list.coverImgUrl || list.picUrl;
        return (
          <button type="button" className={`toplist-card ${selectedTopListId === `${activeSource}:${list.id}` ? 'active' : ''}`} style={style} aria-pressed={selectedTopListId === `${activeSource}:${list.id}`} onClick={() => onSelect(list)}>
            <div className="cover-tile">{cover ? <img src={cover} alt={list.name} referrerPolicy={getImgReferrerPolicy(cover)} loading="lazy" /> : <MusicIcon size={28} />}</div>
            <h3>{list.name}</h3><p>{list.updateFrequency || '每日更新'}</p>
          </button>
        );
      }}
    />
  );
}
