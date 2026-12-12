import { deflate, Inflate } from 'pako';
import type { Song } from '../types';
import { base64ToBytes, bytesToBase64 } from '../utils/base64';
import { isRecord, mapLibraryBackup, readBackupSongs, type LibraryBackup } from './libraryData';

const MAX_SONG_BYTES = 32 * 1024 * 1024;
const blocks = new WeakMap<Song[], { packed: string; bytes: number }>();

function limitBytes(total: number) {
  if (total > MAX_SONG_BYTES) throw new RangeError('曲库超过解压上限');
  return total;
}

export function packLibrary(snapshot: LibraryBackup, base: string): string {
  let total = 0;
  const packedLibrary = mapLibraryBackup(snapshot, (songs, label) => {
    if (!Array.isArray(songs)) throw new TypeError('歌单格式不正确');
    let block = blocks.get(songs);
    if (!block) {
      const source = new TextEncoder().encode(JSON.stringify(readBackupSongs(songs, label, false)));
      limitBytes(total + source.length);
      const packed = deflate(source, { level: 1 });
      block = { packed: bytesToBase64(packed), bytes: source.length };
      blocks.set(songs, block);
    }
    total = limitBytes(total + block.bytes);
    return block.packed;
  });
  return JSON.stringify({ version: 2, base, ...packedLibrary });
}

export function unpackLibrary(text: string) {
  const data: unknown = JSON.parse(text);
  if (!isRecord(data) || data.version !== 2 || typeof data.base !== 'string') throw new TypeError('未知曲库格式');
  let total = 0;
  const snapshot = mapLibraryBackup(data, (packed, label) => {
    if (typeof packed !== 'string') throw new TypeError('压缩歌单格式不正确');
    const input = base64ToBytes(packed);
    const inflater = new Inflate();
    const decoder = new TextDecoder('utf-8', { fatal: true });
    const start = total;
    let json = '';
    inflater.onData = chunk => {
      total = limitBytes(total + chunk.length);
      json += decoder.decode(chunk, { stream: true });
    };
    if (!inflater.push(input, true) || !inflater.ended) throw new Error('压缩歌单不完整');
    const songs = readBackupSongs(JSON.parse(json + decoder.decode()), label);
    blocks.set(songs, { packed, bytes: total - start });
    return songs;
  });
  return { base: data.base, snapshot };
}
