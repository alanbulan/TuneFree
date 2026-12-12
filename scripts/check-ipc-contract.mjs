#!/usr/bin/env node
/**
 * IPC contract guard: bidirectional diff between the Rust command registry
 * (`tauri::generate_handler![...]` in bootstrap.rs), the TypeScript facade
 * (`CommandMap` in src/core/ipc/commands.ts), `src-tauri/build.rs`
 * `AppManifest::commands`, and `src-tauri/capabilities/*.json`.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseSync } from 'vite';
import { checkCommandShapes } from './ipc-contract-shapes.mjs';

const root = fileURLToPath(new URL('..', import.meta.url));

const RUST_SOURCE = 'src-tauri/src/app/bootstrap.rs';
const TS_SOURCE = 'src/core/ipc/commands.ts';
const BUILD_SOURCE = 'src-tauri/build.rs';
const CAPABILITIES_DIR = 'src-tauri/capabilities';

export const DESKTOP_LYRIC_ALLOWED_COMMANDS = [
  'get_runtime_info',
  'mark_desktop_lyric_ready',
  'relay_player_control',
];

/** Strip line and block comments so commented-out entries never count. */
export const stripComments = (text) => text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');

/** Extract the balanced body that starts at `openIndex` (index of the opener). */
const readBalanced = (text, openIndex, open, close) => {
  let depth = 0;
  for (let index = openIndex; index < text.length; index += 1) {
    const character = text[index];
    if (character === open) depth += 1;
    else if (character === close) {
      depth -= 1;
      if (depth === 0) return text.slice(openIndex + 1, index);
    }
  }
  return null;
};

export const toAllowPermission = (commandName) => `allow-${commandName.replace(/_/g, '-')}`;

const findDuplicates = (names) =>
  [...new Set(names.filter((name, index) => names.indexOf(name) !== index))];

export const parseRustCommands = (rustSource) => {
  const text = stripComments(rustSource);
  const marker = text.indexOf('generate_handler![');
  if (marker === -1) throw new Error(`${RUST_SOURCE} 中没有找到 tauri::generate_handler![...]`);
  const body = readBalanced(text, text.indexOf('[', marker), '[', ']');
  if (body === null) throw new Error(`${RUST_SOURCE} 的 generate_handler![...] 括号不匹配`);
  return body
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .map((entry) => entry.split('::').at(-1));
};

export const parseTypeScriptCommands = (tsSource) => {
  const text = stripComments(tsSource);
  const marker = /export\s+interface\s+CommandMap\s*\{/.exec(text);
  if (!marker) throw new Error(`${TS_SOURCE} 中没有找到 export interface CommandMap`);
  const body = readBalanced(text, marker.index + marker[0].length - 1, '{', '}');
  if (body === null) throw new Error(`${TS_SOURCE} 的 CommandMap 花括号不匹配`);

  const keys = [];
  let depth = 0;
  for (const line of body.split(/\r?\n/)) {
    if (depth === 0) {
      const key = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*:/.exec(line);
      if (key) keys.push(key[1]);
    }
    for (const character of line) {
      if (character === '{') depth += 1;
      else if (character === '}') depth -= 1;
    }
  }
  return keys;
};

export const parseBuildCommands = (buildSource) => {
  const text = stripComments(buildSource);
  const callMatch = /AppManifest::new\(\)\s*\.commands\(\s*([^)]+?)\s*\)/.exec(text);
  if (!callMatch) {
    throw new Error(`${BUILD_SOURCE} 必须通过 AppManifest::new().commands(...) 显式声明应用命令清单`);
  }
  const arg = callMatch[1].trim();
  let listBody = null;
  if (arg.startsWith('&[')) {
    const start = text.indexOf('[', callMatch.index);
    listBody = readBalanced(text, start, '[', ']');
  } else if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(arg)) {
    const constMatch = new RegExp(`const\\s+${arg}\\s*:\\s*&\\[&str\\]\\s*=\\s*&\\[`).exec(text);
    if (!constMatch) throw new Error(`${BUILD_SOURCE} 中找不到命令常量 ${arg}`);
    listBody = readBalanced(text, constMatch.index + constMatch[0].length - 1, '[', ']');
  }
  if (listBody === null) {
    throw new Error(`${BUILD_SOURCE} 的 AppManifest::commands(...) 列表无法解析`);
  }
  return [...listBody.matchAll(/"([A-Za-z_][A-Za-z0-9_]*)"/g)].map((match) => match[1]);
};

const permissionIdentifier = (entry) => (typeof entry === 'string' ? entry : entry?.identifier ?? '');

export const checkAclContract = ({ rustCommands, buildSource, capabilities }) => {
  const buildCommands = parseBuildCommands(buildSource);
  if (buildCommands.length === 0) {
    throw new Error(`${BUILD_SOURCE} 解析出 0 条命令，AppManifest 清单可能已失效`);
  }

  const rustSet = new Set(rustCommands);
  const buildSet = new Set(buildCommands);
  const missingInBuild = rustCommands.filter((name) => !buildSet.has(name)).sort();
  const extraInBuild = buildCommands.filter((name) => !rustSet.has(name)).sort();
  const buildDuplicates = findDuplicates(buildCommands);

  if (missingInBuild.length > 0 || extraInBuild.length > 0 || buildDuplicates.length > 0) {
    const details = [
      ...missingInBuild.map((name) => `${name}：已在 ${RUST_SOURCE} 注册，但 ${BUILD_SOURCE} 缺少该命令`),
      ...extraInBuild.map((name) => `${name}：已在 ${BUILD_SOURCE} 声明，但 ${RUST_SOURCE} 未注册该命令`),
      ...buildDuplicates.map((name) => `${name}：在 ${BUILD_SOURCE} 中重复声明`),
    ];
    throw new Error(`AppManifest 命令表与 Rust 命令表不一致：\n  - ${details.join('\n  - ')}`);
  }

  if (capabilities.length === 0) {
    throw new Error(`${CAPABILITIES_DIR} 中没有找到任何 capability 配置`);
  }

  const expectedAllowMap = new Map(rustCommands.map((name) => [toAllowPermission(name), name]));
  const grantedCommands = new Set();
  const desktopLyricExpected = new Set(DESKTOP_LYRIC_ALLOWED_COMMANDS);
  let sawMain = false;
  let sawDesktopLyric = false;

  for (const { name, data } of capabilities) {
    const windows = Array.isArray(data.windows) ? data.windows : [];
    const permissions = Array.isArray(data.permissions) ? data.permissions.map(permissionIdentifier) : [];
    const appAllows = [];

    for (const perm of permissions) {
      if (perm === 'core:default' || perm === 'opener:default' || perm.startsWith('opener:')) {
        throw new Error(`${name} 包含禁止的宽泛权限：${perm}`);
      }
      if (!perm.includes(':') && perm.startsWith('allow-')) {
        const command = expectedAllowMap.get(perm);
        if (!command) {
          throw new Error(`${name} 授予了未注册的应用命令权限：${perm}`);
        }
        grantedCommands.add(command);
        appAllows.push(command);
      }
    }

    if (windows.includes('main')) sawMain = true;
    if (windows.includes('desktop-lyric')) {
      sawDesktopLyric = true;
      const unexpected = appAllows.filter((cmd) => !desktopLyricExpected.has(cmd)).sort();
      const missing = DESKTOP_LYRIC_ALLOWED_COMMANDS.filter((cmd) => !appAllows.includes(cmd)).sort();
      if (unexpected.length > 0 || missing.length > 0) {
        const details = [
          ...unexpected.map((cmd) => `多余授权：${cmd}`),
          ...missing.map((cmd) => `缺少授权：${cmd}`),
        ];
        throw new Error(`desktop-lyric 窗口命令权限越界或不完整（${name}）：${details.join('，')}`);
      }
    }
  }

  if (!sawMain || !sawDesktopLyric) {
    throw new Error('capabilities 必须分别包含 main 与 desktop-lyric 窗口配置');
  }

  const ungranted = rustCommands.filter((name) => !grantedCommands.has(name)).sort();
  if (ungranted.length > 0) {
    throw new Error(`以下命令未被任何 capability 授权：${ungranted.join(', ')}`);
  }

  return {
    buildCommandCount: buildCommands.length,
    capabilityCount: capabilities.length,
    desktopLyricCommands: DESKTOP_LYRIC_ALLOWED_COMMANDS.length,
  };
};

const read = (relativePath) => {
  try {
    return readFileSync(join(root, relativePath), 'utf8');
  } catch (error) {
    console.error(`IPC 契约检查失败：无法读取 ${relativePath}（${error.message}）`);
    process.exit(1);
  }
};

const fail = (message) => {
  console.error(`IPC 契约检查未通过：${message}`);
  process.exit(1);
};

const readCapabilities = () =>
  readdirSync(join(root, CAPABILITIES_DIR), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.json'))
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => ({
      name: `${CAPABILITIES_DIR}/${entry.name}`,
      data: JSON.parse(read(`${CAPABILITIES_DIR}/${entry.name}`)),
    }));

const readRustTree = (directory) => readdirSync(join(root, directory), { withFileTypes: true })
  .flatMap((entry) => entry.isDirectory() ? readRustTree(join(directory, entry.name))
    : entry.name.endsWith('.rs') ? [read(join(directory, entry.name))] : []);

export function findUncalledCommands(commands, sources) {
  const remaining = new Set(commands);
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'CallExpression' && node.callee.name === 'invokeCommand') {
      remaining.delete(node.arguments[0]?.value);
    }
    for (const child of Object.values(node)) visit(child);
  };
  for (const [file, text] of sources) {
    if (!text.includes('invokeCommand')) continue;
    const { program, errors } = parseSync(file, text);
    if (errors.length) throw new Error(`无法解析 ${file}: ${errors[0].message}`);
    visit(program);
  }
  return [...remaining];
}

function* productionSources() {
  for (const directory of ['src', 'app']) {
    for (const name of readdirSync(join(root, directory), { recursive: true })) {
      if (!/\.tsx?$/.test(name) || /__tests__|\.(test|spec|d)\.tsx?$/.test(name)) continue;
      const file = join(directory, name);
      yield [file, read(file)];
    }
  }
}

const main = () => {
  let rustCommands;
  let tsCommands;
  try {
    rustCommands = parseRustCommands(read(RUST_SOURCE));
    tsCommands = parseTypeScriptCommands(read(TS_SOURCE));
  } catch (error) {
    fail(error.message);
  }

  if (rustCommands.length === 0) fail('Rust 侧解析出 0 条命令，脚本解析逻辑可能已失效');
  if (tsCommands.length === 0) fail('TypeScript 侧解析出 0 条命令，脚本解析逻辑可能已失效');

  const rustSet = new Set(rustCommands);
  const tsSet = new Set(tsCommands);
  const missingInTs = rustCommands.filter((name) => !tsSet.has(name)).sort();
  const missingInRust = tsCommands.filter((name) => !rustSet.has(name)).sort();
  const duplicates = [...findDuplicates(rustCommands), ...findDuplicates(tsCommands)];

  if (missingInTs.length > 0 || missingInRust.length > 0 || duplicates.length > 0) {
    console.error('IPC 契约检查未通过：Rust 命令表与 CommandMap 不一致');
    for (const name of missingInTs) {
      console.error(`  - ${name}：已在 ${RUST_SOURCE} 注册，但 ${TS_SOURCE} 的 CommandMap 缺少该键`);
    }
    for (const name of missingInRust) {
      console.error(`  - ${name}：已在 ${TS_SOURCE} 声明，但 ${RUST_SOURCE} 没有注册该命令`);
    }
    for (const name of duplicates) {
      console.error(`  - ${name}：存在重复声明`);
    }
    process.exit(1);
  }

  try {
    const acl = checkAclContract({
      rustCommands,
      buildSource: read(BUILD_SOURCE),
      capabilities: readCapabilities(),
    });
    const shapes = checkCommandShapes(
      stripComments(readRustTree('src-tauri/src/app').concat(read('src-tauri/src/recommendation/model.rs')).join('\n')),
      stripComments(read(TS_SOURCE)), stripComments(read('src/core/ipc/types.ts')), rustCommands,
    );
    const uncalled = findUncalledCommands(rustCommands, productionSources());
    if (uncalled.length) fail(`生产代码缺少显式 invokeCommand 调用：${uncalled.join(', ')}`);
    console.log(
      `IPC 契约检查通过（${rustCommands.length} 条命令名称、参数、返回类型与 ACL，${shapes} 个数据结构，`
      + `desktop-lyric 授权 ${acl.desktopLyricCommands} 条）`,
    );
  } catch (error) {
    fail(error.message);
  }
};

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
