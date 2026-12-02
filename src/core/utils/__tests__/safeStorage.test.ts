import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  STORAGE_FULL_MESSAGE,
  backupCorruptStorage,
  resetStorageWriteFailureNotice,
  safeGetItem,
  safeGetJson,
  safeRemoveItem,
  safeSetItem,
  safeSetJson,
  subscribeStorageWriteFailure,
} from '../safeStorage';
import { readCachedDownloadDir, writeCachedDownloadDir } from '../../../desktop/utils/downloadDirCache';

beforeEach(() => { localStorage.clear(); resetStorageWriteFailureNotice(); });
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); resetStorageWriteFailureNotice(); });

describe('安全存储', () => {
  it('文本与 JSON 往返，损坏输入备份后移除原键避免重复备份', () => {
    expect(safeGetItem('missing', 'fallback')).toBe('fallback');
    expect(safeSetItem('text', 'hello')).toBe(true); expect(safeGetItem('text')).toBe('hello');
    expect(safeSetJson('json', { value: 2 })).toBe(true); expect(safeGetJson('json', {})).toEqual({ value: 2 });
    expect(safeGetJson('json', 0, (value) => typeof value === 'object' ? 2 : null)).toBe(2);
    expect(safeGetJson('json', 'fallback', () => null)).toBe('fallback');
    expect(safeGetJson('missing', [])).toEqual([]);
    safeSetItem('broken', '{'); const now = vi.spyOn(Date, 'now').mockReturnValue(123);
    expect(safeGetJson('broken', null, undefined, { backupCorrupt: true })).toBeNull();
    expect(safeGetItem('broken_corrupt_123')).toBe('{'); expect(safeGetItem('broken')).toBeNull();
    // 再次读取同一键不会再次生成损坏备份。
    now.mockReturnValue(456);
    expect(safeGetJson('broken', null, undefined, { backupCorrupt: true })).toBeNull();
    expect(safeGetItem('broken_corrupt_456')).toBeNull();
    expect(safeRemoveItem('text')).toBe(true); expect(safeGetItem('text')).toBeNull();
    safeSetItem('manual', 'bad');
    backupCorruptStorage('manual', 'bad');
    expect(safeGetItem('manual_corrupt_456')).toBe('bad');
    expect(safeGetItem('manual')).toBeNull();
  });

  it('备份写入失败时保留原键，写入失败通知同一会话内只触发一次', () => {
    const removeItem = vi.fn();
    const failingBackupStorage = {
      getItem: () => '{',
      setItem: () => { throw new DOMException('quota', 'QuotaExceededError'); },
      removeItem,
    };
    backupCorruptStorage('broken', '{', failingBackupStorage);
    expect(removeItem).not.toHaveBeenCalled();

    const listener = vi.fn();
    const unsubscribe = subscribeStorageWriteFailure(listener);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(safeSetItem('a', '1', failingBackupStorage)).toBe(false);
    expect(safeSetItem('b', '2', failingBackupStorage)).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(STORAGE_FULL_MESSAGE);
    resetStorageWriteFailureNotice();
    unsubscribe();
    expect(safeSetItem('c', '3', failingBackupStorage)).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('明确的存储读写失败和循环 JSON 返回失败，不产生未处理异常', () => {
    const error = () => { throw new Error('storage unavailable'); };
    const storage = { getItem: error, setItem: error, removeItem: error };
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(safeGetItem('key', 'fallback', storage)).toBe('fallback');
    expect(safeSetItem('key', 'value', storage)).toBe(false); expect(safeRemoveItem('key', storage)).toBe(false);
    backupCorruptStorage('key', 'bad', storage);
    const circular: { self?: unknown } = {}; circular.self = circular;
    expect(safeSetJson('key', circular, storage)).toBe(false); expect(warning).toHaveBeenCalledTimes(3);
    vi.stubGlobal('localStorage', storage);
    expect(readCachedDownloadDir()).toBeNull(); expect(() => writeCachedDownloadDir('C:/Music')).not.toThrow();
  });

  it('不存在浏览器或被浏览器拒绝访问存储时，返回调用方指定的初始值', () => {
    vi.stubGlobal('window', undefined);
    expect(safeGetItem('key')).toBeNull(); expect(safeSetItem('key', 'value')).toBe(false);
    expect(safeRemoveItem('key')).toBe(false); expect(() => backupCorruptStorage('key', 'bad')).not.toThrow();
    vi.unstubAllGlobals();
    vi.spyOn(window, 'localStorage', 'get').mockImplementation(() => { throw new Error('denied'); });
    expect(safeGetItem('key', 'initial')).toBe('initial');
  });
});
