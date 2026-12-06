/** Native output regression. Uses an isolated WKWebView and temporary synthetic PCM. */
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

if (process.platform !== 'darwin') throw new Error('This check requires macOS and Screen Recording permission.');
const root = fileURLToPath(new URL('..', import.meta.url));
const temporary = mkdtempSync(join(tmpdir(), 'tunefree-audio-clock-'));
const output = join(temporary, 'capture.jsonl');
let passed = false;
const server = await createServer({ root, publicDir: join(root, 'scripts/fixtures'), logLevel: 'error',
  server: { host: '127.0.0.1', port: 3117, strictPort: true } });
try {
  await server.listen();
  const origin = server.resolvedUrls.local[0].replace(/\/$/, '');
  const script = `
const log = (value) => window.webkit.messageHandlers.probe.postMessage(JSON.stringify(value));
const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));
localStorage.setItem('tunefree_desktop_show_pet', 'false');
localStorage.setItem('tunefree_quality', JSON.stringify('flac'));
localStorage.setItem('tunefree_current_song', JSON.stringify({
  id:'clock', source:'qq', name:'Synthetic audio clock', artist:'TuneFree test', album:'',
  lrc:'[00:00.00]Start\\n[00:02.00]Two\\n[00:05.00]Five\\n[00:08.00]Eight', pic:''
}));
const originalFetch = window.fetch;
window.fetch = (url, options) => originalFetch(String(url).includes('clock.flac') ? '${origin}/audio-clock.flac' : url, options);
const audios = [], RealAudio = window.Audio;
window.Audio = new Proxy(RealAudio, { construct(Type, args) { const audio = new Type(...args); audios.push(audio); return audio; } });
const analysers = [];
const AudioContextClass = window.AudioContext || window.webkitAudioContext;
if (AudioContextClass) {
  const createAnalyser = AudioContextClass.prototype.createAnalyser;
  AudioContextClass.prototype.createAnalyser = function(...args) {
    const analyser = createAnalyser.apply(this, args);
    analysers.push(analyser);
    return analyser;
  };
}
(async () => { try {
  for (let i=0; i<200 && !document.querySelector('[aria-label="打开全屏播放器"]'); i++) await delay(50);
  await (await import('${origin}/src/core/services/sources/manager.ts')).ensureMusicSourcesInitialized();
  (await import('${origin}/src/core/services/sources/registry.ts')).setCustomProviders([{ platform:'qq', enabled:true,
    provider:{ id:'synthetic-clock', kind:'lx', label:'Synthetic', platforms:['qq'], getUrl:async ()=>'https://music.126.net/clock.flac' } }]);
  document.querySelector('[aria-label="打开全屏播放器"]').click(); await delay(200);
  const toggle = () => document.querySelector('.full-player-panel [aria-label="播放或暂停"]').click();
  toggle();
  for (let i=0; i<200 && !audios.some(audio => !audio.paused && audio.currentTime>0); i++) await delay(50);
  const audio = audios.find(audio => !audio.paused);
  if (!audio) throw new Error('Playback did not start');
  let spectrumPeak=0, spectrumSamples=0;
  const spectrumTimer=setInterval(() => {
    const analyser=analysers[0];
    if (!analyser || analyser.context.state !== 'running') return;
    const bins=new Uint8Array(analyser.frequencyBinCount);
    analyser.getByteFrequencyData(bins);
    spectrumPeak=Math.max(spectrumPeak,...bins);
    spectrumSamples++;
  },40);
  let phase='start', phaseStartedAt=Date.now()/1000;
  const setPhase = next => { phase=next; phaseStartedAt=Date.now()/1000; };
  const timer = setInterval(() => {
    const wall=Date.now()/1000;
    log({ phase, phaseAge:wall-phaseStartedAt, media:audio.currentTime, wall });
  }, 100);
  await delay(2000);
  for (const target of [2.4,8.2,4.3,9.1,1.3]) {
    setPhase('seek-'+target);
    const slider=document.querySelector('.full-player-panel input[aria-label="播放进度"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(slider,String(target));
    slider.dispatchEvent(new KeyboardEvent('keyup',{key:'ArrowRight',bubbles:true}));
    await delay(1700);
  }
  setPhase('pause'); toggle(); await delay(700); setPhase('resume'); toggle(); await delay(1700);
  clearInterval(timer); clearInterval(spectrumTimer);
  const analysisAudioCount=audios.filter(candidate => candidate!==audio && candidate.src===audio.src).length;
  audio.pause(); log({done:true,spectrumPeak,spectrumSamples,analysisAudioCount});
} catch(error) { log({error:String(error),done:true}); } })();`;
  writeFileSync(join(temporary, 'probe.js'), script);
  for (const suffix of ['', '.audio', '.audio.jsonl']) writeFileSync(output + suffix, '');
  const executable = join(temporary, 'capture');
  execFileSync('swiftc', [join(root, 'scripts/audio-clock/capture.swift'), '-o', executable]);
  await new Promise((resolve, reject) => {
    const child = spawn(executable, [origin, output, join(temporary, 'probe.js')], { stdio: 'inherit' });
    child.once('error', reject);
    child.once('exit', code => code === 0 ? resolve() : reject(new Error(`Native probe exited ${code}`)));
  });
  const readRows = path => readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const events = readRows(output);
  const completion = events.find(event => event.done);
  if (!completion || events.some(event => event.error)) throw new Error('Native playback did not complete: ' + JSON.stringify(events.filter(event => event.error)));
  if (!completion.analysisAudioCount || !completion.spectrumSamples || !completion.spectrumPeak) {
    throw new Error('Native playback completed without live spectrum data: ' + JSON.stringify(completion));
  }
  console.log(`Native spectrum passed: peak ${completion.spectrumPeak}, ${completion.spectrumSamples} samples, ${completion.analysisAudioCount} analyser audio copy.`);
  const blocks = readRows(output + '.audio.jsonl');
  const bytes = readFileSync(output + '.audio');
  const samples = new Float32Array(bytes.buffer, bytes.byteOffset, bytes.length / 4);
  const results = [];
  for (const tick of events.filter(event => event.wall && event.phase !== 'pause'
    && event.phaseAge >= 0.45 && event.phaseAge <= 1.25)) {
    // The generated chirp changes amplitude abruptly at 2, 5, and 8 seconds.
    // Exclude capture windows that straddle those synthetic transients.
    if ([2,5,8].some(time => Math.abs(tick.media-time)<0.15)) continue;
    const block = blocks.reduce((best, row) => Math.abs(row.wall-tick.wall)<Math.abs(best.wall-tick.wall) ? row : best, blocks[0]);
    if (!block) throw new Error('No system audio was captured');
    // The fixture is a chirp whose instantaneous frequency is 173 + 26*t Hz.
    // Positive zero crossings identify the decoded sample time independently of media.currentTime.
    const length = Math.round(block.rate * 0.1), crossings = [];
    for (let i=1; i<length && block.samples+i<samples.length; i++) {
      const a=samples[block.samples+i-1], b=samples[block.samples+i];
      if (a<0 && b>=0) crossings.push(i-1-a/(b-a));
    }
    if (crossings.length<8) continue;
    const first=crossings[0], last=crossings.at(-1);
    const frequency=(crossings.length-1)*block.rate/(last-first);
    const audioTime=(frequency-173)/26-(first+last)/2/block.rate;
    results.push({ phase:tick.phase, media:tick.media, delta:tick.media-audioTime });
  }
  const phases = ['start','seek-2.4','seek-8.2','seek-4.3','seek-9.1','seek-1.3','resume'];
  for (const phase of phases) {
    const steady = results.filter(row => row.phase===phase).slice(-5);
    if (steady.length<3 || steady.some(row => Math.abs(row.delta)>0.1)) {
      throw new Error(`${phase}: expected at least 3 aligned audio samples within 100ms: ${JSON.stringify(steady)}`);
    }
    console.log(`${phase}: ${steady.length} samples; delta ${Math.min(...steady.map(row=>row.delta)).toFixed(3)}..${Math.max(...steady.map(row=>row.delta)).toFixed(3)} s`);
  }
  console.log('Native audio clock passed. Capture/clock tolerance is 100ms; this does not measure speaker latency.');
  passed = true;
} finally {
  await server.close();
  if (passed) rmSync(temporary, { recursive: true, force: true });
  else console.error(`Native audio diagnostics kept in ${temporary}`);
}
