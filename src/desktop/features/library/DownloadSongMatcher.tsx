import { useEffect, useRef, useState } from 'react';
import { Search } from 'lucide-react';
import type { OfflineDownloadMeta } from '../../../core/ipc/types';
import { searchSongs } from '../../../core/services/api';
import { enrichMatch, saveDownloadMatch } from '../../../core/services/downloadMatch';
import { buildFallbackQuery, hasPlayableId } from '../../../core/services/resolverMatch';
import { searchablePlatforms } from '../../../core/services/sources/registry';
import { getSongKey, type Song } from '../../../core/types';
import { getMusicSourceLabel } from '../../../core/utils/musicSource';
import DesktopModal from '../../components/DesktopModal';
import { useToast } from '../../components/ToastHost';
import { formatTime } from '../../utils/formatting';
import { scoreDownloadMatch } from './downloadMatchScore';
import { describeIpcFailure } from './ipcErrorFeedback';

interface Props {
  items: OfflineDownloadMeta[];
  onClose: () => void;
}

const details = (song: Song) => [song.artist, song.album, song.durationSeconds && formatTime(song.durationSeconds)]
  .filter(Boolean).join(' · ');
const noCandidates: Song[] = [];

export default function DownloadSongMatcher({ items, onClose }: Props) {
  const [position, setPosition] = useState(0);
  const [source, setSource] = useState('netease');
  const item = items[position]!;
  return <MatchItem key={item.entryId} item={item} position={position + 1} total={items.length}
    source={source} onSource={setSource} onClose={onClose}
    onNext={() => position + 1 < items.length ? setPosition(position + 1) : onClose()} />;
}

interface ItemProps {
  item: OfflineDownloadMeta;
  position: number;
  total: number;
  source: string;
  onSource: (source: string) => void;
  onClose: () => void;
  onNext: () => void;
}

function MatchItem({ item, position, total, source, onSource, onClose, onNext }: ItemProps) {
  const { showToast } = useToast();
  const [query, setQuery] = useState(() => buildFallbackQuery(item.song));
  const [search, setSearch] = useState({ keyword: query });
  const [response, setResponse] = useState<{ key: string; songs?: Song[]; error?: string } | null>(null);
  const [actionError, setActionError] = useState('');
  const [saving, setSaving] = useState('');
  const active = useRef<AbortController | null>(null);
  const requestKey = JSON.stringify([source, search.keyword]);
  const candidates = response?.key === requestKey ? response.songs || noCandidates : noCandidates;
  const error = (response?.key === requestKey && response.error) || actionError;
  const loading = Boolean(search.keyword && response?.key !== requestKey);
  const rated = candidates.map((song) => ({ song, match: scoreDownloadMatch(item.song, song) }))
    .sort((left, right) => (right.match?.score || 0) - (left.match?.score || 0));

  useEffect(() => () => active.current?.abort(), []);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    if (!search.keyword) return;
    void searchSongs(search.keyword, source, 1, signal).then((songs) => {
      if (signal.aborted) return;
      const valid = songs.filter((song) => song.source === source && hasPlayableId(song.id) && song.name);
      setResponse({ key: requestKey, songs: [...new Map(valid.map((song) => [getSongKey(song), song])).values()] });
    }).catch(() => {
      if (!signal.aborted) setResponse({ key: requestKey, error: '搜索暂不可用，请重试或切换音源' });
    });
    return () => controller.abort();
  }, [requestKey, search, source]);

  const choose = async (candidate: Song) => {
    if (active.current) return;
    const controller = new AbortController();
    active.current = controller;
    setSaving(getSongKey(candidate));
    setActionError('');
    try {
      const song = await enrichMatch(candidate, item.quality, controller.signal);
      if (controller.signal.aborted) return;
      await saveDownloadMatch(item, song);
      if (!controller.signal.aborted) {
        showToast(`已回填《${song.name}》`, 'success');
        onNext();
      }
    } catch (reason) {
      if (!controller.signal.aborted) {
        setActionError(describeIpcFailure(reason, '保存失败').message || '操作已取消，请重试');
      }
    } finally {
      active.current = null;
      setSaving('');
    }
  };

  return <DesktopModal title="回填歌曲信息" className="download-match-dialog"
    description={`第 ${position} / ${total} 首 · 只搜索当前歌曲，确认后可逐首撤销。`}
    onClose={() => { if (!saving) onClose(); }}
    actions={<button type="button" className="soft-button" onClick={onNext} disabled={!!saving}>跳过</button>}>
    <div className="download-match-copy download-match-original">
      <strong>{item.filename}</strong><span>{details(item.song)}</span>
    </div>
    <form className="download-match-search" onSubmit={(event) => {
      event.preventDefault();
      if (loading || saving || !query.trim()) return;
      setResponse(null);
      setActionError('');
      setSearch({ keyword: query.trim() });
    }}>
      <input aria-label="歌曲搜索关键词" value={query} disabled={!!saving} placeholder="歌名、歌手"
        onChange={(event) => { setQuery(event.target.value); setSearch({ keyword: '' }); setActionError(''); }} />
      <select aria-label="匹配搜索音源" value={source} disabled={!!saving}
        onChange={(event) => { onSource(event.target.value); setSearch({ keyword: query.trim() }); setActionError(''); }}>
        {searchablePlatforms().map((platform) =>
          <option key={platform} value={platform}>{getMusicSourceLabel(platform, 'full')}</option>)}
      </select>
      <button type="submit" className="primary-button" disabled={loading || !!saving || !query.trim()}>
        <Search size={15} aria-hidden="true" />{loading ? '搜索中…' : '搜索'}</button>
    </form>
    <div className="download-match-candidates" aria-live="polite">
      {error && <p className="download-match-error" role="alert">{error}</p>}
      {!loading && !error && !rated.length && <p className="download-match-empty">
        {search.keyword ? '没有找到候选，请修改关键词或切换音源。' : '输入歌名和歌手，按回车搜索。'}</p>}
      {rated.map(({ song, match }) => <article className="download-match-candidate" key={getSongKey(song)}>
        {song.pic ? <img src={song.pic} alt="" loading="lazy" /> : <span className="download-match-cover" aria-hidden="true" />}
        <div className="download-match-copy"><strong>{song.name}</strong>
          <span>{details(song) || '歌曲信息不完整'}</span>
          <small>{getMusicSourceLabel(song.source, 'full')}{match?.confident && <b> · 专辑与时长吻合</b>}
            {!match && ' · 需人工核对歌手、版本与时长'}</small>
        </div>
        <button type="button" className="soft-button" disabled={!!saving}
          aria-label={`匹配 ${song.name} ${song.artist}`} onClick={() => void choose(song)}>
          {saving === getSongKey(song) ? '保存中…' : '匹配'}</button>
      </article>)}
    </div>
  </DesktopModal>;
}
