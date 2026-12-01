/** 从实际频谱里的低频起音提取脉冲，持续低音和静音不会重复触发。 */
export function createBloubBeatReader(analyser: AnalyserNode) {
  const binWidth = analyser.context.sampleRate / analyser.fftSize;
  const firstBin = Math.max(1, Math.ceil(38 / binWidth));
  const lastBin = Math.min(analyser.frequencyBinCount - 1, Math.floor(185 / binWidth));
  const spectrum = new Float32Array(lastBin + 1);
  let baseline = 0;
  let previous = 0;
  let lastBeat = -Infinity;

  return (clock: number, elapsed: number): number => {
    if (analyser.context.state !== 'running' || firstBin > lastBin) return 0;
    analyser.getFloatFrequencyData(spectrum);
    let amplitude = 0;
    for (let index = firstBin; index <= lastBin; index++) {
      amplitude += 10 ** (spectrum[index] / 20);
    }
    const level = amplitude / (lastBin - firstBin + 1);
    const onset = level - baseline;
    const rise = level - previous;
    previous = level;
    baseline += onset * (1 - Math.exp(-elapsed / 0.32));
    const threshold = Math.max(0.002, baseline * 0.35);
    if (onset < threshold || rise < threshold * 0.15 || clock - lastBeat < 0.18) return 0;
    lastBeat = clock;
    return Math.min(1, 0.55 + (onset / threshold) * 0.15);
  };
}
