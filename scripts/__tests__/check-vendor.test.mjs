// @vitest-environment node
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { hashVendorFile, verifyAllVendors, verifyVendorDir } from '../check-vendor.mjs';

const tempDirs = [];
const createTempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'tunefree-vendor-test-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop(), { recursive: true, force: true });
  }
});

describe('第三方内联源码完整性门禁', () => {
  it('校验真实 vendor/bloub 目录全部 14 个文件哈希通过', () => {
    const results = verifyAllVendors();
    expect(results).toEqual([{ name: 'bloub', version: '0.1.1', count: 14 }]);
  });

  it('Windows CRLF 检出与 LF 内容计算得到一致的 SHA-256，二进制 NUL 文件保持原字节', () => {
    const lf = Buffer.from('line1\nline2\n', 'utf8');
    const crlf = Buffer.from('line1\r\nline2\r\n', 'utf8');
    expect(hashVendorFile(crlf)).toBe(hashVendorFile(lf));

    const binA = Buffer.from([0x00, 0x0d, 0x0a, 0x01]);
    const binB = Buffer.from([0x00, 0x0a, 0x01]);
    expect(hashVendorFile(binA)).not.toBe(hashVendorFile(binB));
  });

  it('文件被篡改、缺失或出现未登记文件时拒绝通过', () => {
    const root = createTempDir();
    const pkg = join(root, 'demo');
    mkdirSync(join(pkg, 'src'), { recursive: true });
    const body = 'export const ok = true;\n';
    writeFileSync(join(pkg, 'src/index.ts'), body);
    const manifestPath = join(pkg, 'source.json');
    const validHash = hashVendorFile(Buffer.from(body));
    writeFileSync(manifestPath, JSON.stringify({ version: '1.0.0', files: { 'src/index.ts': validHash } }));

    expect(verifyVendorDir(pkg)).toEqual({ name: 'demo', version: '1.0.0', count: 1 });

    // 内容被篡改
    writeFileSync(join(pkg, 'src/index.ts'), 'export const ok = false;\n');
    expect(() => verifyVendorDir(pkg)).toThrow(/哈希不匹配/);

    // 恢复文件后新增未登记文件
    writeFileSync(join(pkg, 'src/index.ts'), body);
    writeFileSync(join(pkg, 'src/extra.ts'), 'export {};\n');
    expect(() => verifyVendorDir(pkg)).toThrow(/未登记文件：src\/extra\.ts/);

    // 登记缺失文件
    rmSync(join(pkg, 'src/extra.ts'));
    writeFileSync(manifestPath, JSON.stringify({
      version: '1.0.0',
      files: { 'src/index.ts': validHash, 'src/missing.ts': validHash },
    }));
    expect(() => verifyVendorDir(pkg)).toThrow(/缺少文件：src\/missing\.ts/);
  });

  it('拒绝畸形清单、非法路径、无效哈希、符号链接与空 vendor 目录', () => {
    const root = createTempDir();
    expect(() => verifyAllVendors(root)).toThrow(/未找到任何第三方源码目录/);

    const pkg = join(root, 'bad');
    mkdirSync(pkg, { recursive: true });
    expect(() => verifyVendorDir(pkg)).toThrow(/无法读取第三方源码清单/);

    writeFileSync(join(pkg, 'source.json'), JSON.stringify({ version: '1.0.0' }));
    expect(() => verifyVendorDir(pkg)).toThrow(/缺少 files 哈希映射/);

    writeFileSync(join(pkg, 'source.json'), JSON.stringify({ version: '1.0.0', files: {} }));
    expect(() => verifyVendorDir(pkg)).toThrow(/files 为空/);

    writeFileSync(join(pkg, 'a.txt'), 'hi\n');
    writeFileSync(join(pkg, 'source.json'), JSON.stringify({
      version: '1.0.0',
      files: { '../escape.txt': 'a'.repeat(64), 'a.txt': 'not-a-sha256' },
    }));
    expect(() => verifyVendorDir(pkg)).toThrow(/非法文件路径[\s\S]*SHA-256 格式无效/);

    symlinkSync(join(pkg, 'a.txt'), join(pkg, 'link.txt'));
    expect(() => verifyVendorDir(pkg)).toThrow(/不允许符号链接/);
  });
});
