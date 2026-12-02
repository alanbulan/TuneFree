import { useEffect, useId, useRef } from 'react';
import { X } from 'lucide-react';
import { SearchIcon } from '../../../core/components/Icons';
import { searchablePlatforms } from '../../../core/services/sources/registry';
import { getMusicSourceLabel } from '../../../core/utils/musicSource';
import MotionChoice from '../../components/MotionChoice';
import MotionPanel from '../../components/MotionPanel';

interface SearchControlsProps {
  query: string;
  mode: 'aggregate' | 'single';
  source: string;
  onQuery: (value: string) => void;
  onMode: (value: 'aggregate' | 'single') => void;
  onSource: (value: string) => void;
  onSearch: () => void;
}

export default function SearchControls({ query, mode, source, onQuery, onMode, onSource, onSearch }: SearchControlsProps) {
  const indicatorId = useId();
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (inputRef.current && !inputRef.current.value.trim()) inputRef.current.focus();
  }, []);

  return (
    <>
      <div className="search-hero-row">
        <div><h1 className="page-title">搜索</h1><p className="page-description">找到想听的那首歌。</p></div>
        <div className="segment-row search-mode-row" role="group" aria-label="搜索范围">
          <MotionChoice className="segment-button" selected={mode === 'aggregate'} indicatorId={`${indicatorId}-mode`}
            onClick={() => onMode('aggregate')}>全部音源</MotionChoice>
          <MotionChoice className="segment-button" selected={mode === 'single'} indicatorId={`${indicatorId}-mode`}
            onClick={() => onMode('single')}>指定音源</MotionChoice>
        </div>
      </div>
      <div className="command-search search-page-input">
        <SearchIcon size={17} />
        <input ref={inputRef} className="search-input-xl" aria-label="搜索关键词" value={query}
          onChange={(event) => onQuery(event.target.value)} onKeyDown={(event) => {
            if (event.key === 'Enter' && !event.nativeEvent.isComposing) {
              event.preventDefault(); onSearch();
            }
          }} placeholder={mode === 'aggregate' ? '输入歌名、歌手或歌词片段…' : `搜索 ${getMusicSourceLabel(source, 'full')}…`} />
        {query && (
          <button
            type="button"
            className="search-clear-button"
            aria-label="清空搜索词"
            onClick={() => {
              onQuery('');
              inputRef.current?.focus();
            }}
          >
            <X size={13} strokeWidth={2.2} aria-hidden="true" />
          </button>
        )}
      </div>
      {mode === 'single' && (
        <MotionPanel className="segment-row search-source-row" transitionKey={mode}>
          <div className="source-option-row" role="radiogroup" aria-label="选择搜索音源">
            {searchablePlatforms().map((option) => (
              <MotionChoice key={option} role="radio" aria-checked={source === option} aria-pressed={undefined}
                className="source-option" selected={source === option} indicatorId={`${indicatorId}-source`}
                onClick={() => onSource(option)}>{getMusicSourceLabel(option, 'full')}</MotionChoice>
            ))}
          </div>
        </MotionPanel>
      )}
    </>
  );
}
