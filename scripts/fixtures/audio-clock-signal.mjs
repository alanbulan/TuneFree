/** Public, deterministic synthetic audio. No song or downloaded media is distributed. */
export const sampleRate = 44100;
export const duration = 12;
export function clockSignal() {
  const pcm = new Int16Array(sampleRate * duration);
  for (let i = 0; i < pcm.length; i++) {
    const t = i / sampleRate;
    const amplitude = t < 2 ? 0.001 : t < 5 ? 0.35 : t < 8 ? 0.04 : 0.2;
    pcm[i] = Math.round(32767 * amplitude * Math.sin(2 * Math.PI * (173 * t + 13 * t * t)));
  }
  return pcm;
}
