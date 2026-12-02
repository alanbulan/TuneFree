import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getSourcePlaybackIssue, SourceMediaError, verifySourceMedia } from '../playbackVerification';

const url = 'https://media.test/song.mp3';
const createdAudio: TestAudio[] = [];
const currentAudio = () => createdAudio[createdAudio.length - 1];

class TestAudio {
  src = '';
  preload = '';
  duration = 0;
  onloadedmetadata: (() => void) | null = null;
  onerror: (() => void) | null = null;
  load = vi.fn();
  removeAttribute = vi.fn(() => { this.src = ''; });

  constructor() { createdAudio.push(this); }

  ready(duration: number) {
    this.duration = duration;
    this.onloadedmetadata?.();
  }
}

beforeEach(() => { createdAudio.length = 0; vi.stubGlobal('Audio', TestAudio); });
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

it.each([
  ['https://media.test/preview/song.mp3', '试听'],
  ['https://media.test/song.mp3?isTrial=1', '试听'],
  ['https://media.test/song.mp3?is_trial=1', '试听'],
  ['https://media.test/song.mp3?trial_duration=60', '试听'],
  ['https://isure6.stream.qqmusic.qq.com/RS0200123456.mp3', '试听'],
  ['https://media.test/song.mgg1?token=x', '无法解码'],
  ['http://127.0.0.1:3002/api/secret', '不被允许'],
])('拒绝明确标记的试听和不支持的格式 %s', async (candidate, message) => {
  await expect(verifySourceMedia(candidate)).rejects.toThrow(message);
});

it.each([
  [{ url, is_trial: 1 }],
  [{ url, is_preview: true }],
  [{ url, free_trial: '1' }],
  [{ url, free_trial_info: { start: 0, end: 60 } }],
  [{ url, trial_duration: 60 }],
  [{ url, preview_url: url }],
])('公共试听校验统一识别导入脚本返回的下划线试听字段 %o', (payload) => {
  expect(getSourcePlaybackIssue(url, payload)).toContain('试听');
});

it('只读元数据后释放检查元素，并接受有可信时长的短曲', async () => {
  const result = verifySourceMedia(url, 62);
  const audio = currentAudio();
  expect(audio.src).toBe(url);
  expect(audio.preload).toBe('metadata');
  audio.ready(61.5);
  await expect(result).resolves.toBe(61.5);
  expect(audio.src).toBe('');
  expect(audio.onloadedmetadata).toBeNull();
  expect(audio.load).toHaveBeenCalledTimes(2);
});

it.each([
  [60, 222, '短片段'],
  [60, undefined, '无法确认是整曲'],
  [240, 222, '时长'],
  [Infinity, 222, '未提供有效音频时长'],
])('拒绝不合格的时长 %s（参考时长 %s）', async (actual, expected, message) => {
  const result = verifySourceMedia(url, expected);
  currentAudio().ready(actual);
  await expect(result).rejects.toThrow(message);
});

it('媒体错误和超时可继续换源，取消则原样抛出', async () => {
  vi.useFakeTimers();
  const failed = verifySourceMedia(url);
  currentAudio().onerror?.();
  await expect(failed).rejects.toBeInstanceOf(SourceMediaError);
  const timedOut = expect(verifySourceMedia(url)).rejects.toThrow('时长读取超时');
  await vi.advanceTimersByTimeAsync(6500);
  await timedOut;
  const controller = new AbortController();
  const cancelled = expect(verifySourceMedia(url, 222, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
  controller.abort();
  await cancelled;
  expect(currentAudio().src).toBe('');
  expect(vi.getTimerCount()).toBe(0);
});
