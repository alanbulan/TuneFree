import { lazy, Suspense, useCallback, useId, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { BookOpenText, ChartNoAxesCombined, Dna, Orbit, RotateCcw, ScanFace, SlidersHorizontal, X } from 'lucide-react';
import type { ListeningPortrait } from '../../../core/ipc/types';
import { useListeningPortrait } from './useListeningPortrait';
import { createListeningPortraitTheme, type PortraitThemeStyle } from './listeningPortraitTheme';

const ListeningRadar = lazy(() => import('./ListeningRadar'));
const axisNames: Record<string, string> = { melody: '旋律感', rhythm: '律动感', emotion: '情绪感', variety: '多元度', discovery: '探索感' };

function PortraitDetails({ portrait, themeStyle, onClose }: { portrait: ListeningPortrait; themeStyle: PortraitThemeStyle; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  // Callback ref opens the native modal only after it is attached to the document.
  const attach = useCallback((element: HTMLDialogElement | null) => {
    dialog.current = element;
    if (element && !element.open) element.showModal();
  }, []);
  const close = useCallback(async () => {
    const element = dialog.current;
    if (!element?.open || element.hasAttribute('data-closing')) return;
    // Keep the native modal and its backdrop mounted until both finish fading.
    // This also supports WebKit, which cannot defer top-layer removal with overlay.
    element.setAttribute('data-closing', '');
    let timeout: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([
      Promise.allSettled(element.getAnimations({ subtree: true }).map((animation) => animation.finished)),
      new Promise<void>((resolve) => { timeout = setTimeout(resolve, 500); }),
    ]);
    clearTimeout(timeout);
    if (dialog.current === element && element.isConnected) element.close();
  }, []);
  return createPortal(<dialog ref={attach} className="listening-portrait-dialog portrait-theme" style={themeStyle} aria-labelledby={titleId}
    onClose={onClose} onCancel={(event) => { event.preventDefault(); void close(); }}>
    <header className="portrait-dialog-heading">
      <div><p className="portrait-eyebrow"><ChartNoAxesCombined size={14} aria-hidden="true" /> 音乐偏好解读</p>
        <h2 id={titleId}>{portrait.personality}</h2><p>{portrait.tagline}</p></div>
      <button className="soft-button" type="button" aria-label="关闭听歌画像" onClick={() => { void close(); }}><X size={18} /></button>
    </header>
    <p className="portrait-summary">{portrait.summary}</p>
    <dl className="portrait-basis">
      <div><dt>曲库歌曲</dt><dd>{portrait.basis.libraryTrackCount} 首</dd></div>
      <div><dt>歌手署名</dt><dd>{portrait.basis.artistCount} 组</dd></div>
      {portrait.basis.includesRecentPlays && <div><dt>近 30 天播放</dt><dd>{portrait.basis.recentPlayCount} 次</dd></div>}
    </dl>
    <table className="portrait-dimensions">
      <caption>五维倾向 · AI 根据音乐样本解读，分值不代表百分比或排名</caption>
      <thead><tr><th scope="col">维度</th><th scope="col">指数</th><th scope="col">音乐依据</th></tr></thead>
      <tbody>{portrait.dimensions.map((dimension) => <tr key={dimension.key} data-dimension={dimension.key}>
        <th scope="row"><span className="portrait-dimension-dot" aria-hidden="true" />{axisNames[dimension.key]}</th>
        <td><strong className="portrait-score">{dimension.score}</strong><span> / 100</span></td>
        <td>{dimension.reason}<small>{dimension.evidenceSongs.map((song) => `《${song}》`).join(' · ')}</small></td>
      </tr>)}</tbody>
    </table>
    <p className="portrait-method">依据{portrait.basis.includesRecentPlays ? '当前曲库与近 30 天成功开始播放的记录' : '当前收藏与歌单'}，
      从 {portrait.basis.trackCount} 首不同歌曲中选取最多 24 首代表样本。{portrait.basis.includesRecentPlays ? '播放进度不计作实际听歌时长。' : '未上传近期播放事件。'}
      这是趣味音乐画像，会随偏好变化，不是心理测评。</p>
    <footer className="portrait-generated">{new Date(portrait.generatedAt).toLocaleDateString('zh-CN')} 生成 · {portrait.model}</footer>
  </dialog>, document.body);
}

function PortraitDetailsButton({ portrait, themeStyle }: { portrait: ListeningPortrait; themeStyle: PortraitThemeStyle }) {
  const [open, setOpen] = useState(false);
  return <>
    <button type="button" className="portrait-action-primary" onClick={() => setOpen(true)}><BookOpenText size={13} aria-hidden="true" /> 查看解读</button>
    {open && <PortraitDetails portrait={portrait} themeStyle={themeStyle} onClose={() => setOpen(false)} />}
  </>;
}

function PortraitLoading() {
  return <div className="portrait-loading" aria-hidden="true">
    <div className="portrait-loading-chart">
      <div className="portrait-placeholder portrait-loading-radar" />
      <svg viewBox="0 0 170 152" fill="none">
        <path d="M85 27 132 61 114 116H56L38 61Z M85 40 120 65 107 106H63L50 65Z M85 53 108 70 99 97H71L62 70Z" />
      </svg>
      <i className="portrait-placeholder portrait-loading-axis" />
    </div>
    <div className="portrait-loading-copy">
      <i className="portrait-placeholder portrait-loading-eyebrow" />
      <i className="portrait-placeholder portrait-loading-title" />
      <i className="portrait-placeholder portrait-loading-line" />
      <i className="portrait-placeholder portrait-loading-line short" />
      <div className="portrait-loading-tags"><i className="portrait-placeholder" /><i className="portrait-placeholder" /><i className="portrait-placeholder" /></div>
      <div className="portrait-loading-actions"><i className="portrait-placeholder" /><i className="portrait-placeholder" /></div>
    </div>
  </div>;
}

export default function ListeningPortraitCard({ onOpenSettings }: { onOpenSettings: () => void }) {
  const { state, loading, generating, error, refresh, generate } = useListeningPortrait();
  const portrait = state?.portrait;
  const themeStyle = useMemo(() => createListeningPortraitTheme(portrait), [portrait]);
  const busy = loading || generating;
  const setup = state?.status === 'unconfigured' || state?.status === 'disabled';
  const insufficient = state?.status === 'insufficient';
  const heading = generating ? '正在读懂你的音乐' : loading ? '正在整理音乐偏好' : !state && error ? '画像暂时没有准备好' : setup ? '解锁你的听歌人格'
    : insufficient ? '让音乐慢慢勾勒你' : '你的音乐，自成一型';
  const hint = setup ? '配置 AI，让偏好拥有名字' : insufficient ? `已积累 ${state.sampleTracks} 首，${state.includesRecentPlays ? '再听或收藏一些好歌' : '再收藏或加入歌单'}`
    : generating ? '从熟悉的旋律中，发现独特的你' : '从你的曲库中，发现独特的你';
  const label = portrait ? portrait.dimensions.map((item) => `${axisNames[item.key]} ${item.score}`).join('，') : '五维听歌画像，等待生成';

  return <article className={`listening-portrait portrait-theme${busy ? ' is-loading' : ''}`} style={themeStyle} aria-label="我的听歌人格" aria-busy={busy}>
    <div className="portrait-content" inert={busy} aria-hidden={busy}>
    <figure className="portrait-chart" aria-label={label}>
      {portrait ? <Suspense fallback={<div className="portrait-chart-placeholder" />}><ListeningRadar dimensions={portrait.dimensions} /></Suspense>
        : <svg className="portrait-empty-grid" viewBox="0 0 170 152" fill="none" aria-hidden="true"><path d="M85 27 132 61 114 116H56L38 61Z M85 40 120 65 107 106H63L50 65Z M85 53 108 70 99 97H71L62 70Z" /></svg>}
      {!portrait && <ScanFace className="portrait-empty-mark" size={24} strokeWidth={1.35} aria-hidden="true" />}
    </figure>
    <div className="portrait-copy">
      <p className="portrait-eyebrow"><Dna size={14} strokeWidth={1.7} aria-hidden="true" /> AI 听歌人格</p>
      <h2>{portrait?.personality || heading}</h2>
      <p className="portrait-tagline">{portrait?.tagline || hint}</p>
      {portrait ? <ul className="portrait-tags" aria-label="音乐偏好标签">{portrait.tags.map((tag) => <li key={tag}>{tag}</li>)}</ul>
        : <div className="portrait-skeleton" aria-hidden="true"><i /><i /><i /></div>}
      {error && <p className="portrait-error" role="status">{error}</p>}
      <div className="portrait-actions">
        {portrait && <PortraitDetailsButton portrait={portrait} themeStyle={themeStyle} />}
        {setup ? <button type="button" className="portrait-action-primary" onClick={onOpenSettings}><SlidersHorizontal size={13} aria-hidden="true" /> 配置 AI</button>
          : !busy && !insufficient && <button type="button" className={portrait ? 'portrait-action-secondary' : 'portrait-action-primary'} onClick={() => { void (state ? generate() : refresh()); }}>
            {portrait || error ? <RotateCcw size={12} aria-hidden="true" /> : <Orbit size={13} aria-hidden="true" />}
            {portrait ? '重新解读' : error ? '重试' : '生成我的画像'}</button>}
        {insufficient && <span className="portrait-accumulating">积累 5 首后开启</span>}
      </div>
    </div>
    </div>
    <PortraitLoading />
    {busy && <span className="portrait-loading-status" role="status">{generating ? 'AI 正在分析你的音乐偏好' : '正在读取听歌画像'}</span>}
  </article>;
}
