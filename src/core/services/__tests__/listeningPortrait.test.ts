import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { invokeCommand } from '../../ipc/commands';
import { isTauri } from '../../ipc/env';
import { generateListeningPortrait, getListeningPortrait, LISTENING_EVIDENCE_CHANGED, notifyListeningEvidenceChanged } from '../listeningPortrait';

vi.mock('../../ipc/commands', () => ({ invokeCommand: vi.fn() }));
vi.mock('../../ipc/env', () => ({ isTauri: vi.fn() }));
beforeEach(() => { vi.resetAllMocks(); });
afterEach(() => { vi.unstubAllGlobals(); });

describe('听歌画像服务边界', () => {
  it('浏览器显示未配置且不调用原生或云端生成', async () => {
    vi.mocked(isTauri).mockReturnValue(false);
    await expect(getListeningPortrait()).resolves.toEqual({ status: 'unconfigured', sampleTracks: 0, includesRecentPlays: false, portrait: null });
    await expect(generateListeningPortrait()).rejects.toThrow('请在桌面应用中配置 AI 后生成画像');
    expect(invokeCommand).not.toHaveBeenCalled();
  });

  it('桌面状态读取走正确命令，生成失败保留原始错误', async () => {
    vi.mocked(isTauri).mockReturnValue(true);
    const state = { status: 'insufficient', sampleTracks: 3, includesRecentPlays: false, portrait: null };
    vi.mocked(invokeCommand).mockResolvedValueOnce(state);
    await expect(getListeningPortrait()).resolves.toEqual(state);
    expect(invokeCommand).toHaveBeenLastCalledWith('get_listening_portrait');
    const error = new Error('模型服务请求超时');
    vi.mocked(invokeCommand).mockRejectedValueOnce(error);
    await expect(generateListeningPortrait()).rejects.toBe(error);
    expect(invokeCommand).toHaveBeenLastCalledWith('generate_listening_portrait');
  });

  it('只发送无歌曲内容的变更信号，也兼容没有 window 的环境', () => {
    const listener = vi.fn();
    window.addEventListener(LISTENING_EVIDENCE_CHANGED, listener);
    notifyListeningEvidenceChanged();
    window.removeEventListener(LISTENING_EVIDENCE_CHANGED, listener);
    expect(listener).toHaveBeenCalledOnce();
    expect(listener.mock.calls[0][0]).toBeInstanceOf(Event);
    expect(listener.mock.calls[0][0].detail).toBeUndefined();
    vi.stubGlobal('window', undefined);
    expect(notifyListeningEvidenceChanged).not.toThrow();
  });
});
