#!/usr/bin/env node
/**
 * 签名校验与更新清单（latest.json）生成/合并工具。
 * 由 .github/workflows/release.yml 的 sign-and-manifest job 调用。
 */

import { createHash, createPublicKey, verify } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

// RFC 8410 Ed25519 SubjectPublicKeyInfo (SPKI) DER 前缀（12 字节）
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const PUBKEY_ALGO = Buffer.from('Ed', 'ascii');
const SIG_ALGO_LEGACY = Buffer.from('Ed', 'ascii');
const SIG_ALGO_PREHASH = Buffer.from('ED', 'ascii');

const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const REPO_PATTERN = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

const decodeBase64Lines = (text, label) => {
  const trimmed = String(text ?? '').trim();
  if (!trimmed) throw new Error(`${label}为空`);
  const decoded = Buffer.from(trimmed, 'base64').toString('utf8');
  return decoded.replace(/\r\n/g, '\n').trimEnd().split('\n');
};

/** 解析 Tauri updater 使用的 Base64 编码 minisign 公钥。 */
export function parseMinisignPubkey(pubkeyText) {
  const lines = decodeBase64Lines(pubkeyText, '更新公钥');
  if (lines.length !== 2 || !lines[0].startsWith('untrusted comment:')) {
    throw new Error('更新公钥格式无效');
  }
  const raw = Buffer.from(lines[1], 'base64');
  if (raw.length !== 42 || !raw.subarray(0, 2).equals(PUBKEY_ALGO)) {
    throw new Error('更新公钥算法或长度无效');
  }
  const keyId = raw.subarray(2, 10);
  const rawPublicKey = raw.subarray(10, 42);
  const publicKey = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, rawPublicKey]),
    format: 'der',
    type: 'spki',
  });
  return { keyId, publicKey };
}

/** 校验 Tauri signer 生成的 minisign 签名（含文件正文、trusted comment 全局签名与版本号绑定）。 */
export function verifyMinisignSignature(fileBytes, signatureText, pubkeyText, expectedVersion) {
  const { keyId: expectedKeyId, publicKey } = parseMinisignPubkey(pubkeyText);
  const lines = decodeBase64Lines(signatureText, '更新签名');
  if (
    lines.length !== 4 ||
    !lines[0].startsWith('untrusted comment:') ||
    !lines[2].startsWith('trusted comment: ')
  ) {
    throw new Error('更新签名格式无效');
  }

  const sigBlock = Buffer.from(lines[1], 'base64');
  if (sigBlock.length !== 74) {
    throw new Error('更新签名主块长度无效');
  }

  const algo = sigBlock.subarray(0, 2);
  const prehashed = algo.equals(SIG_ALGO_PREHASH);
  if (!prehashed && !algo.equals(SIG_ALGO_LEGACY)) {
    throw new Error('不支持的 minisign 签名算法');
  }

  const keyId = sigBlock.subarray(2, 10);
  if (!keyId.equals(expectedKeyId)) {
    throw new Error('签名私钥与 tauri.conf.json 中的更新公钥不匹配');
  }

  const signature = sigBlock.subarray(10, 74);
  const payload = prehashed ? createHash('blake2b512').update(fileBytes).digest() : fileBytes;
  if (!verify(null, payload, publicKey, signature)) {
    throw new Error('文件签名校验失败');
  }

  const trustedComment = lines[2].slice('trusted comment: '.length);
  const globalSignature = Buffer.from(lines[3], 'base64');
  if (globalSignature.length !== 64) {
    throw new Error('更新签名全局校验块长度无效');
  }
  const globalMessage = Buffer.concat([signature, Buffer.from(trustedComment, 'utf8')]);
  if (!verify(null, globalMessage, publicKey, globalSignature)) {
    throw new Error('trusted comment 全局签名校验失败');
  }

  if (expectedVersion) {
    const fields = trustedComment.split('\t');
    if (!fields.includes(`version:${expectedVersion}`)) {
      throw new Error(`签名未绑定目标版本号 version:${expectedVersion}`);
    }
  }

  return { trustedComment, keyIdHex: keyId.toString('hex').toUpperCase() };
}

export function buildReleaseDownloadUrl(repository, tag, filename) {
  if (!REPO_PATTERN.test(repository)) {
    throw new Error(`无效的 GitHub 仓库名：${repository}`);
  }
  if (!tag || !filename) {
    throw new Error('生成下载地址时缺少标签或文件名');
  }
  return `https://github.com/${repository}/releases/download/${encodeURIComponent(tag)}/${encodeURIComponent(filename)}`;
}

/** 生成或合并 Tauri v2 静态更新清单（latest.json），与 tauri-action 字段和平台键保持一致。 */
export function buildUpdaterManifest({
  version,
  tag = `v${version}`,
  repository = 'alanbulan/TuneFree',
  notes = '',
  pubDate = new Date().toISOString(),
  windows,
  macos,
  existingManifest,
  requireExistingWindows = false,
  requireExistingMacos = false,
}) {
  if (!SEMVER_PATTERN.test(version ?? '')) {
    throw new Error(`无效的应用版本号：${version}`);
  }
  if (tag !== `v${version}`) {
    throw new Error(`发布标签 ${tag} 与应用版本 v${version} 不一致`);
  }
  if (!REPO_PATTERN.test(repository)) {
    throw new Error(`无效的 GitHub 仓库名：${repository}`);
  }
  if (Number.isNaN(Date.parse(pubDate))) {
    throw new TypeError(`无效的发布时间：${pubDate}`);
  }

  let platforms = {};
  let resolvedNotes = notes;

  if (existingManifest) {
    if (existingManifest.version !== version) {
      throw new Error(`现有更新清单版本 ${existingManifest.version} 与目标版本 ${version} 不一致`);
    }
    if (existingManifest.platforms && typeof existingManifest.platforms === 'object') {
      platforms = { ...existingManifest.platforms };
    }
    if (!resolvedNotes && typeof existingManifest.notes === 'string') {
      resolvedNotes = existingManifest.notes;
    }
  }

  if (windows) {
    const sig = String(windows.signature ?? '').trim();
    if (!sig || !windows.filename) throw new Error('Windows 更新条目缺少文件名或签名');
    const entry = {
      signature: sig,
      url: buildReleaseDownloadUrl(repository, tag, windows.filename),
    };
    platforms['windows-x86_64'] = entry;
    platforms['windows-x86_64-nsis'] = entry;
  }

  if (macos) {
    const sig = String(macos.signature ?? '').trim();
    if (!sig || !macos.filename) throw new Error('macOS 更新条目缺少文件名或签名');
    const entry = {
      signature: sig,
      url: buildReleaseDownloadUrl(repository, tag, macos.filename),
    };
    for (const key of [
      'darwin-aarch64',
      'darwin-x86_64',
      'darwin-universal',
      'darwin-aarch64-app',
      'darwin-x86_64-app',
      'darwin-universal-app',
    ]) {
      platforms[key] = entry;
    }
  }

  if (requireExistingWindows) {
    const winEntry = platforms['windows-x86_64'];
    if (!winEntry?.signature?.trim() || !winEntry?.url) {
      throw new Error('合并 macOS 补包清单时缺少已有 Windows 平台条目');
    }
  }

  if (requireExistingMacos) {
    for (const platform of ['darwin-aarch64', 'darwin-x86_64']) {
      const entry = platforms[platform];
      if (!entry?.signature?.trim() || !entry?.url) {
        throw new Error(`合并 Windows 补包清单时缺少已有 macOS 平台条目：${platform}`);
      }
    }
  }

  if (Object.keys(platforms).length === 0) {
    throw new Error('更新清单缺少任何平台条目');
  }

  return {
    version,
    notes: typeof resolvedNotes === 'string' ? resolvedNotes : '',
    pub_date: pubDate,
    platforms,
  };
}

/** 从仓库 package-lock.json 切片出仅含 @tauri-apps/cli 及其平台二进制的最小锁文件，供隔离签名 job 使用。 */
export function writeIsolatedTauriCliLockfile(lockfilePath, outDir) {
  const lock = JSON.parse(readFileSync(lockfilePath, 'utf8'));
  const cli = lock.packages?.['node_modules/@tauri-apps/cli'];
  if (!cli?.version) {
    throw new Error('package-lock.json 中缺少 @tauri-apps/cli 锁定信息');
  }
  const packages = {
    '': {
      name: 'tauri-signer-only',
      version: '0.0.0',
      devDependencies: { '@tauri-apps/cli': cli.version },
    },
  };
  for (const [key, value] of Object.entries(lock.packages)) {
    if (key === 'node_modules/@tauri-apps/cli' || key.startsWith('node_modules/@tauri-apps/cli-')) {
      packages[key] = value;
    }
  }
  mkdirSync(outDir, { recursive: true });
  writeFileSync(
    join(outDir, 'package.json'),
    `${JSON.stringify(
      {
        name: 'tauri-signer-only',
        version: '0.0.0',
        private: true,
        devDependencies: { '@tauri-apps/cli': cli.version },
      },
      null,
      2,
    )}\n`,
  );
  writeFileSync(
    join(outDir, 'package-lock.json'),
    `${JSON.stringify(
      {
        name: 'tauri-signer-only',
        version: '0.0.0',
        lockfileVersion: lock.lockfileVersion ?? 3,
        requires: true,
        packages,
      },
      null,
      2,
    )}\n`,
  );
  return cli.version;
}

/** 读取签名产物、校验 minisign 签名并输出 latest.json。 */
export function generateUpdaterManifestFromFiles({
  bundleDir,
  metaPath,
  tauriConfPath,
  outPath,
  existingManifestPath,
  pubDate = new Date().toISOString(),
}) {
  const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
  const tauriConf = JSON.parse(readFileSync(tauriConfPath, 'utf8'));
  const pubkey = tauriConf?.plugins?.updater?.pubkey;
  if (!pubkey) throw new Error('tauri.conf.json 缺少 plugins.updater.pubkey');

  const { version, tag, repository, notes = '', event, platform = 'macos' } = meta;
  if (!['push', 'workflow_dispatch'].includes(event) ||
      (event === 'workflow_dispatch' && !['windows', 'macos'].includes(platform))) {
    throw new Error('发布事件或补包平台无效');
  }
  const includeWindows = event === 'push' || platform === 'windows';
  const includeMacos = event === 'push' || platform === 'macos';

  const readAndVerify = (filename) => {
    const fileBytes = readFileSync(join(bundleDir, filename));
    const signature = readFileSync(join(bundleDir, `${filename}.sig`), 'utf8').trim();
    verifyMinisignSignature(fileBytes, signature, pubkey, version);
    return { filename, signature };
  };

  const windows = includeWindows ? readAndVerify(`TuneFree_${version}_x64-setup.exe`) : undefined;
  const macos = includeMacos ? readAndVerify(`TuneFree_${version}_universal.app.tar.gz`) : undefined;

  const existingManifest = existingManifestPath
    ? JSON.parse(readFileSync(existingManifestPath, 'utf8'))
    : undefined;

  const manifest = buildUpdaterManifest({
    version,
    tag,
    repository,
    notes,
    pubDate,
    windows,
    macos,
    existingManifest,
    requireExistingWindows: !includeWindows,
    requireExistingMacos: !includeMacos,
  });

  writeFileSync(outPath, `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

const parseCliArgs = (argv) => {
  const args = {};
  for (let index = 0; index < argv.length; index++) {
    const token = argv[index];
    if (token.startsWith('--')) {
      const value = argv[index + 1];
      if (!value || value.startsWith('--')) throw new Error(`参数 ${token} 缺少取值`);
      args[token.slice(2)] = value;
      index += 1;
    }
  }
  return args;
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseCliArgs(process.argv.slice(2));
  if (args['prepare-signer-cli']) {
    const version = writeIsolatedTauriCliLockfile(
      args.lockfile ?? 'package-lock.json',
      args['prepare-signer-cli'],
    );
    console.log(`已生成隔离签名 CLI 锁文件（@tauri-apps/cli@${version}）`);
  } else {
    const manifest = generateUpdaterManifestFromFiles({
      bundleDir: args['bundle-dir'],
      metaPath: args.meta,
      tauriConfPath: args['tauri-conf'] ?? 'src-tauri/tauri.conf.json',
      outPath: args.out,
      existingManifestPath: args['existing-manifest'],
    });
    console.log(
      `已校验签名并生成 ${args.out}（v${manifest.version}，平台：${Object.keys(manifest.platforms).join(', ')}）`,
    );
  }
}
