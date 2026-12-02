import { TrashIcon } from '../../../core/components/Icons';

interface SearchHistoryPanelProps {
  history: string[];
  onSelect: (term: string) => void;
  onClear: () => void;
}

export default function SearchHistoryPanel({ history, onSelect, onClear }: SearchHistoryPanelProps) {
  return (
    <div className="search-history-inline" aria-label="搜索历史">
      <div className="search-history-head">
        <span>最近搜索</span>
        <button type="button" className="icon-button" aria-label="清空历史" disabled={history.length === 0} onClick={onClear}>
          <TrashIcon size={15} />
        </button>
      </div>
      <div className="segment-row history-chip-row">
        {history.length === 0 ? (
          <p className="muted-text search-history-empty">暂无历史记录</p>
        ) : history.map((term) => (
          <button type="button" className="source-chip" key={term} onClick={() => onSelect(term)}>
            {term}
          </button>
        ))}
      </div>
    </div>
  );
}
