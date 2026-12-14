import type { Song } from '../../../core/types';

const normalize = (value: string | undefined) => (value || '').normalize('NFKC').toLowerCase()
  .replace(/[\s\p{P}\p{S}]+/gu, '');

const artists = (value: string) => (value || '').split(/[,&，、/\\|;；]+|\s+(?:and|feat\.?|ft\.?)\s+/i)
  .map(normalize).filter(Boolean);

const versionMarkers = /\b(?:live|remix|instrumental|acoustic|demo|cover|karaoke)\b|现场|混音|伴奏|纯音乐|翻唱|卡拉ok/gi;
const versions = (value: string) => [...new Set(value.toLowerCase().match(versionMarkers))].sort().join(' ');

export function scoreDownloadMatch(local: Song, candidate: Song): { score: number; confident: boolean } | null {
  const name = normalize(local.name);
  if (!name || name !== normalize(candidate.name)) return null;
  if (local.album && candidate.album && versions(local.album) !== versions(candidate.album)) return null;

  const wantedArtists = artists(local.artist);
  const actualArtists = artists(candidate.artist);
  if (!wantedArtists.length || !actualArtists.some((artist) => wantedArtists.includes(artist))) return null;

  const leftAlbum = normalize(local.album);
  const rightAlbum = normalize(candidate.album);
  const albumMatch = Boolean(leftAlbum && rightAlbum &&
    (leftAlbum === rightAlbum || leftAlbum.includes(rightAlbum) || rightAlbum.includes(leftAlbum)));
  let durationMatch = false;
  if (local.durationSeconds && candidate.durationSeconds) {
    if (Math.abs(local.durationSeconds - candidate.durationSeconds) > 3) return null;
    durationMatch = true;
  }
  const score = 60 + (albumMatch ? 15 : 0) + (durationMatch ? 25 : 0);
  return { score, confident: albumMatch && durationMatch };
}
