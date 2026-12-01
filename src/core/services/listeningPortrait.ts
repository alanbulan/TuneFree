import { invokeCommand } from '../ipc/commands';
import { isTauri } from '../ipc/env';
import type { ListeningPortrait, ListeningPortraitState } from '../ipc/types';

export const LISTENING_EVIDENCE_CHANGED = 'tunefree:listening-evidence-changed';

export function notifyListeningEvidenceChanged() {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(LISTENING_EVIDENCE_CHANGED));
}

export async function getListeningPortrait(): Promise<ListeningPortraitState> {
  if (!isTauri()) return { status: 'unconfigured', sampleTracks: 0, includesRecentPlays: false, portrait: null };
  return invokeCommand('get_listening_portrait');
}

export async function generateListeningPortrait(): Promise<ListeningPortrait> {
  if (!isTauri()) throw new Error('请在桌面应用中配置 AI 后生成画像');
  return invokeCommand('generate_listening_portrait');
}
