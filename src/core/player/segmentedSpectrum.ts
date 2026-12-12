import type { PreparedPlaybackMedia } from '../services/playbackMedia';

export function followSpectrum(
  media: HTMLAudioElement, context: AudioContext, analyser: AnalyserNode,
  segments: NonNullable<PreparedPlaybackMedia['spectrum']>,
) {
  let active: AbortController | undefined;
  const stop = () => {
    active?.abort();
    active = undefined;
  };

  const schedule = async (signal: AbortSignal) => {
    const nodes = new Set<AudioBufferSourceNode>();
    const rate = media.playbackRate;
    let next = 0;
    signal.addEventListener('abort', () => nodes.forEach(node => node.stop()), { once: true });
    for await (const { timestamp, data } of segments(media.currentTime, signal)) {
      if (signal.aborted) return;
      const buffer = await context.decodeAudioData(data);
      if (signal.aborted) return;
      const now = context.currentTime;
      const target = now + (timestamp - media.currentTime) / rate;
      const start = next > now && Math.abs(next - target) < 0.05 ? next : target;
      next = start + buffer.duration / rate;
      if (next <= now) continue;
      const node = context.createBufferSource();
      node.buffer = buffer;
      node.playbackRate.value = rate;
      node.connect(analyser);
      node.onended = () => nodes.delete(node);
      node.start(Math.max(now, start), Math.max(0, now - start) * rate);
      nodes.add(node);
      await new Promise<void>(resolve => {
        const finish = () => {
          window.clearTimeout(timer);
          signal.removeEventListener('abort', finish);
          resolve();
        };
        const timer = window.setTimeout(finish, (next - now - 0.3) * 1000);
        signal.addEventListener('abort', finish, { once: true });
      });
    }
  };

  const resume = () => {
    if (active || media.paused || media.seeking || media.ended || media.readyState < 3) return;
    active = new AbortController();
    const { signal } = active;
    void schedule(signal).catch(error => {
      if (!signal.aborted) console.warn('频谱分析失败，保留原生音频输出', error);
    });
  };
  const reset = () => { stop(); resume(); };
  const listeners = { playing: resume, seeked: resume, ratechange: reset, pause: stop, seeking: stop, waiting: stop, ended: stop };
  for (const [type, handler] of Object.entries(listeners)) media.addEventListener(type, handler);
  resume();
  return () => {
    stop();
    for (const [type, handler] of Object.entries(listeners)) media.removeEventListener(type, handler);
  };
}
