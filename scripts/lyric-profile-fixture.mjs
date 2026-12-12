export function profileLyrics(mode) {
  return Array.from({ length: 100 }, (_, index) => {
    const seconds = index * 2;
    const start = seconds * 1000;
    const time = [Math.floor(seconds / 60), seconds % 60].map((value) => String(value).padStart(2, '0')).join(':');
    return mode === 'line' ? `[${time}]歌词测试第${index + 1}行`
      : `[${start},2000](${start},600,0)歌词(${start + 600},600,0)测试(${start + 1200},800,0)第${index + 1}行`;
  }).join('\n');
}

export function validateLyricSample({ mode, ticks, durationMs, lines, activeWords, progressChanges }) {
  if (ticks.length < 2 || ticks[0] > 1000 || durationMs - ticks.at(-1) > 1000
    || ticks.some((time, index) => index > 0 && (time <= ticks[index - 1] || time - ticks[index - 1] > 1000))) {
    throw new Error('缺少持续播放心跳');
  }
  if (lines.length < 2 || lines[0] !== 61 || lines.some((line, index) => line !== 61 + index)) {
    throw new Error('未观察到连续跨行');
  }
  if (mode === 'karaoke' && (activeWords < 2 || progressChanges < 2)) {
    throw new Error('未观察到逐字高亮推进');
  }
}
