import { groupTimedLines, joinTrackValues, pushUnique } from './documentParser';
import { KARAOKE_TEXT_MATCH_TOLERANCE_SECONDS } from './types';
import type {
  ExtensionTrack, LyricTrackType, ParsedLyric, ParsedLyricWord,
  RawLyricLine, TimedLineGroup,
} from './types';

const normalizeComparableLyricText = (value: string): string => value
  .normalize('NFKC').toLocaleLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '').trim();
type KaraokeWordSpan = {
  wordIndex: number; wordEndIndex: number; textStart: number; textEnd: number; start: number;
};
const getBoundedEditDistance = (left: string, right: string, maxDistance: number): number => {
  const leftChars = Array.from(left);
  const rightChars = Array.from(right);
  if (Math.abs(leftChars.length - rightChars.length) > maxDistance) return maxDistance + 1;
  let previous = rightChars.map((_, index) => index + 1);
  previous.unshift(0);
  for (let leftIndex = 1; leftIndex <= leftChars.length; leftIndex += 1) {
    const current = [leftIndex];
    let rowMinimum = leftIndex;
    for (let rightIndex = 1; rightIndex <= rightChars.length; rightIndex += 1) {
      const cost = leftChars[leftIndex - 1] === rightChars[rightIndex - 1] ? 0 : 1;
      // previous 长度恒为 rightChars.length + 1，current 在 push 前长度为 rightIndex。
      const distance = Math.min(previous[rightIndex]! + 1, current[rightIndex - 1]! + 1,
        previous[rightIndex - 1]! + cost);
      current.push(distance);
      rowMinimum = Math.min(rowMinimum, distance);
    }
    if (rowMinimum > maxDistance) return maxDistance + 1;
    previous = current;
  }
  return previous[rightChars.length]!;
};

const getMainTexts = (row: ParsedLyric): string[] =>
  row.mainTexts?.length ? row.mainTexts : row.text.split('\n').filter(Boolean);
const filterExtensionValues = (row: ParsedLyric, values: string[]): string[] => {
  const mainTexts = getMainTexts(row);
  return values.filter((text) => text.trim() && text.trim() !== '//' && !mainTexts.includes(text));
};
const setRowTrack = (
  row: ParsedLyric,
  type: Exclude<LyricTrackType, 'main'>,
  values: string[],
  words?: ParsedLyricWord[],
): void => {
  if (type === 'karaoke') {
    const firstWord = words?.[0];
    if (firstWord) {
      row.words = words;
      if (Number.isFinite(firstWord.start)) row.karaokeTime = firstWord.start;
    }
    return;
  }
  const filtered = filterExtensionValues(row, values);
  if (filtered.length === 0) return;
  if (type === 'translation') {
    const next = [...(row.translations || [])];
    filtered.forEach((text) => pushUnique(next, text));
    row.translations = next; row.translation = joinTrackValues(next);
    if (filtered.length === 1 && words?.length) row.translationWords = words;
    return;
  }
  if (type === 'romanization') {
    const existing = row.romanization ? row.romanization.split('\n') : [];
    filtered.forEach((text) => pushUnique(existing, text));
    row.romanization = joinTrackValues(existing); return;
  }
  const existing = row.pronunciation ? row.pronunciation.split('\n') : [];
  filtered.forEach((text) => pushUnique(existing, text));
  row.pronunciation = joinTrackValues(existing);
};

const attachExactKaraokeText = (
  row: ParsedLyric,
  karaokeText: string,
  karaokeWords: ParsedLyricWord[],
  spanByStart: ReadonlyMap<number, KaraokeWordSpan>,
  spanByEnd: ReadonlyMap<number, KaraokeWordSpan>,
  textCursor: number,
): number | null => {
  const rowText = normalizeComparableLyricText(row.text);
  let matchStart = karaokeText.indexOf(rowText, textCursor);
  while (matchStart >= 0) {
    const matchEnd = matchStart + rowText.length;
    const firstSpan = spanByStart.get(matchStart);
    const lastSpan = spanByEnd.get(matchEnd);
    if (firstSpan && lastSpan && lastSpan.wordIndex >= firstSpan.wordIndex) {
      const words = karaokeWords.slice(firstSpan.wordIndex, lastSpan.wordEndIndex + 1);
      const firstWord = words[0];
      if (firstWord && Number.isFinite(firstWord.start) &&
          Math.abs(firstWord.start - row.time) <= KARAOKE_TEXT_MATCH_TOLERANCE_SECONDS) {
        setRowTrack(row, 'karaoke', [], words);
        return matchEnd;
      }
    }
    matchStart = karaokeText.indexOf(rowText, matchStart + 1);
  }
  return null;
};

const findFuzzyKaraokeMatch = (
  row: ParsedLyric,
  karaokeText: string,
  spans: KaraokeWordSpan[],
  textCursor: number,
): { firstSpan: KaraokeWordSpan; lastSpan: KaraokeWordSpan } | null => {
  const rowText = normalizeComparableLyricText(row.text);
  const rowLength = Array.from(rowText).length;
  if (rowLength < 4) return null;
  const maxDistance = Math.max(1, Math.floor(rowLength * 0.1));
  let best: { firstSpan: KaraokeWordSpan; lastSpan: KaraokeWordSpan; distance: number;
    lengthDiff: number; timeDiff: number } | null = null;
  for (const [firstSpanIndex, firstSpan] of spans.entries()) {
    if (firstSpan.textStart < textCursor) continue;
    const timeDiff = Math.abs(firstSpan.start - row.time);
    if (timeDiff > KARAOKE_TEXT_MATCH_TOLERANCE_SECONDS) continue;
    for (let lastSpanIndex = firstSpanIndex; lastSpanIndex < spans.length; lastSpanIndex += 1) {
      // 内层循环条件 lastSpanIndex < spans.length 保证边界有效。
      const lastSpan = spans[lastSpanIndex]!;
      const candidateText = karaokeText.slice(firstSpan.textStart, lastSpan.textEnd);
      const candidateLength = Array.from(candidateText).length;
      if (candidateLength < rowLength - maxDistance) continue;
      if (candidateLength > rowLength + maxDistance) break;
      const distance = getBoundedEditDistance(rowText, candidateText, maxDistance);
      if (distance > maxDistance) continue;
      const lengthDiff = Math.abs(candidateLength - rowLength);
      if (!best || distance < best.distance ||
          (distance === best.distance && lengthDiff < best.lengthDiff) ||
          (distance === best.distance && lengthDiff === best.lengthDiff && timeDiff < best.timeDiff)) {
        best = { firstSpan, lastSpan, distance, lengthDiff, timeDiff };
      }
    }
  }
  return best;
};

const attachKaraokeTrack = (rows: ParsedLyric[], karaokeLines: RawLyricLine[]): void => {
  const karaokeWords: ParsedLyricWord[] = [];
  const spans: KaraokeWordSpan[] = [];
  let karaokeText = '';
  for (const group of groupTimedLines(karaokeLines)) {
    const groupStart = karaokeWords.length;
    let previousSpan: KaraokeWordSpan | undefined;
    for (const word of group.words || []) {
      const wordIndex = karaokeWords.push(word) - 1;
      const normalizedText = normalizeComparableLyricText(word.text);
      if (!normalizedText) {
        if (previousSpan) previousSpan.wordEndIndex = wordIndex;
        continue;
      }
      const textStart = karaokeText.length;
      karaokeText += normalizedText;
      const firstWordIndex = previousSpan ? wordIndex : groupStart;
      previousSpan = { wordIndex: firstWordIndex, wordEndIndex: wordIndex, textStart,
        textEnd: karaokeText.length, start: karaokeWords[firstWordIndex]!.start };
      spans.push(previousSpan);
    }
  }
  if (!karaokeText || spans.length === 0) return;
  const spanByStart = new Map(spans.map((span) => [span.textStart, span]));
  const spanByEnd = new Map(spans.map((span) => [span.textEnd, span]));
  let textCursor = 0;
  for (const row of rows) {
    if (!normalizeComparableLyricText(row.text)) continue;
    const exactEnd = attachExactKaraokeText(row, karaokeText, karaokeWords, spanByStart, spanByEnd, textCursor);
    if (exactEnd !== null) { textCursor = exactEnd; continue; }
    const best = findFuzzyKaraokeMatch(row, karaokeText, spans, textCursor);
    if (!best) continue;
    const words = karaokeWords.slice(best.firstSpan.wordIndex, best.lastSpan.wordEndIndex + 1);
    setRowTrack(row, 'karaoke', [], words);
    textCursor = best.lastSpan.textEnd;
  }
};

const attachExtensionTrack = (
  entries: Array<{ row: ParsedLyric; group: TimedLineGroup }>,
  track: ExtensionTrack,
): void => {
  const groups = groupTimedLines(track.lines);
  const groupByKey = new Map(groups.map((group) => [group.key, group]));
  const usedKeys = new Set<string>();
  for (const { row, group: primaryGroup } of entries) {
    const exactGroup = groupByKey.get(primaryGroup.key);
    if (!exactGroup) continue;
    setRowTrack(row, track.type, exactGroup.values, exactGroup.words);
    usedKeys.add(exactGroup.key);
  }
  if (usedKeys.size === groups.length) return;
  for (const { row, group: primaryGroup } of entries) {
    let bestGroup: TimedLineGroup | null = null;
    let bestScore = Number.POSITIVE_INFINITY;
    for (const group of groups) {
      if (usedKeys.has(group.key)) continue;
      const timeDiff = Math.abs(group.time - row.time);
      if (timeDiff > track.toleranceSeconds) continue;
      const score = timeDiff + Math.abs(group.order - primaryGroup.order) * 0.02;
      if (score < bestScore) { bestScore = score; bestGroup = group; }
    }
    if (bestGroup) {
      setRowTrack(row, track.type, bestGroup.values, bestGroup.words);
      usedKeys.add(bestGroup.key);
    }
  }
};

export const buildRowsFromPrimaryAndTracks = (
  primaryLines: RawLyricLine[],
  tracks: ExtensionTrack[] = [],
): ParsedLyric[] => {
  const primaryGroups = groupTimedLines(primaryLines);
  if (primaryGroups.length === 0) {
    const fallbackTrack = tracks.find((track) => track.lines.length > 0);
    if (!fallbackTrack) return [];
    return groupTimedLines(fallbackTrack.lines).map((group) => ({
      time: group.time, text: joinTrackValues(group.values),
      mainTexts: group.values.length > 1 ? group.values : undefined, words: group.words,
    }));
  }
  const entries = primaryGroups.map((group) => ({
    group,
    row: { time: group.time,
      text: joinTrackValues(group.values), mainTexts: group.values.length > 1 ? group.values : undefined,
      words: group.words } satisfies ParsedLyric,
  }));
  const rows = entries.map((entry) => entry.row);
  const karaokeTrack = tracks.find((track) => track.type === 'karaoke');
  if (karaokeTrack) attachKaraokeTrack(rows, karaokeTrack.lines);
  for (const track of tracks) {
    if (track.type !== 'karaoke') attachExtensionTrack(entries, track);
  }
  return rows.sort((a, b) => a.time - b.time);
};
export const buildPlainRows = (plainLines: string[]): ParsedLyric[] =>
  plainLines.slice(0, 300).map((text) => ({ time: 0, text, untimed: true }));
export const inferLegacyAutoTrackType = (
  autoTrackIndex: number,
): Exclude<LyricTrackType, 'main'> => autoTrackIndex === 2 ? 'romanization' : 'translation';
