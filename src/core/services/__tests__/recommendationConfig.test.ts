import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../ipc/commands', () => ({ invokeCommand: vi.fn() }));
vi.mock('../../ipc/env', () => ({ isTauri: () => true }));
import { invokeCommand } from '../../ipc/commands';
import { getLlmConfig, listLlmModels, saveLlmConfig, syncRecommendationLibrary, attachRecommendationMeta, refreshRecommendations, RECOMMENDATION_CHANGED_EVENT } from '../recommendation';
import type { LlmConfigView } from '../../ipc/types';
import { recommendationJob } from '../../__tests__/recommendationFixtures';

const key = 'tunefree_local_recommendation_enabled';
beforeEach(() => { vi.resetAllMocks(); localStorage.clear(); });
afterEach(() => { localStorage.clear(); vi.restoreAllMocks(); });

describe('推荐配置和稳定数据边界', () => {
  it('主动刷新使用明确的原生命令，返回后端任务且不改写配置', async () => {
    const job = recommendationJob({ jobId: 'new-job', status: 'waiting', nextRefreshAt: 1000 });
    vi.mocked(invokeCommand).mockResolvedValueOnce(job);
    await expect(refreshRecommendations()).resolves.toEqual(job);
    expect(invokeCommand).toHaveBeenCalledWith('refresh_recommendations');
    expect(localStorage.getItem(key)).toBeNull();
  });

  it('模型目录通过 IPC 传递当前配置草稿', async () => {
    const draft = { enabled: true, baseUrl: 'https://model.test/v1', model: '', apiKey: 'draft-key' };
    vi.mocked(invokeCommand).mockResolvedValueOnce(['model-a', 'model-b']);
    await expect(listLlmModels(draft)).resolves.toEqual(['model-a', 'model-b']);
    expect(invokeCommand).toHaveBeenCalledWith('list_llm_models', { config: draft });
    await listLlmModels(draft, true);
    expect(invokeCommand).toHaveBeenLastCalledWith('list_llm_models', { config: draft, retryAccess: true });
  });

  it('晚到的旧配置不能覆盖刚保存的启用状态', async () => {
    let finish: (config: LlmConfigView) => void = () => {};
    vi.mocked(invokeCommand).mockImplementationOnce(() => new Promise<LlmConfigView>((resolve) => { finish = resolve; }));
    const pending = getLlmConfig();
    vi.mocked(invokeCommand).mockResolvedValueOnce(undefined);
    await saveLlmConfig({ localRecommendationEnabled: true, enabled: false, baseUrl: '', model: '' });
    finish({ localRecommendationEnabled: false } as LlmConfigView);
    await pending;
    expect(localStorage.getItem(key)).toBe('true');
  });

  it('配置保存失败不改变本地开关，也不发成功事件', async () => {
    localStorage.setItem(key, 'false');
    const dispatch = vi.spyOn(window, 'dispatchEvent');
    vi.mocked(invokeCommand).mockRejectedValue(new Error('保存失败'));
    await expect(saveLlmConfig({ localRecommendationEnabled: true, enabled: false, baseUrl: '', model: '' })).rejects.toThrow('保存失败');
    expect(localStorage.getItem(key)).toBe('false');
    expect(dispatch).not.toHaveBeenCalled();
  });

  it('每次保存只发布一个新版本的开关，不公开配置或密钥', async () => {
    const changed = vi.fn();
    window.addEventListener(RECOMMENDATION_CHANGED_EVENT, changed);
    for (const localRecommendationEnabled of [true, false]) {
      await saveLlmConfig({ localRecommendationEnabled, enabled: false, baseUrl: '', model: '', apiKey: 'test-only' });
    }
    window.removeEventListener(RECOMMENDATION_CHANGED_EVENT, changed);
    expect(changed).toHaveBeenCalledTimes(2);
    const [first, second] = changed.mock.calls.map(([event]) => event.detail);
    expect(first).toEqual({ version: expect.any(Number), localRecommendationEnabled: true });
    expect(second).toEqual({ version: first.version + 1, localRecommendationEnabled: false });
    expect(invokeCommand).toHaveBeenCalledTimes(2);
  });

  it('同步以后台开关为准，传输时剔除临时地址和歌词', async () => {
    localStorage.setItem(key, 'false');
    vi.mocked(invokeCommand).mockResolvedValue(true);
    await expect(syncRecommendationLibrary({ session: 'webview', version: 0, snapshot: { favorites: [{ id: '1', source: 'qq', name: '歌',
      artist: '歌手', album: '', urlId: 'stable', url: 'temporary', lrc: 'large lyrics' }], playlists: [] } })).resolves.toBe(true);
    expect(invokeCommand).toHaveBeenCalledWith('sync_recommendation_library', { session: 'webview', version: 0, snapshot: {
      favorites: [{ id: '1', source: 'qq', name: '歌', artist: '歌手', album: '', urlId: 'stable' }],
      playlists: [],
    } });
    const revision = { session: 'webview', version: 1, baseVersion: 0 };
    const stable = { id: '1', source: 'qq', name: '歌', artist: '歌手', album: '', urlId: 'stable' };
    const delta = { addedMemberships: [], removedMemberships: [], upsertSongs: [{ ...stable, url: 'temporary', lrc: 'large lyrics' }] };
    await syncRecommendationLibrary({ ...revision, snapshot: { favorites: [], playlists: [], delta } });
    expect(invokeCommand).toHaveBeenLastCalledWith('sync_recommendation_library', { ...revision, snapshot: {
      favorites: [], playlists: [], delta: { ...delta, upsertSongs: [stable] },
    } });
  });

  it('旧推荐结果的失效会话封面不会重新进入界面', () => {
    const [song] = attachRecommendationMeta([{ song: { id: '1', source: 'qq', name: '歌', artist: '歌手',
      album: '', pic: 'http://127.0.0.1:40000/temporary?token=old' }, score: 1,
    reasons: [], recommendationSource: 'local', requestId: 'request' }]);
    expect(song.pic).toBe('');
  });
});
