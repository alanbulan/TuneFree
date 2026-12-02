import type { LxScriptMeta } from '../protocol';
import { RUNTIME_BUFFER_SOURCE } from './bufferSource';
import { RUNTIME_CRYPTO_SOURCE } from './cryptoSource';
import { RUNTIME_LOCKDOWN_SOURCE } from './lockdownSource';
import { RUNTIME_LX_SOURCE } from './lxSource';

/** 运行时注入到沙箱里的环境信息。 */
export interface RuntimeConfig {
  /** 应用版本，脚本会把它当洛雪版本号使用（影响部分脚本的分支逻辑）。 */
  appVersion: string;
  /** 合并进单 Blob 运行的用户脚本文本（不再通过 `importScripts` 二次加载）。 */
  code?: string;
  /** 从脚本头部解析的元数据，注入 `lx.currentScriptInfo`。 */
  meta?: LxScriptMeta;
}

/**
 * 组装单 Blob Worker 入口脚本文本：运行时 IIFE（含纵深防御作用域收敛）+ 用户脚本。
 *
 * 顺序固定：字节工具 → 加密工具 → 作用域收敛 → lx 宿主桥 → 用户脚本。
 * 运行时整体包在 IIFE 中，避免与用户脚本顶层词法声明冲突，同时在用户脚本执行前移除直接联网入口。
 */
export const buildRuntimeSource = (config: RuntimeConfig): string => {
  const rawCode = typeof config.code === 'string' ? config.code : undefined;
  const cleanCode = rawCode !== undefined && rawCode.charCodeAt(0) === 0xfeff ? rawCode.slice(1) : rawCode;
  const header = `const __TUNEFREE_RUNTIME__ = ${JSON.stringify({
    appVersion: config.appVersion,
    meta: config.meta ?? {},
    rawScript: rawCode ?? '',
  })};\n`;
  const runtimeBody = [
    header,
    RUNTIME_BUFFER_SOURCE,
    RUNTIME_CRYPTO_SOURCE,
    RUNTIME_LOCKDOWN_SOURCE,
    RUNTIME_LX_SOURCE,
    'return __tfLoadBridge;',
  ].join('\n');
  const bootstrap = `const __tunefree_sandbox_bridge__ = (function () {\n${runtimeBody}\n})();\n`;
  if (cleanCode === undefined) return bootstrap;
  return `${bootstrap}try {\n${cleanCode}\n;__tunefree_sandbox_bridge__.finish();\n} catch (__tunefree_load_error__) {\n__tunefree_sandbox_bridge__.fail(__tunefree_load_error__);\n}\n`;
};
