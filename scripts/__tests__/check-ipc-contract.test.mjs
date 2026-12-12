// @vitest-environment node
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  checkAclContract,
  DESKTOP_LYRIC_ALLOWED_COMMANDS,
  findUncalledCommands,
  parseBuildCommands,
  parseRustCommands,
  toAllowPermission,
} from '../check-ipc-contract.mjs';

const read = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const rustCommands = parseRustCommands(read('src-tauri/src/app/bootstrap.rs'));
const buildSource = read('src-tauri/build.rs');
const loadCapabilities = () => [
  { name: 'src-tauri/capabilities/main.json', data: JSON.parse(read('src-tauri/capabilities/main.json')) },
  { name: 'src-tauri/capabilities/desktop-lyric.json', data: JSON.parse(read('src-tauri/capabilities/desktop-lyric.json')) },
];

describe('IPC ACL 与 capability 门禁', () => {
  it('不把字符串、注释或仅声明的命令算成生产调用', () => {
    const sources = [['dialog.tsx', `
      const label = "invokeCommand('unused')";
      /* invokeCommand('unused') */
      const view = <button onClick={() => invokeCommand('used')}>{label}</button>;
    `]];
    expect(findUncalledCommands(['used', 'unused'], sources)).toEqual(['unused']);
  });

  it('真实项目的 build.rs 和 capabilities 通过校验且 desktop-lyric 权限最小化', () => {
    const result = checkAclContract({
      rustCommands,
      buildSource,
      capabilities: loadCapabilities(),
    });
    expect(result.buildCommandCount).toBe(rustCommands.length);
    expect(result.desktopLyricCommands).toBe(DESKTOP_LYRIC_ALLOWED_COMMANDS.length);
  });

  it('同时支持内联 commands(&[...]) 与常量引用写法', () => {
    expect(parseBuildCommands(
      'fn main() { tauri_build::try_build(tauri_build::Attributes::new().app_manifest(tauri_build::AppManifest::new().commands(&["a", "b"]))).unwrap(); }',
    )).toEqual(['a', 'b']);
  });

  it('build.rs 漏列、多列或未调用 AppManifest::commands 时失败', () => {
    expect(() => checkAclContract({
      rustCommands,
      buildSource: 'fn main() { tauri_build::build(); }',
      capabilities: loadCapabilities(),
    })).toThrow(/AppManifest::new\(\)\.commands/);

    expect(() => checkAclContract({
      rustCommands,
      buildSource: buildSource.replace('"quit_app",', ''),
      capabilities: loadCapabilities(),
    })).toThrow(/quit_app.*缺少该命令/);

    expect(() => checkAclContract({
      rustCommands,
      buildSource: buildSource.replace('"quit_app",', '"quit_app", "unknown_extra_cmd",'),
      capabilities: loadCapabilities(),
    })).toThrow(/unknown_extra_cmd.*未注册该命令/);
  });

  it('已注册命令未被任何 capability 授权或存在未注册授权时失败', () => {
    const missingGrant = loadCapabilities();
    missingGrant[0].data.permissions = missingGrant[0].data.permissions.filter(
      (permission) => permission !== toAllowPermission('open_external_url'),
    );
    expect(() => checkAclContract({
      rustCommands,
      buildSource,
      capabilities: missingGrant,
    })).toThrow(/未被任何 capability 授权.*open_external_url/);

    const unknownGrant = loadCapabilities();
    unknownGrant[0].data.permissions.push('allow-does-not-exist');
    expect(() => checkAclContract({
      rustCommands,
      buildSource,
      capabilities: unknownGrant,
    })).toThrow(/未注册的应用命令权限.*allow-does-not-exist/);
  });

  it('desktop-lyric 越权获取其他命令或缺少必需命令时失败', () => {
    const overprivileged = loadCapabilities();
    overprivileged[1].data.permissions.push('allow-open-external-url');
    expect(() => checkAclContract({
      rustCommands,
      buildSource,
      capabilities: overprivileged,
    })).toThrow(/desktop-lyric.*多余授权：open_external_url/);

    const missingRequired = loadCapabilities();
    missingRequired[1].data.permissions = missingRequired[1].data.permissions.filter(
      (permission) => permission !== 'allow-relay-player-control',
    );
    expect(() => checkAclContract({
      rustCommands,
      buildSource,
      capabilities: missingRequired,
    })).toThrow(/desktop-lyric.*缺少授权：relay_player_control/);
  });

  it('main 或 desktop-lyric 重新引入 core:default 或 opener 权限时失败', () => {
    for (const forbidden of ['core:default', 'opener:default', 'opener:allow-open-url']) {
      const capabilities = loadCapabilities();
      capabilities[0].data.permissions.push(forbidden);
      expect(() => checkAclContract({
        rustCommands,
        buildSource,
        capabilities,
      })).toThrow(/禁止的宽泛权限/);
    }
  });
});
