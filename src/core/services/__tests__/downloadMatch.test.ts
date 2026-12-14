import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invokeCommand } from '../../ipc/commands';
import type { OfflineDownloadMeta } from '../../ipc/types';
import type { Song } from '../../types';
import { LISTENING_EVIDENCE_CHANGED } from '../listeningPortrait';
import { notifyOfflineChanged, subscribeOfflineDownloads } from '../offlineDownloads';
import { enrichMatch, saveDownloadMatch } from '../downloadMatch';
import { resolveLyrics, resolvePic } from '../sources/registry';

vi.mock('../../ipc/commands', () => ({ invokeCommand: vi.fn() }));
vi.mock('../sources/registry', () => ({ resolveLyrics: vi.fn(), resolvePic: vi.fn() }));

const candidate: Song = {
  id: '12', source: 'qq', name: '歌曲', artist: '歌手', album: '专辑',
  durationSeconds: 120, url: 'temporary-url',
};
const item = { filename: 'song.flac', entryId: 'entry-1', song: candidate } as OfflineDownloadMeta;

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(invokeCommand).mockResolvedValue(undefined);
});
afterEach(() => vi.unstubAllGlobals());

describe('本地歌曲信息回填服务', () => {
  it('获取缺失封面与歌词并剥离临时播放字段', async () => {
    vi.mocked(resolvePic).mockResolvedValue('https://img.test/cover.jpg');
    vi.mocked(resolveLyrics).mockResolvedValue('[00:00]歌词');
    await expect(enrichMatch(candidate, '320k', new AbortController().signal)).resolves.toEqual({
      id: '12', source: 'qq', name: '歌曲', artist: '歌手', album: '专辑',
      durationSeconds: 120, pic: 'https://img.test/cover.jpg', lrc: '[00:00]歌词',
    });
  });

  it('保留已有封面，元数据补全失败时仍允许匹配', async () => {
    vi.mocked(resolveLyrics).mockRejectedValue(new Error('歌词不可用'));
    const existing = { ...candidate, pic: 'https://img.test/existing.jpg', lrc: '[00:00]旧歌词' };
    await expect(enrichMatch(existing, 'flac', new AbortController().signal)).resolves.toMatchObject({
      pic: 'https://img.test/existing.jpg', lrc: '[00:00]旧歌词',
    });
    expect(resolvePic).not.toHaveBeenCalled();
    vi.mocked(resolvePic).mockRejectedValue(new Error('封面不可用'));
    await expect(enrichMatch(candidate, 'flac', new AbortController().signal)).resolves.not.toHaveProperty('pic');
  });

  it('取消元数据查询并清理联动信号', async () => {
    let finish!: (value: string) => void;
    vi.mocked(resolvePic).mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
    const controller = new AbortController();
    const pending = enrichMatch(candidate, '320k', controller.signal);
    controller.abort(new Error('取消匹配'));
    finish('https://img.test/cover.jpg');
    await expect(pending).rejects.toThrow('取消匹配');
  });

  it('匹配或撤销后通知推荐画像与下载列表，失败时仍刷新列表', async () => {
    const changed = vi.fn();
    const listener = vi.fn();
    window.addEventListener(LISTENING_EVIDENCE_CHANGED, listener);
    const unsubscribe = subscribeOfflineDownloads(changed);
    await saveDownloadMatch(item, candidate);
    expect(invokeCommand).toHaveBeenCalledWith('match_download_song', {
      entryId: 'entry-1', filename: 'song.flac', song: candidate,
    });
    expect(listener).toHaveBeenCalledOnce();
    expect(changed).toHaveBeenCalledOnce();
    vi.mocked(invokeCommand).mockRejectedValueOnce(new Error('保存失败'));
    await expect(saveDownloadMatch(item, null)).rejects.toThrow('保存失败');
    expect(changed).toHaveBeenCalledTimes(2);
    window.removeEventListener(LISTENING_EVIDENCE_CHANGED, listener);
    unsubscribe();
    notifyOfflineChanged();
    expect(changed).toHaveBeenCalledTimes(2);
  });
});
