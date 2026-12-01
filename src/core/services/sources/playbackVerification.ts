import { normalizeMusicUrl, stableMusicUrl } from '../musicUrl';
import { normalizeProxyPlayableUrl } from '../playbackMediaUrl';
import { throwIfAborted } from '../proxy';
import { readSongDuration } from '../songDuration';

/** 试播、提示音或损坏媒体只影响这首歌，不能据此熔断整个解析通道。 */
export class SourceMediaError extends Error {}

const truthyFlag = (value: unknown): boolean => value === true || value === 1 || value === '1' || value === 'true';
const trialFlags = ['isTrial', 'isPreview', 'trial', 'preview', 'freeTrial'];

/** 解析脚本的返回值和 CDN 地址都可能明确标注试听。 */
export function getSourcePlaybackIssue(url: string, result?: unknown): string | undefined {
  const payload = result && typeof result === 'object' ? result as Record<string, unknown> : {};
  const media = new URL(stableMusicUrl(url) || url);
  const preview = trialFlags.some((key) => truthyFlag(payload[key]) || truthyFlag(media.searchParams.get(key)))
    || (payload.freeTrialInfo && typeof payload.freeTrialInfo === 'object')
    || readSongDuration(payload.trialDuration) || readSongDuration(media.searchParams.get('trialDuration'))
    || payload.previewUrl === payload.url && typeof payload.previewUrl === 'string'
    || /\/(?:preview|trial|tryplay)(?:[/_.-]|$)/i.test(media.pathname)
    || /(?:^|\.)qqmusic\.qq\.com$/.test(media.hostname) && /\/RS\d{2}/i.test(media.pathname);
  if (preview) return '该地址仅提供试听，已跳过';
  if (/\.(?:mgg\d*|mflac\d*|qmc\w*|ncm|kgma?|kwm)$/i.test(media.pathname)) {
    return '该地址返回播放器无法解码的格式';
  }
  return undefined;
}

const MEDIA_TIMEOUT_MS = 6_500;
const UNVERIFIED_SHORT_SECONDS = 90;
const DURATION_TOLERANCE_SECONDS = 3;

/** 播放前只读媒体元数据。旧收藏缺少时长时，短音频需要另一个有时长的同曲结果。 */
export async function verifySourceMedia(url: string, expected?: number, signal?: AbortSignal): Promise<number> {
  throwIfAborted(signal);
  const issue = getSourcePlaybackIssue(url);
  if (issue) throw new SourceMediaError(issue);
  const duration = await new Promise<number>((resolve, reject) => {
    const audio = new Audio();
    const cleanUp = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
      audio.onloadedmetadata = audio.onerror = null;
      audio.removeAttribute('src');
      audio.load();
    };
    const fail = (error: unknown) => { cleanUp(); reject(error); };
    const abort = () => fail(signal!.reason);
    const timer = setTimeout(() => fail(new SourceMediaError('音频时长读取超时')), MEDIA_TIMEOUT_MS);
    signal?.addEventListener('abort', abort, { once: true });
    audio.onloadedmetadata = () => {
      const seconds = audio.duration;
      cleanUp();
      resolve(seconds);
    };
    audio.onerror = () => fail(new SourceMediaError('播放地址无法加载或解码'));
    audio.preload = 'metadata';
    audio.src = normalizeProxyPlayableUrl(normalizeMusicUrl(url) || url);
    audio.load();
  });
  if (!Number.isFinite(duration) || duration <= 0) throw new SourceMediaError('播放地址未提供有效音频时长');
  const target = readSongDuration(expected);
  if (target && duration + DURATION_TOLERANCE_SECONDS < target) {
    throw new SourceMediaError(`音频只有 ${Math.round(duration)} 秒，原曲约 ${Math.round(target)} 秒，已跳过短片段`);
  }
  if (target && duration - target > 5) {
    throw new SourceMediaError(`音频时长 ${Math.round(duration)} 秒与原曲 ${Math.round(target)} 秒不符，已跳过`);
  }
  if (!target && duration <= UNVERIFIED_SHORT_SECONDS) {
    throw new SourceMediaError(`音频只有 ${Math.round(duration)} 秒，无法确认是整曲，已跳过`);
  }
  return duration;
}
