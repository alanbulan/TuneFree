// @vitest-environment node
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildReleaseDownloadUrl,
  buildUpdaterManifest,
  generateUpdaterManifestFromFiles,
  parseMinisignPubkey,
  verifyMinisignSignature,
  writeIsolatedTauriCliLockfile,
} from '../build-updater-manifest.mjs';
import { verifyReleaseAssets } from '../publish-release.mjs';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const tempDirs = [];
const createTempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'tunefree-manifest-test-'));
  tempDirs.push(dir);
  return dir;
};

/** 构造标准 minisign 测试密钥对（纯内存临时密钥，不触及任何真实密钥）。 */
function createTestMinisignKeypair() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  const rawPubkey = spki.subarray(-32);
  const keyId = Buffer.from('0102030405060708', 'hex');
  const pubBlock = Buffer.concat([Buffer.from('Ed', 'ascii'), keyId, rawPubkey]).toString('base64');
  const pubkeyText = Buffer.from(
    `untrusted comment: minisign public key: 0807060504030201\n${pubBlock}\n`,
    'utf8',
  ).toString('base64');

  const signPayload = (bytes, { filename = 'bundle.bin', version = '1.1.49', prehashed = true } = {}) => {
    const algo = Buffer.from(prehashed ? 'ED' : 'Ed', 'ascii');
    const data = prehashed ? createHash('blake2b512').update(bytes).digest() : bytes;
    const signature = sign(null, data, privateKey);
    const sigBlock = Buffer.concat([algo, keyId, signature]).toString('base64');
    const trustedComment = `timestamp:1796112645\tfile:${filename}${version ? `\tversion:${version}` : ''}`;
    const globalSig = sign(null, Buffer.concat([signature, Buffer.from(trustedComment, 'utf8')]), privateKey)
      .toString('base64');
    return Buffer.from(
      `untrusted comment: signature from test key\n${sigBlock}\ntrusted comment: ${trustedComment}\n${globalSig}\n`,
      'utf8',
    ).toString('base64');
  };

  return { pubkeyText, signPayload };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('minisign 签名校验', () => {
  it('校验预哈希（ED）与旧格式（Ed）签名并检查版本绑定', () => {
    const { pubkeyText, signPayload } = createTestMinisignKeypair();
    const payload = Buffer.from('tunefree-updater-bytes');

    const parsed = parseMinisignPubkey(pubkeyText);
    expect(parsed.keyId.toString('hex')).toBe('0102030405060708');

    const sigPrehashed = signPayload(payload, { filename: 'TuneFree_1.1.49_x64-setup.exe', version: '1.1.49' });
    const res = verifyMinisignSignature(payload, sigPrehashed, pubkeyText, '1.1.49');
    expect(res.keyIdHex).toBe('0102030405060708');
    expect(res.trustedComment).toContain('version:1.1.49');

    const sigLegacy = signPayload(payload, { prehashed: false, version: '1.1.49' });
    expect(verifyMinisignSignature(payload, sigLegacy, pubkeyText, '1.1.49').keyIdHex).toBe('0102030405060708');
  });

  it('拒绝被篡改文件、错误公钥、篡改 trusted comment、错误版本与畸形格式', () => {
    const pairA = createTestMinisignKeypair();
    const pairB = createTestMinisignKeypair();
    const payload = Buffer.from('original-payload');
    const sig = pairA.signPayload(payload, { version: '1.1.49' });

    expect(() => verifyMinisignSignature(Buffer.from('tampered'), sig, pairA.pubkeyText, '1.1.49'))
      .toThrow(/文件签名校验失败/);

    // 更换不同密钥对（随机公钥不同，且可测不同 keyId）
    const diffPubDecoded = Buffer.from(pairB.pubkeyText, 'base64').toString('utf8').split('\n');
    const diffRaw = Buffer.from(diffPubDecoded[1], 'base64');
    diffRaw[2] ^= 0xff;
    const diffPubText = Buffer.from(`${diffPubDecoded[0]}\n${diffRaw.toString('base64')}\n`, 'utf8').toString('base64');
    expect(() => verifyMinisignSignature(payload, sig, diffPubText, '1.1.49'))
      .toThrow(/更新公钥不匹配/);

    // 篡改 trusted comment 导致全局签名失效
    const sigLines = Buffer.from(sig, 'base64').toString('utf8').trimEnd().split('\n');
    sigLines[2] = 'trusted comment: timestamp:1\tfile:hacked\tversion:1.1.49';
    const badCommentSig = Buffer.from(`${sigLines.join('\n')}\n`, 'utf8').toString('base64');
    expect(() => verifyMinisignSignature(payload, badCommentSig, pairA.pubkeyText, '1.1.49'))
      .toThrow(/全局签名校验失败/);

    // 版本号不匹配
    expect(() => verifyMinisignSignature(payload, sig, pairA.pubkeyText, '1.1.50'))
      .toThrow(/未绑定目标版本号 version:1.1.50/);

    // 畸形公钥与签名
    expect(() => parseMinisignPubkey('')).toThrow(/为空/);
    expect(() => parseMinisignPubkey(Buffer.from('bad', 'utf8').toString('base64'))).toThrow(/格式无效/);
    expect(() => verifyMinisignSignature(payload, Buffer.from('a\nb\n', 'utf8').toString('base64'), pairA.pubkeyText))
      .toThrow(/更新签名格式无效/);
  });
});

describe('latest.json 更新清单生成与合并', () => {
  it('生成完整的 Windows + macOS 更新清单，并通过 publish-release 资产校验', () => {
    const manifest = buildUpdaterManifest({
      version: '1.1.50',
      tag: 'v1.1.50',
      repository: 'alanbulan/TuneFree',
      notes: '新版本说明',
      pubDate: '2026-12-01T10:00:00.000Z',
      windows: { filename: 'TuneFree_1.1.50_x64-setup.exe', signature: 'win-sig\n' },
      macos: { filename: 'TuneFree_1.1.50_universal.app.tar.gz', signature: 'mac-sig\n' },
    });

    const expectedWinUrl = 'https://github.com/alanbulan/TuneFree/releases/download/v1.1.50/TuneFree_1.1.50_x64-setup.exe';
    const expectedMacUrl = 'https://github.com/alanbulan/TuneFree/releases/download/v1.1.50/TuneFree_1.1.50_universal.app.tar.gz';

    expect(manifest).toEqual({
      version: '1.1.50',
      notes: '新版本说明',
      pub_date: '2026-12-01T10:00:00.000Z',
      platforms: {
        'windows-x86_64': { signature: 'win-sig', url: expectedWinUrl },
        'windows-x86_64-nsis': { signature: 'win-sig', url: expectedWinUrl },
        'darwin-aarch64': { signature: 'mac-sig', url: expectedMacUrl },
        'darwin-x86_64': { signature: 'mac-sig', url: expectedMacUrl },
        'darwin-universal': { signature: 'mac-sig', url: expectedMacUrl },
        'darwin-aarch64-app': { signature: 'mac-sig', url: expectedMacUrl },
        'darwin-x86_64-app': { signature: 'mac-sig', url: expectedMacUrl },
        'darwin-universal-app': { signature: 'mac-sig', url: expectedMacUrl },
      },
    });

    const releaseAssets = [
      'TuneFree_1.1.50_x64-setup.exe',
      'TuneFree_1.1.50_x64-setup.exe.sig',
      'TuneFree_1.1.50_universal.dmg',
      'TuneFree_1.1.50_universal.app.tar.gz',
      'TuneFree_1.1.50_universal.app.tar.gz.sig',
      'latest.json',
    ].map((name, id) => ({
      name,
      id,
      size: 128,
      url: `https://api.github.com/repos/alanbulan/TuneFree/releases/assets/${id}`,
      browser_download_url: buildReleaseDownloadUrl('alanbulan/TuneFree', 'v1.1.50', name),
    }));

    expect(() => verifyReleaseAssets('v1.1.50', releaseAssets, manifest)).not.toThrow();
  });

  it('macOS 补包合并保留既有 Windows 条目（兼容旧版 tauri-action API URL）与原说明', () => {
    const existingManifest = {
      version: '1.1.49',
      notes: '既有发布说明',
      pub_date: '2026-12-01T08:00:00.000Z',
      platforms: {
        'windows-x86_64': {
          signature: 'old-win-sig',
          url: 'https://api.github.com/repos/alanbulan/TuneFree/releases/assets/101',
        },
        'windows-x86_64-nsis': {
          signature: 'old-win-sig',
          url: 'https://api.github.com/repos/alanbulan/TuneFree/releases/assets/101',
        },
        'darwin-aarch64': { signature: 'stale-mac-sig', url: 'https://old.invalid/mac' },
      },
    };

    const merged = buildUpdaterManifest({
      version: '1.1.49',
      tag: 'v1.1.49',
      repository: 'alanbulan/TuneFree',
      pubDate: '2026-12-01T12:00:00.000Z',
      macos: { filename: 'TuneFree_1.1.49_universal.app.tar.gz', signature: 'new-mac-sig' },
      existingManifest,
      requireExistingWindows: true,
    });

    expect(merged.notes).toBe('既有发布说明');
    expect(merged.platforms['windows-x86_64']).toEqual(existingManifest.platforms['windows-x86_64']);
    expect(merged.platforms['windows-x86_64-nsis']).toEqual(existingManifest.platforms['windows-x86_64-nsis']);
    expect(merged.platforms['darwin-aarch64'].signature).toBe('new-mac-sig');
    expect(merged.platforms['darwin-x86_64'].url).toBe(
      'https://github.com/alanbulan/TuneFree/releases/download/v1.1.49/TuneFree_1.1.49_universal.app.tar.gz',
    );
  });

  it('拒绝版本不匹配、补包丢失 Windows 条目与非法参数', () => {
    expect(() => buildUpdaterManifest({ version: 'bad' })).toThrow(/无效的应用版本号/);
    expect(() => buildUpdaterManifest({ version: '1.1.49', tag: 'v1.1.50' })).toThrow(/不一致/);
    expect(() => buildUpdaterManifest({ version: '1.1.49', repository: 'bad repo' })).toThrow(/无效的 GitHub 仓库名/);
    expect(() => buildUpdaterManifest({ version: '1.1.49', pubDate: 'not-a-date' })).toThrow(/无效的发布时间/);
    expect(() => buildUpdaterManifest({ version: '1.1.49' })).toThrow(/缺少任何平台条目/);
    expect(() => buildUpdaterManifest({
      version: '1.1.49',
      macos: { filename: 'TuneFree_1.1.49_universal.app.tar.gz', signature: 'mac-sig' },
      existingManifest: { version: '1.1.48', platforms: {} },
    })).toThrow(/现有更新清单版本/);
    expect(() => buildUpdaterManifest({
      version: '1.1.49',
      macos: { filename: 'TuneFree_1.1.49_universal.app.tar.gz', signature: 'mac-sig' },
      requireExistingWindows: true,
    })).toThrow(/缺少已有 Windows 平台条目/);
  });

  it('Windows 补包保留所有 macOS 条目，并拒绝缺失的 Mac 更新信息', () => {
    const existingManifest = buildUpdaterManifest({
      version: '1.1.50',
      windows: { filename: 'TuneFree_1.1.50_x64-setup.exe', signature: 'old-win-sig' },
      macos: { filename: 'TuneFree_1.1.50_universal.app.tar.gz', signature: 'mac-sig' },
    });
    const merge = (platforms) => buildUpdaterManifest({
      version: '1.1.50',
      windows: { filename: 'TuneFree_1.1.50_x64-setup.exe', signature: 'new-win-sig' },
      existingManifest: { ...existingManifest, platforms },
      requireExistingMacos: true,
    });
    const merged = merge(existingManifest.platforms);
    expect(merged.platforms['windows-x86_64'].signature).toBe('new-win-sig');
    expect(merged.platforms['windows-x86_64-nsis'].signature).toBe('new-win-sig');
    for (const [platform, entry] of Object.entries(existingManifest.platforms)) {
      if (platform.startsWith('darwin-')) expect(merged.platforms[platform]).toEqual(entry);
    }
    for (const platform of ['darwin-aarch64', 'darwin-x86_64']) {
      const missing = { ...existingManifest.platforms };
      delete missing[platform];
      expect(() => merge(missing)).toThrow(platform);
      const incomplete = { ...existingManifest.platforms, [platform]: { signature: '', url: 'https://example.com' } };
      expect(() => merge(incomplete)).toThrow(platform);
    }
  });

  it('端到端文件模式支持 push 全量生成与 workflow_dispatch 补包合并', () => {
    const dir = createTempDir();
    const { pubkeyText, signPayload } = createTestMinisignKeypair();
    const tauriConfPath = join(dir, 'tauri.conf.json');
    writeFileSync(tauriConfPath, JSON.stringify({ plugins: { updater: { pubkey: pubkeyText } } }));

    const winBytes = Buffer.from('windows-installer-bytes');
    const macBytes = Buffer.from('macos-tarball-bytes');
    writeFileSync(join(dir, 'TuneFree_1.1.50_x64-setup.exe'), winBytes);
    writeFileSync(
      join(dir, 'TuneFree_1.1.50_x64-setup.exe.sig'),
      `${signPayload(winBytes, { filename: 'TuneFree_1.1.50_x64-setup.exe', version: '1.1.50' })}\n`,
    );
    writeFileSync(join(dir, 'TuneFree_1.1.50_universal.app.tar.gz'), macBytes);
    writeFileSync(
      join(dir, 'TuneFree_1.1.50_universal.app.tar.gz.sig'),
      `${signPayload(macBytes, { filename: 'TuneFree_1.1.50_universal.app.tar.gz', version: '1.1.50' })}\n`,
    );

    const pushMetaPath = join(dir, 'push-meta.json');
    writeFileSync(pushMetaPath, JSON.stringify({
      event: 'push',
      repository: 'alanbulan/TuneFree',
      tag: 'v1.1.50',
      version: '1.1.50',
      notes: 'Full release',
    }));

    const outPath = join(dir, 'latest.json');
    const fullManifest = generateUpdaterManifestFromFiles({
      bundleDir: dir,
      metaPath: pushMetaPath,
      tauriConfPath,
      outPath,
      pubDate: '2026-12-01T10:00:00.000Z',
    });
    expect(JSON.parse(readFileSync(outPath, 'utf8'))).toEqual(fullManifest);

    // 模拟 workflow_dispatch 补包，仅存在 macOS 产物 + 既有 latest.json
    const macOnlyDir = join(dir, 'mac-only');
    const macBytesV2 = Buffer.from('macos-tarball-bytes-v2');
    const existingPath = join(dir, 'existing-latest.json');
    writeFileSync(existingPath, JSON.stringify(fullManifest));
    const dispatchMetaPath = join(dir, 'dispatch-meta.json');
    writeFileSync(dispatchMetaPath, JSON.stringify({
      event: 'workflow_dispatch',
      repository: 'alanbulan/TuneFree',
      tag: 'v1.1.50',
      version: '1.1.50',
      notes: '',
    }));
    writeIsolatedTauriCliLockfile(join(REPO_ROOT, 'package-lock.json'), macOnlyDir);
    writeFileSync(join(macOnlyDir, 'TuneFree_1.1.50_universal.app.tar.gz'), macBytesV2);
    writeFileSync(
      join(macOnlyDir, 'TuneFree_1.1.50_universal.app.tar.gz.sig'),
      signPayload(macBytesV2, { filename: 'TuneFree_1.1.50_universal.app.tar.gz', version: '1.1.50' }),
    );

    const mergedOutPath = join(macOnlyDir, 'latest.json');
    const merged = generateUpdaterManifestFromFiles({
      bundleDir: macOnlyDir,
      metaPath: dispatchMetaPath,
      tauriConfPath,
      outPath: mergedOutPath,
      existingManifestPath: existingPath,
      pubDate: '2026-12-01T11:00:00.000Z',
    });
    expect(merged.platforms['windows-x86_64']).toEqual(fullManifest.platforms['windows-x86_64']);
    expect(merged.platforms['darwin-aarch64'].signature).not.toBe(fullManifest.platforms['darwin-aarch64'].signature);

    // Windows 修订只提供 Windows 文件，Mac 下载地址与签名从既有清单沿用。
    const windowsOnlyDir = join(dir, 'windows-only');
    const winBytesV2 = Buffer.from('windows-installer-bytes-v2');
    writeIsolatedTauriCliLockfile(join(REPO_ROOT, 'package-lock.json'), windowsOnlyDir);
    writeFileSync(join(windowsOnlyDir, 'TuneFree_1.1.50_x64-setup.exe'), winBytesV2);
    writeFileSync(join(windowsOnlyDir, 'TuneFree_1.1.50_x64-setup.exe.sig'),
      signPayload(winBytesV2, { filename: 'TuneFree_1.1.50_x64-setup.exe', version: '1.1.50' }));
    writeFileSync(dispatchMetaPath, JSON.stringify({
      event: 'workflow_dispatch', platform: 'windows', repository: 'alanbulan/TuneFree',
      tag: 'v1.1.50', version: '1.1.50', notes: '',
    }));
    const generateWindows = () => generateUpdaterManifestFromFiles({
      bundleDir: windowsOnlyDir, metaPath: dispatchMetaPath, tauriConfPath,
      outPath: join(windowsOnlyDir, 'latest.json'), existingManifestPath: existingPath,
    });
    const windowsMerged = generateWindows();
    expect(windowsMerged.platforms['windows-x86_64'].signature).not.toBe(fullManifest.platforms['windows-x86_64'].signature);
    expect(windowsMerged.notes).toBe(fullManifest.notes);
    for (const [platform, entry] of Object.entries(fullManifest.platforms)) {
      if (platform.startsWith('darwin-')) expect(windowsMerged.platforms[platform]).toEqual(entry);
    }
    writeFileSync(join(windowsOnlyDir, 'TuneFree_1.1.50_x64-setup.exe'), Buffer.from('tampered'));
    expect(generateWindows).toThrow('文件签名校验失败');
    writeFileSync(dispatchMetaPath, JSON.stringify({ event: 'workflow_dispatch', platform: 'unsupported' }));
    expect(generateWindows).toThrow('发布事件或补包平台无效');
  });

  it('从真实 package-lock.json 切片隔离的 @tauri-apps/cli 锁文件且保留 integrity', () => {
    const outDir = createTempDir();
    const version = writeIsolatedTauriCliLockfile(join(REPO_ROOT, 'package-lock.json'), outDir);
    expect(version).toMatch(/^\d+\.\d+\.\d+$/);

    const slicedLock = JSON.parse(readFileSync(join(outDir, 'package-lock.json'), 'utf8'));
    const keys = Object.keys(slicedLock.packages);
    expect(keys).toContain('node_modules/@tauri-apps/cli');
    expect(keys).toContain('node_modules/@tauri-apps/cli-linux-x64-gnu');
    expect(keys.every((k) => k === '' || k === 'node_modules/@tauri-apps/cli' || k.startsWith('node_modules/@tauri-apps/cli-'))).toBe(true);
    expect(slicedLock.packages['node_modules/@tauri-apps/cli'].integrity).toMatch(/^sha512-/);
    expect(slicedLock.packages['node_modules/@tauri-apps/cli-linux-x64-gnu'].integrity).toMatch(/^sha512-/);

    const badLock = join(outDir, 'bad-lock.json');
    writeFileSync(badLock, JSON.stringify({ packages: {} }));
    expect(() => writeIsolatedTauriCliLockfile(badLock, join(outDir, 'bad-out')))
      .toThrow(/缺少 @tauri-apps\/cli/);
  });
});
