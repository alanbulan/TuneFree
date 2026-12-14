import { describe, expect, it } from 'vitest';
import { scoreDownloadMatch } from '../downloadMatchScore';
import type { Song } from '../../../../core/types';

const local: Song = {
  id: 'local:1', source: 'local', name: '星空（Live）', artist: '歌手甲 / 歌手乙',
  album: '现场专辑', durationSeconds: 199,
};
const candidate: Song = {
  id: '123', source: 'netease', name: '星空 (live)', artist: '歌手乙 / 嘉宾',
  album: '现场专辑', durationSeconds: 201,
};

describe('downloadMatchScore', () => {
  it('忽略标题排版差异，结合艺人、专辑和时长推荐高置信候选', () => {
    expect(scoreDownloadMatch(local, candidate)).toEqual({ score: 100, confident: true });
  });

  it('排除标题、演唱者或已知时长不同的候选', () => {
    expect(scoreDownloadMatch(local, { ...candidate, name: '星空' })).toBeNull();
    expect(scoreDownloadMatch(local, { ...candidate, artist: '另一位' })).toBeNull();
    expect(scoreDownloadMatch(local, { ...candidate, durationSeconds: 210 })).toBeNull();
  });

  it('不同版本和现场专辑排除同名的录音室版', () => {
    expect(scoreDownloadMatch({ ...local, name: '星空', album: '录音室版' },
      { ...candidate, name: '星空（Live）', album: '现场专辑' })).toBeNull();
  });

  it('不虚构缺失证据，也不把标题命中但缺少其它信号的候选标成高置信', () => {
    const partial = scoreDownloadMatch({ ...local, album: '', durationSeconds: undefined },
      { ...candidate, album: '', durationSeconds: undefined });
    expect(partial).toEqual({ score: 60, confident: false });
    expect(scoreDownloadMatch(local, { ...candidate, album: '', durationSeconds: undefined }))
      .toEqual({ score: 60, confident: false });
  });
});
