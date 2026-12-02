import type { AudioQuality } from '../types';

/** Numeric fields may use kbps or bits per second. Only GD uses 740/999 as tier IDs. */
export const readReportedQuality = (result: unknown, gdStudio = false): AudioQuality | undefined => {
  if (!result || typeof result !== 'object') return undefined;
  const data = result as Record<string, unknown>;
  for (const raw of [data.quality, data.br, data.bitrate]) {
    if (typeof raw !== 'string' && typeof raw !== 'number') continue;
    const value = String(raw).trim().toLowerCase();
    switch (value) {
      case '128': case '128000': case '128k': return '128k';
      case '320': case '320000': case '320k': return '320k';
      case 'flac': return 'flac';
      case 'flac24bit': case 'hi-res': return 'flac24bit';
    }
    if (gdStudio && value === '740') return 'flac';
    if (gdStudio && value === '999') return 'flac24bit';
  }
  return undefined;
};
