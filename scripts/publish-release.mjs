import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { buildReleaseDownloadUrl } from './build-updater-manifest.mjs';

const stableVersion = (tag) => /^v(\d+)\.(\d+)\.(\d+)$/.exec(tag)?.slice(1).map(BigInt);

function isNewer(left, right) {
  for (let index = 0; index < 3; index++) {
    if (left[index] !== right[index]) return left[index] > right[index];
  }
  return false;
}

/** 发布完成顺序不保证版本递增；旧标签只能公开，不能覆盖更高版本的 latest。 */
export function shouldMakeLatest(tag, releases) {
  const current = stableVersion(tag);
  if (!current) throw new Error(`不支持的正式版本标签：${tag}`);
  return !releases.some((release) => {
    if (release.draft || release.prerelease) return false;
    const version = stableVersion(release.tag_name);
    return version && isNewer(version, current);
  });
}

/** 旧版补包只核对桌面资产。自 v1.1.56 起，缺任一车机架构均不能公开。 */
export function releaseAssetNames(version) {
  const parts = stableVersion(`v${version}`);
  if (!parts) throw new Error(`不支持的正式版本号：${version}`);
  const installer = `TuneFree_${version}_x64-setup.exe`;
  const macUpdater = `TuneFree_${version}_universal.app.tar.gz`;
  const names = [installer, `${installer}.sig`, `TuneFree_${version}_universal.dmg`,
    macUpdater, `${macUpdater}.sig`, 'latest.json'];
  if (!isNewer([1n, 1n, 56n], parts)) {
    names.push(`TuneFree-Car-${version}-armeabi-v7a.apk`, `TuneFree-Car-${version}-arm64-v8a.apk`);
  }
  return names;
}

export function verifyReleaseAssets(tag, assets, manifest, draftRepository) {
  const version = tag.slice(1);
  for (const name of releaseAssetNames(version)) {
    if (!assets.some((asset) => asset.name === name && asset.size > 0)) {
      throw new Error(`发布资产缺失或为空：${name}`);
    }
  }
  if (manifest.version !== version) throw new Error('更新清单版本与标签不一致');
  const installer = `TuneFree_${version}_x64-setup.exe`;
  const macUpdater = `TuneFree_${version}_universal.app.tar.gz`;
  for (const [platform, name] of Object.entries({
    'windows-x86_64': installer, 'darwin-aarch64': macUpdater, 'darwin-x86_64': macUpdater,
  })) {
    const entry = manifest.platforms?.[platform];
    const asset = assets.find((item) => item.name === name);
    // 草稿附件的 browser_download_url 含 GitHub 临时标签，公开后才使用正式标签。
    const downloadUrl = draftRepository
      ? buildReleaseDownloadUrl(draftRepository, tag, name)
      : asset.browser_download_url;
    if (!entry?.signature?.trim() || !entry.url ||
        ![asset.url, downloadUrl].includes(entry.url)) {
      throw new Error(`更新平台缺失或指向错误资产：${platform}`);
    }
  }
}

export function completeRelease({ publish = false, allowPublished = false } = {}) {
  const { GITHUB_REPOSITORY: repository } = process.env;
  const tag = process.env.RELEASE_TAG || process.env.GITHUB_REF_NAME;
  if (!repository || !tag) throw new Error('缺少 GitHub 仓库或标签');
  const api = (args, input) => execFileSync('gh', ['api', ...args], { encoding: 'utf8', input });
  const releases = JSON.parse(api(['--paginate', '--slurp', `repos/${repository}/releases?per_page=100`])).flat();
  const release = releases.find((item) => item.tag_name === tag && (item.draft || allowPublished));
  if (!release) throw new Error(`未找到待发布草稿：${tag}`);
  const manifestAsset = release.assets.find((asset) => asset.name === 'latest.json' && asset.size > 0);
  if (!manifestAsset) throw new Error('发布资产缺失或为空：latest.json');
  const manifest = JSON.parse(api([`repos/${repository}/releases/assets/${manifestAsset.id}`,
    '-H', 'Accept: application/octet-stream']));
  verifyReleaseAssets(tag, release.assets, manifest, release.draft ? repository : undefined);
  const makeLatest = shouldMakeLatest(tag, releases);
  if (!release.draft) {
    console.log(`已校验 ${tag} 的发布资产和更新清单，保留当前公开状态。`);
    return;
  }
  if (!publish) {
    console.log(`已校验 ${tag} 的安装包、签名和更新清单；Release 保持草稿，等待手动发布。`);
    return;
  }
  api([`repos/${repository}/releases/${release.id}`, '--method', 'PATCH', '--input', '-'],
    JSON.stringify({ draft: false, prerelease: false, make_latest: String(makeLatest) }));
  console.log(`已发布 ${tag}；${makeLatest ? '更新 latest' : '保留已发布的更高版本为 latest'}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  completeRelease({ publish: process.argv.includes('--publish'),
    allowPublished: process.argv.includes('--allow-published') });
}
