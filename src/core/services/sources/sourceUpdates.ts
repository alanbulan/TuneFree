import { base64ToBytes } from '../../utils/base64';
import { relaySourceRequest } from './relay';
import { createSourceRecord, type MusicSourceRecord } from './store';
import { LxSandbox } from './workerHost';

/** 经过信任校验、等待用户确认的候选更新（此时尚未在任何 Worker 中执行）。 */
export interface SourceUpdateCandidate {
  record: MusicSourceRecord;
  code: string;
  updateUrl: string;
  sha256: string;
  version: string;
}

export interface SourceUpdateState {
  status: 'checking' | 'available' | 'updated' | 'current' | 'unsupported' | 'failed';
  message: string;
  candidate?: SourceUpdateCandidate;
}

export type ConfirmedUpdateOutcome =
  | { ok: true; record: MusicSourceRecord; sandbox: LxSandbox; message: string }
  | { ok: false; message: string };

/** 仅接受有效 HTTPS 链接（同时用于导入与更新）。 */
export const parseHttpsSourceUrl = (raw?: string): URL | null => {
  if (typeof raw !== 'string' || !raw.trim()) return null;
  try {
    const parsed = new URL(raw.trim());
    return parsed.protocol === 'https:' && Boolean(parsed.hostname) ? parsed : null;
  } catch {
    return null;
  }
};

/** 计算脚本文本的 SHA-256 十六进制摘要（Web Crypto）。 */
export const computeSha256Hex = async (code: string): Promise<string> => {
  const bytes = new TextEncoder().encode(code);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
};

/**
 * 更新地址只信任已保存的 `sourceUrl` 或已核对的 HTTPS 仓库直链，
 * 忽略脚本运行期上报的 `updateUrl`，防止被篡改或劫持更新源。
 */
export const sourceUpdateUrl = (record: MusicSourceRecord): string | undefined => {
  let candidate: string | undefined;
  if (record.author === 'Ryn' && record.name === 'HYWmusic_beta_公益测试') {
    candidate = 'https://raw.githubusercontent.com/Macrohard0001/HYWmusic_source/main/HYWmusic_公益版_v1.0.3.js';
  } else if (record.author === '万去了了' && record.name === '星海音乐源') {
    candidate = 'https://raw.githubusercontent.com/cdyUuu/lx-music-xinghai-source/main/xinghai-music-source.js';
  } else {
    candidate = record.sourceUrl;
  }
  return parseHttpsSourceUrl(candidate)?.href;
};

/** 比较脚本常见的 v1.2.3 / v501 / v0.8.4_beta5，不猜测无法识别的版本。 */
export const compareScriptVersions = (next: string, current: string): number | null => {
  const parse = (value: string) => /^v?(\d+(?:\.\d+)*)(?:[-_]([a-z][\w.-]*))?$/i.exec(value.trim());
  const a = parse(next);
  const b = parse(current);
  if (!a || !b) return null;
  const left = a[1].split('.').map(Number);
  const right = b[1].split('.').map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const delta = (left[i] ?? 0) - (right[i] ?? 0);
    if (delta) return Math.sign(delta);
  }
  if (!a[2] && b[2]) return 1;
  if (a[2] && !b[2]) return -1;
  return (a[2] ?? '').localeCompare(b[2] ?? '', 'en', { numeric: true });
};

/**
 * 在任何 Worker 执行前运行全部信任校验：HTTPS 链接、作者/元数据一致性、版本顺序。
 * 返回值 <= 0 表示不是更新版本；> 0 表示通过校验的新版本。
 */
export const verifyUpdateTrust = (
  installed: MusicSourceRecord,
  candidateRecord: MusicSourceRecord,
  updateUrl: string,
): number => {
  if (!parseHttpsSourceUrl(updateUrl)) {
    throw new Error('更新地址必须使用 HTTPS');
  }
  const installedAuthor = installed.author.trim();
  const nextAuthor = candidateRecord.author.trim();
  if (installedAuthor) {
    if (nextAuthor !== installedAuthor) {
      throw new Error('更新脚本作者与当前音源不一致，已拒绝替换');
    }
  } else if (candidateRecord.name !== installed.name) {
    throw new Error('更新脚本名称与当前音源不匹配，已保留原音源');
  }
  const order = compareScriptVersions(candidateRecord.version, installed.version);
  if (order === null) throw new Error('无法确认新旧版本顺序，请通过作者链接核对');
  return order;
};

/** 下载候选更新并完成静态信任校验与 SHA-256 摘要计算；不启动 Worker、不替换原音源。 */
export const prepareSourceUpdate = async (
  record: MusicSourceRecord,
  updateUrl: string,
): Promise<SourceUpdateState> => {
  try {
    const url = parseHttpsSourceUrl(updateUrl);
    if (!url) throw new Error('更新地址必须使用 HTTPS');
    const response = await relaySourceRequest({
      url: url.href, method: 'GET', headers: {}, bodyBase64: '', timeoutMs: 15_000, requireHttps: true,
    });
    if ('error' in response) throw new Error(response.error);
    const code = new TextDecoder().decode(base64ToBytes(response.envelope.bodyBase64));
    if (response.envelope.status < 200 || response.envelope.status >= 300) {
      let detail = '';
      try {
        const body = JSON.parse(code);
        const message = body?.message || body?.msg || body?.error;
        if (typeof message === 'string') detail = `：${message}`;
      } catch { /* 非 JSON 错误页面只展示状态码。 */ }
      throw new Error(`下载更新失败（HTTP ${response.envelope.status}）${detail}`);
    }
    const created = await createSourceRecord(record.fileName, code);
    if (!created.ok) throw new Error(created.reason);
    if (created.record.id === record.id) return { status: 'current', message: '已经是当前版本' };
    const order = verifyUpdateTrust(record, created.record, url.href);
    if (order <= 0) return { status: 'current', message: '未发现更新版本' };
    const sha256 = await computeSha256Hex(code);
    return {
      status: 'available',
      message: `有可用更新：${created.record.version}`,
      candidate: {
        record: { ...created.record, sourceUrl: url.href },
        code,
        updateUrl: url.href,
        sha256,
        version: created.record.version,
      },
    };
  } catch (error) {
    return { status: 'failed', message: error instanceof Error ? error.message : '更新检查失败，已保留原音源' };
  }
};

/**
 * 用户确认后才复核全部信任条件与 SHA-256，并在独立沙箱中完成初始化验证。
 */
export const initializeConfirmedUpdate = async (
  installed: MusicSourceRecord,
  candidate: SourceUpdateCandidate,
  appVersion: string,
): Promise<ConfirmedUpdateOutcome> => {
  let sandbox: LxSandbox | undefined;
  try {
    const url = parseHttpsSourceUrl(candidate.updateUrl);
    if (!url) throw new Error('更新地址必须使用 HTTPS');
    const created = await createSourceRecord(installed.fileName, candidate.code);
    if (!created.ok) throw new Error(created.reason);
    const order = verifyUpdateTrust(installed, created.record, url.href);
    if (order <= 0) throw new Error('候选更新版本不高于当前版本');
    const actualSha256 = await computeSha256Hex(candidate.code);
    if (actualSha256 !== candidate.sha256) throw new Error('候选脚本摘要校验不一致，已取消更新');

    sandbox = new LxSandbox({ code: candidate.code, meta: created.record }, { appVersion });
    await sandbox.initialize();
    const snapshot = sandbox.getSnapshot();
    if (snapshot.status !== 'ready') throw new Error(`新版初始化失败：${snapshot.error}`);
    return {
      ok: true,
      message: `已更新至 ${created.record.version}`,
      record: {
        ...created.record,
        sourceUrl: url.href,
        declaredSources: snapshot.sources,
        declaredSourcesHash: created.record.id,
      },
      sandbox,
    };
  } catch (error) {
    sandbox?.dispose();
    return { ok: false, message: error instanceof Error ? error.message : '更新失败，已保留原音源' };
  }
};
