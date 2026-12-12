import { useCallback, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { MusicIcon } from '../../../core/components/Icons';
import { useFavoriteAction } from '../../hooks/useFavoriteAction';
import { usePlayerActions, usePlayerNowPlaying } from '../../../core/contexts/PlayerContext';
import { searchAggregate, searchSongs } from '../../../core/services/api';
import { getSourceGeneration, searchUsesGDStudioQuota } from '../../../core/services/sources/registry';
import { CircuitOpenError } from '../../../core/services/sources/circuitBreaker';
import { subscribeMusicSources } from '../../../core/services/sources/manager';
import type { Song } from '../../../core/types';
import {
  GD_STUDIO_RATE_LIMIT_HINT,
  getMusicSourceLabel,
} from '../../../core/utils/musicSource';
import SongTable from '../../components/SongTable';
import { useToast } from '../../components/ToastHost';
import SearchHistoryPanel from './SearchHistoryPanel';
import { useSearchHistory } from './useSearchHistory';
import { createSearchPage } from './searchPagination';
import SearchControls from './SearchControls';
import MotionPanel from '../../components/MotionPanel';

interface DesktopSearchProps {
  commandQuery?: string;
  commandNonce?: number;
  onClearQuery?: () => void;
}

export default function DesktopSearch({ commandQuery = '', commandNonce = 0, onClearQuery }: DesktopSearchProps) {
  useSyncExternalStore(subscribeMusicSources, getSourceGeneration, getSourceGeneration);
  const [query, setQuery] = useState(commandQuery);
  const commandKey = `${commandNonce}:${commandQuery}`;
  const [lastCommand, setLastCommand] = useState(commandKey);
  if (lastCommand !== commandKey) {
    setLastCommand(commandKey);
    if (commandQuery.trim()) setQuery(commandQuery);
  }
  const [results, setResults] = useState<Song[]>([]);
  const [isSearching, setIsSearching] = useState(false);
  const [searchMode, setSearchMode] = useState<'aggregate' | 'single'>('aggregate');
  const [selectedSource, setSelectedSource] = useState('netease');
  const nextPage = useRef(2);
  const [hasMore, setHasMore] = useState(true);
  const [searchError, setSearchError] = useState('');
  const criteria = JSON.stringify([query, searchMode, selectedSource, commandNonce]);
  const [previousCriteria, setPreviousCriteria] = useState(criteria);
  const criteriaRef = useRef(criteria);
  if (previousCriteria !== criteria) {
    setPreviousCriteria(criteria);
    setResults([]); setIsSearching(false);
    setHasMore(true);
    setSearchError('');
  }
  const { history, setHistory, addToHistory } = useSearchHistory();
  const debounceRef = useRef<number | null>(null);
  const searchAbortRef = useRef<AbortController | null>(null);
  const resultsRef = useRef<Song[]>([]);
  const lastSearchedTermRef = useRef('');
  const { playQueue } = usePlayerActions();
  const { currentSong, isPlaying } = usePlayerNowPlaying();
  const { handleFavorite, isFavorite } = useFavoriteAction();
  const { showToast } = useToast();

  useLayoutEffect(() => {
    if (criteriaRef.current === criteria) return;
    criteriaRef.current = criteria;
    searchAbortRef.current?.abort();
    searchAbortRef.current = null;
    resultsRef.current = [];
  }, [criteria]);

  const performSearch = useCallback(async (page = 1) => {
    const clean = query.trim();
    if (!clean) {
      showToast('请输入关键词后再搜索', 'warning');
      return;
    }
    searchAbortRef.current?.abort();
    const controller = new AbortController();
    searchAbortRef.current = controller;
    if (page === 1 && resultsRef.current.length) {
      resultsRef.current = [];
      setResults([]);
    }
    const merge = createSearchPage(resultsRef.current);
    let lastBatch: Song[] | undefined;
    const applyResults = (data: Song[]) => {
      if (data === lastBatch) return;
      lastBatch = data;
      const merged = merge(data);
      resultsRef.current = merged.songs;
      setResults(merged.songs);
      setHasMore(merged.hasMore);
    };
    setIsSearching(true);
    setSearchError('');
    if (lastSearchedTermRef.current !== clean) {
      addToHistory(clean);
      lastSearchedTermRef.current = clean;
    }
    try {
      const data = searchMode === 'aggregate'
        ? await searchAggregate(clean, page, { signal: controller.signal,
          onPartial: (partial, failed) => {
            if (controller.signal.aborted || searchAbortRef.current !== controller) return;
            if (partial.length) applyResults(partial);
            if (failed.length) setSearchError(`部分音源暂不可用：${failed.map((source) => getMusicSourceLabel(source)).join('、')}`);
          },
        })
        : await searchSongs(clean, selectedSource, page, controller.signal);
      if (controller.signal.aborted) return;
      applyResults(data);
      nextPage.current = page + 1;
    } catch (cause) {
      if (controller.signal.aborted) return;
      setSearchError(
        cause instanceof CircuitOpenError
          ? `${getMusicSourceLabel(cause.platform, 'full')} 最近连续失败，已暂时停用；几秒后会自动重试一次。`
          : searchMode === 'single' && searchUsesGDStudioQuota(selectedSource)
            ? `${getMusicSourceLabel(selectedSource, 'full')} 当前不可用，或可能触发了公开接口频控（${GD_STUDIO_RATE_LIMIT_HINT}）。`
            : '搜索失败，请稍后重试。',
      );
      setHasMore(false);
    } finally {
      if (searchAbortRef.current === controller) {
        searchAbortRef.current = null;
        setIsSearching(false);
      }
    }
  }, [addToHistory, query, searchMode, selectedSource, showToast]);

  useEffect(() => {
    if (!query.trim()) return;
    if (debounceRef.current) window.clearTimeout(debounceRef.current);
    debounceRef.current = window.setTimeout(() => {
      debounceRef.current = null;
      if (criteriaRef.current !== criteria) return;
      performSearch();
    }, 300);
    return () => {
      searchAbortRef.current?.abort();
      if (debounceRef.current) {
        window.clearTimeout(debounceRef.current);
        debounceRef.current = null;
      }
    };
  }, [performSearch, query, criteria]);

  const requestNextPage = useCallback(() => {
    if (!hasMore || !results.length || searchAbortRef.current) return;
    void performSearch(nextPage.current);
  }, [hasMore, performSearch, results.length]);

  const handlePlay = (song: Song) => {
    void playQueue(results, song);
  };

  const handleQueryChange = useCallback((value: string) => {
    setQuery(value);
    if (!value.trim()) onClearQuery?.();
  }, [onClearQuery]);

  const hasResultsStage = Boolean(query.trim() || results.length > 0);

  return (
    <div className={`search-page${hasResultsStage ? ' is-viewport-fill' : ''}`}>
      <SearchControls query={query} mode={searchMode} source={selectedSource}
        onQuery={handleQueryChange} onMode={setSearchMode} onSource={setSelectedSource}
        onSearch={() => {
          if (debounceRef.current) window.clearTimeout(debounceRef.current);
          debounceRef.current = null;
          void performSearch();
        }} />
      {!query.trim() && (
        <SearchHistoryPanel history={history} onSelect={setQuery} onClear={() => {
          const previousHistory = history;
          setHistory([]);
          showToast('已清空搜索历史', 'success', {
            label: '撤销', onClick: () => setHistory(previousHistory),
          });
        }} />
      )}
      <MotionPanel className="search-results-panel" transitionKey={`${searchMode}:${selectedSource}`}>
        {searchError && <p className="search-hint is-error">{searchError}</p>}

        {hasResultsStage ? (
          <>
            <div className="section-header">
              <h2 className="section-title">搜索结果</h2>
              {isSearching && <span className="source-badge">搜索中</span>}
            </div>
            <SongTable
              songs={results}
              currentSong={currentSong}
              isPlaying={isPlaying}
              isLoading={isSearching && results.length === 0}
              skeletonRows={8}
              emptyText={searchError ? '搜索服务暂不可用，请稍后重试' : '未找到相关歌曲'}
              onPlay={handlePlay}
              onFavorite={handleFavorite}
              isFavorite={isFavorite}
              onEndReached={hasMore && !isSearching ? requestNextPage : undefined}
              scrollMode="fill"
            />
          </>
        ) : (
          <div className="empty-state search-empty-state">
            <div>
              <MusicIcon size={40} />
              <p>输入歌名、歌手或歌词片段，聚合结果会以整宽表格展示。</p>
            </div>
          </div>
        )}

        {!isSearching && results.length > 0 && hasMore && (
          <button type="button" className="soft-button search-load-more" onClick={requestNextPage}>
            加载更多结果
          </button>
        )}
      </MotionPanel>
    </div>
  );
}
