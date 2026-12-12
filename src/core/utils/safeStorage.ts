type StorageLike = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

type Validator<T> = (value: unknown) => T | null;

export const STORAGE_FULL_MESSAGE = '本地存储已满，部分更改未能保存';

type StorageFailureListener = (message: string) => void;
const storageFailureListeners = new Set<StorageFailureListener>();
let storageFailureNotified = false;

/** 通知界面层存储写入失败；同一会话内仅提示一次，避免队列或状态写入反复刷屏。 */
export const notifyStorageWriteFailure = (): void => {
  if (storageFailureNotified || storageFailureListeners.size === 0) return;
  storageFailureNotified = true;
  for (const listener of storageFailureListeners) {
    listener(STORAGE_FULL_MESSAGE);
  }
};

export const subscribeStorageWriteFailure = (
  listener: StorageFailureListener,
): (() => void) => {
  storageFailureListeners.add(listener);
  return () => {
    storageFailureListeners.delete(listener);
  };
};

/** 重置本次会话的存储已满提示状态（供测试隔离使用）。 */
export const resetStorageWriteFailureNotice = (): void => {
  storageFailureNotified = false;
};

const getStorage = (storage?: StorageLike): StorageLike | null => {
  if (storage) return storage;
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage;
  } catch {
    return null;
  }
};

// 损坏数据备份后移除原键，避免每次启动反复解析和重复备份。
export const backupCorruptStorage = (
  key: string,
  rawValue: string,
  storage?: StorageLike,
): boolean => {
  const target = getStorage(storage);
  if (!target) return false;
  try {
    target.setItem(`${key}_corrupt_${Date.now()}`, rawValue);
    if (target.getItem(key) !== rawValue) return false;
    target.removeItem(key);
    return true;
  } catch {
    return false;
  }
};

export const safeGetItem = (
  key: string,
  fallback: string | null = null,
  storage?: StorageLike,
): string | null => {
  const target = getStorage(storage);
  if (!target) return fallback;
  try {
    return target.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
};

export const safeSetItem = (
  key: string,
  value: string,
  storage?: StorageLike,
): boolean => {
  const target = getStorage(storage);
  if (!target) return false;
  try {
    target.setItem(key, value);
    return true;
  } catch (error) {
    console.warn(`[safeStorage] Failed to write ${key}:`, error);
    notifyStorageWriteFailure();
    return false;
  }
};

export const safeRemoveItem = (key: string, storage?: StorageLike): boolean => {
  const target = getStorage(storage);
  if (!target) return false;
  try {
    target.removeItem(key);
    return true;
  } catch (error) {
    console.warn(`[safeStorage] Failed to remove ${key}:`, error);
    return false;
  }
};

export const safeGetJson = <T>(
  key: string,
  fallback: T,
  validate?: Validator<T>,
  options: { backupCorrupt?: boolean; storage?: StorageLike } = {},
): T => {
  const rawValue = safeGetItem(key, null, options.storage);
  if (!rawValue) return fallback;

  try {
    const parsed = JSON.parse(rawValue) as unknown;
    if (!validate) return parsed as T;
    const normalized = validate(parsed);
    if (normalized !== null) return normalized;
  } catch {
    /* backed up below */
  }

  if (options.backupCorrupt) {
    backupCorruptStorage(key, rawValue, options.storage);
  }
  return fallback;
};

export const safeSetJson = (
  key: string,
  value: unknown,
  storage?: StorageLike,
): boolean => {
  try {
    return safeSetItem(key, JSON.stringify(value), storage);
  } catch (error) {
    console.warn(`[safeStorage] Failed to serialize ${key}:`, error);
    return false;
  }
};
