#!/usr/bin/env node
/**
 * 第三方内联源码完整性门禁：逐文件比对 vendor/<name>/source.json 记录的 SHA-256。
 * 由 `npm run architecture:check` 调用。
 */

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { basename, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DEFAULT_VENDOR_ROOT = fileURLToPath(new URL('../vendor', import.meta.url));
const SHA256_HEX = /^[0-9a-f]{64}$/;

const toPosix = (value) => value.split('\\').join('/');

/**
 * 统一将文本文件的 CRLF 归一化为 LF 再计算 SHA-256，
 * 避免 Windows 检出（core.autocrlf=true）与 Git 仓库内 LF 字节不一致。
 */
export function hashVendorFile(buffer) {
  let content = buffer;
  if (!buffer.includes(0)) {
    const normalized = [];
    for (let index = 0; index < buffer.length; index++) {
      if (buffer[index] === 0x0d && buffer[index + 1] === 0x0a) continue;
      normalized.push(buffer[index]);
    }
    if (normalized.length !== buffer.length) {
      content = Buffer.from(normalized);
    }
  }
  return createHash('sha256').update(content).digest('hex');
}

export function collectVendorFiles(vendorDir, currentDir = vendorDir) {
  const entries = readdirSync(currentDir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const fullPath = join(currentDir, entry.name);
    const relPath = toPosix(relative(vendorDir, fullPath));
    if (entry.isSymbolicLink()) {
      throw new Error(`第三方源码目录不允许符号链接：${relPath}`);
    }
    if (entry.isDirectory()) {
      files.push(...collectVendorFiles(vendorDir, fullPath));
    } else if (entry.isFile() && relPath !== 'source.json') {
      files.push(relPath);
    }
  }
  return files.sort();
}

const isSafeRelativePath = (relPath) =>
  Boolean(relPath) &&
  relPath !== 'source.json' &&
  !relPath.startsWith('/') &&
  !relPath.includes('\\') &&
  !relPath.split('/').some((segment) => segment === '' || segment === '.' || segment === '..');

export function verifyVendorDir(vendorDir) {
  const name = basename(vendorDir);
  const manifestPath = join(vendorDir, 'source.json');
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    throw new Error(`无法读取第三方源码清单 ${name}/source.json：${error.message}`, { cause: error });
  }

  if (!manifest?.files || typeof manifest.files !== 'object' || Array.isArray(manifest.files)) {
    throw new Error(`第三方源码清单缺少 files 哈希映射：${name}/source.json`);
  }

  const expectedEntries = Object.entries(manifest.files);
  if (expectedEntries.length === 0) {
    throw new Error(`第三方源码清单 files 为空：${name}/source.json`);
  }

  const actualFiles = collectVendorFiles(vendorDir);
  const actualSet = new Set(actualFiles);
  const expectedSet = new Set();
  const violations = [];

  for (const [relPath, expectedHash] of expectedEntries) {
    if (!isSafeRelativePath(relPath)) {
      violations.push(`非法文件路径：${relPath}`);
      continue;
    }
    expectedSet.add(relPath);
    if (typeof expectedHash !== 'string' || !SHA256_HEX.test(expectedHash)) {
      violations.push(`${relPath} 的 SHA-256 格式无效`);
      continue;
    }
    if (!actualSet.has(relPath)) {
      violations.push(`缺少文件：${relPath}`);
      continue;
    }
    const actualHash = hashVendorFile(readFileSync(join(vendorDir, relPath)));
    if (actualHash !== expectedHash) {
      violations.push(`${relPath} 哈希不匹配（期望 ${expectedHash}，实际 ${actualHash}）`);
    }
  }

  for (const relPath of actualFiles) {
    if (!expectedSet.has(relPath)) {
      violations.push(`存在未登记文件：${relPath}`);
    }
  }

  if (violations.length > 0) {
    throw new Error(`第三方源码完整性检查未通过（${name}）：\n  ${violations.join('\n  ')}`);
  }

  return { name, version: String(manifest.version ?? 'unknown'), count: actualFiles.length };
}

export function verifyAllVendors(vendorRoot = DEFAULT_VENDOR_ROOT) {
  const dirs = readdirSync(vendorRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(vendorRoot, entry.name))
    .sort();
  if (dirs.length === 0) {
    throw new Error(`未找到任何第三方源码目录：${vendorRoot}`);
  }
  return dirs.map((dir) => verifyVendorDir(dir));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const results = verifyAllVendors();
  const summary = results.map(({ name, version, count }) => `${name}@${version} (${count} 个文件)`).join('、');
  console.log(`第三方源码校验通过（${summary}）`);
}
