// @vitest-environment node
import * as fc from 'fast-check';
import { expect, it } from 'vitest';
import { propertyConfig } from '../../src/core/__tests__/propertyConfig';
import { shouldMakeLatest, verifyReleaseAssets } from '../publish-release.mjs';
import { buildUpdaterManifest } from '../build-updater-manifest.mjs';

const version = fc.tuple(...Array.from({ length: 3 }, () => fc.integer({ min: 0, max: 999999 })));
const tag = parts => `v${parts.join('.')}`;
const rank = parts => parts.reduce((sum, part) => sum * 1000000n + BigInt(part), 0n);

it('latest selection follows numerical version order regardless of release completion order', () => {
  fc.assert(fc.property(version, fc.array(fc.record({ parts: version, draft: fc.boolean(), prerelease: fc.boolean() }),
    { maxLength: 30 }), (current, releases) => {
    const entries = releases.map(item => ({ ...item, tag_name: tag(item.parts) }));
    const expected = releases.every(item => item.draft || item.prerelease || rank(item.parts) <= rank(current));
    expect(shouldMakeLatest(tag(current), entries)).toBe(expected);
    expect(shouldMakeLatest(tag(current), entries.toReversed())).toBe(expected);
  }), propertyConfig);
});

it('republishing one platform preserves the other platform and is idempotent', () => {
  fc.assert(fc.property(version, fc.boolean(), fc.string({ maxLength: 50 }),
    (parts, windowsOnly, notes) => {
      const value = parts.join('.');
      const windows = { filename: `TuneFree_${value}_x64-setup.exe`, signature: 'windows-signature' };
      const macos = { filename: `TuneFree_${value}_universal.app.tar.gz`, signature: 'macos-signature' };
      const args = { version: value, windows, macos, notes, pubDate: '2026-12-06T00:00:00Z' };
      const original = buildUpdaterManifest(args);
      const before = structuredClone(original);
      const update = windowsOnly ? { windows: { ...windows, signature: 'new-windows' }, requireExistingMacos: true }
        : { macos: { ...macos, signature: 'new-macos' }, requireExistingWindows: true };
      const apply = existingManifest => buildUpdaterManifest({ version: value, pubDate: args.pubDate,
        existingManifest, ...update });
      const result = apply(original);
      for (const [platform, entry] of Object.entries(original.platforms)) {
        const changed = platform.startsWith(windowsOnly ? 'windows-' : 'darwin-');
        if (!changed) expect(result.platforms[platform]).toEqual(entry);
      }
      expect(apply(result)).toEqual(result);
      expect(original).toEqual(before);
      const carApks = rank(parts) >= rank([1, 1, 56])
        ? [`TuneFree-Car-${value}-armeabi-v7a.apk`, `TuneFree-Car-${value}-arm64-v8a.apk`] : [];
      const assets = [windows.filename, `${windows.filename}.sig`, `TuneFree_${value}_universal.dmg`,
        macos.filename, `${macos.filename}.sig`, 'latest.json', ...carApks].map((name, id) => ({ name, size: 1,
        url: `https://api.github.com/repos/alanbulan/TuneFree/releases/assets/${id}`,
        browser_download_url: `https://github.com/alanbulan/TuneFree/releases/download/${tag(parts)}/${name}` }));
      expect(() => verifyReleaseAssets(tag(parts), assets, result)).not.toThrow();
      for (let index = 0; index < assets.length; index += 1) {
        expect(() => verifyReleaseAssets(tag(parts), assets.filter((_, i) => i !== index), result)).toThrow();
      }
    }), propertyConfig);
});
