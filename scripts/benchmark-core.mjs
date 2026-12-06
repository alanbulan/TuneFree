import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { availableParallelism, cpus, loadavg, tmpdir } from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';

const root = path.resolve(process.env.BENCH_ROOT ?? process.cwd());
const baseline = process.env.BENCH_BASE ?? 'e40cb5bc86815bf65781614bb071238296e72aa4';
const outputDir = path.resolve(process.env.BENCH_OUTPUT_DIR ?? path.join(tmpdir(), 'tunefree-core-benchmark'));
const profileOnly = process.argv.includes('--profile');
const sampleCount = Number(process.env.BENCH_SAMPLES ?? 5);
assert.ok(Number.isInteger(sampleCount) && sampleCount >= 5, 'At least five A/B samples are required');
mkdirSync(outputDir, { recursive: true });
const require = createRequire(path.join(root, 'package.json'));
const { build } = await import(pathToFileURL(require.resolve('vite')).href);
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
const baselineSnapshot = process.env.BENCH_BASE_SNAPSHOT;
const baselineSource = new Map(baselineSnapshot ? Object.entries(JSON.parse(readFileSync(baselineSnapshot, 'utf8'))) : []);
const baselineFiles = new Set([...git('ls-tree', '-r', '--name-only', baseline).trim().split('\n'), ...baselineSource.keys()]);
const candidateSource = new Map();
const candidateDiff = git('diff', '--', 'src/core/player/queueNavigation.ts', 'src/core/contexts/playerQueue.ts', 'src/core/types.ts', 'src/core/utils/lyrics');
const sourceAtBase = (file) => {
  if (!baselineSource.has(file)) baselineSource.set(file, git('show', `${baseline}:${file}`));
  return baselineSource.get(file);
};
const entry = path.join(outputDir, 'benchmark-entry.ts');
const entrySource = `export { resolveNextPlayableIndex } from ${JSON.stringify(path.join(root, "src/core/player/queueNavigation.ts"))};
export { syncShuffleOrder } from ${JSON.stringify(path.join(root, "src/core/contexts/playerQueue.ts"))};
export { parseLyrics, mergeLyricTracks } from ${JSON.stringify(path.join(root, "src/core/utils/lyrics/publicApi.ts"))};`;
writeFileSync(entry, entrySource);
async function compile(side) {
  const sourcePlugin = {
    name: 'benchmark-source', enforce: 'pre',
    resolveId(specifier, importer) {
      if (specifier === 'benchmark-entry') return entry;
      if (side !== 'baseline' || !importer || (!specifier.startsWith('.') && !specifier.startsWith(root))) return;
      const absolute = specifier.startsWith(root) ? specifier : path.resolve(path.dirname(importer), specifier);
      const relative = path.relative(root, absolute).split(path.sep).join('/');
      if (!relative.startsWith('src/')) return;
      for (const suffix of ['', '.ts', '.tsx', '/index.ts']) {
        if (baselineFiles.has(relative + suffix)) return absolute + suffix;
      }
    },
    load(id) {
      if (id === entry) return entrySource;
      if (id.startsWith(`${root}${path.sep}src${path.sep}`)) {
        const file = path.relative(root, id).split(path.sep).join('/');
        if (side === 'baseline') return sourceAtBase(file);
        if (!candidateSource.has(file)) candidateSource.set(file, readFileSync(id, 'utf8'));
        return candidateSource.get(file);
      }
    },
  };
  await build({
    configFile: false, root, logLevel: 'error', plugins: [sourcePlugin],
    build: {
      target: 'esnext', minify: true, sourcemap: true, emptyOutDir: false,
      outDir: path.join(outputDir, side),
      lib: { entry, formats: ['es'], fileName: () => 'core.mjs' },
    },
  });
  return import(pathToFileURL(path.join(outputDir, side, 'core.mjs')).href);
}
const implementations = { baseline: await compile('baseline'), candidate: await compile('candidate') };
const candidateSnapshot = JSON.stringify(Object.fromEntries([...candidateSource].sort(([a], [b]) => a.localeCompare(b))), null, 2);
writeFileSync(path.join(outputDir, 'candidate-source.json'), candidateSnapshot + '\n');
const candidateSourceHash = createHash('sha256').update(candidateSnapshot).digest('hex');
const keyOf = song => `${song.source}:${song.id}`;
function queueFixture(size, mode, currentIndex, failedCount, implementation, counters) {
  const songs = Array.from({ length: size }, (_, index) => counters ? {
    get id() { counters.idReads++; return String(index); },
    get source() { counters.sourceReads++; return 'qq'; },
    name: `Song ${index}`, artist: 'Local fixture', album: 'Benchmark',
  } : { id: String(index), source: 'qq', name: `Song ${index}`, artist: 'Local fixture', album: 'Benchmark' });
  const keys = songs.map(keyOf);
  const failed = new Set(Array.from({ length: failedCount }, (_, offset) => keys[(currentIndex + offset) % size]));
  const refs = { queue: { current: songs }, playMode: { current: mode }, shuffleOrder: {
    current: { ...implementation.syncShuffleOrder(null, songs), keys },
  } };
  if (counters) Object.assign(counters, { idReads: 0, sourceReads: 0 });
  return { songs, failed, refs, current: songs[currentIndex] };
}
function lyricFixture(lineCount, translation = false) {
  const main = [], karaoke = [], translations = [];
  for (let row = 0; row < lineCount; row++) {
    const time = row * 3;
    const tag = `[${String(Math.floor(time / 60)).padStart(2, '0')}:${String(time % 60).padStart(2, '0')}]`;
    const words = [`甲${row}乙`, '歌词', '前半', '中心', '后半', '末尾'];
    main.push(`${tag}${words.join('')}`);
    translations.push(`${tag}translation line ${row}`);
    karaoke.push(`[${time * 1000},3000]${words.map((word, index) => `(${time * 1000 + index * 500},500,0)${word}`).join('')}`);
  }
  return translation
    ? { main: main.join('\n'), translation: translations.join('\n') }
    : { main: main.join('\n'), karaoke: karaoke.join('\n') };
}
const measurements = [];
const counts = [];
let work = 0;
let checksum = 0;
function measure(name, operationsPerSample, run, validate, meta) {
  for (const side of ['baseline', 'candidate']) {
    for (let warm = 0; warm < 2; warm++) validate(run(side), side);
  }
  for (let sample = 0; sample < (profileOnly ? 2 : sampleCount); sample++) {
    for (const side of ['baseline', 'candidate']) {
      const outputs = [];
      const before = performance.now();
      for (let operation = 0; operation < operationsPerSample; operation++) outputs.push(run(side));
      const elapsedMs = performance.now() - before;
      for (const output of outputs) { validate(output, side); work++; }
      checksum += outputs.reduce((total, output) => total + (typeof output === 'number' ? output : output.length), 0);
      measurements.push({ name, side, sample, operationsPerSample, elapsedMs, msPerOperation: elapsedMs / operationsPerSample, ...meta });
    }
  }
}
for (const mode of ['sequence', 'shuffle']) {
  for (const scenario of [
    { name: 'first-song-one-failure', size: 5000, current: 0, failed: 1, operations: 20, reachable: true },
    { name: 'late-song-four-failures', size: 5000, current: 4996, failed: 4, operations: 20, reachable: true },
    { name: 'all-failed-stress', size: 5000, current: 0, failed: 5000, operations: 1, reachable: false },
  ]) {
    const fixture = Object.fromEntries(Object.entries(implementations).map(([side, implementation]) =>
      [side, queueFixture(scenario.size, mode, scenario.current, scenario.failed, implementation)]));
    const expected = scenario.failed === scenario.size ? -1 : (scenario.current + scenario.failed) % scenario.size;
    const operations = scenario.name === 'first-song-one-failure' && mode === 'sequence' ? 10000 : scenario.operations;
    measure(`queue-${mode}-${scenario.name}`, operations, side => {
      const item = fixture[side];
      return implementations[side].resolveNextPlayableIndex(item.refs, item.current, item.failed);
    }, actual => assert.equal(actual, expected), { kind: 'queue', mode, queueSize: scenario.size,
      failedKeys: scenario.failed, reachableFromRecoveryHook: scenario.reachable });
  }
}
for (const lineCount of [100, 300]) for (const translation of [false, true]) {
  const input = implementations.baseline.mergeLyricTracks(lyricFixture(lineCount, translation));
  const expected = implementations.baseline.parseLyrics(input);
  assert.equal(expected.length, lineCount);
  if (translation) assert.equal(expected.filter(row => row.translation).length, lineCount);
  else assert.equal(expected.filter(row => row.words?.length === 6).length, lineCount);
  measure(`parse-${translation ? 'translation' : 'karaoke'}-${lineCount}`, 3,
    side => implementations[side].parseLyrics(input), actual => assert.deepEqual(actual, expected),
    { kind: 'lyrics', lineCount, words: translation ? 0 : lineCount * 6, inputBytes: Buffer.byteLength(input) });
}
if (!profileOnly) {
  for (const size of [100, 200]) for (const mode of ['sequence', 'shuffle']) {
    for (const [side, implementation] of Object.entries(implementations)) {
      const reads = { idReads: 0, sourceReads: 0 };
      const fixture = queueFixture(size, mode, 0, size, implementation, reads);
      const nativeStringify = JSON.stringify;
      let signatureEntries = 0;
      JSON.stringify = (...args) => {
        if (Array.isArray(args[0])) signatureEntries += args[0].length;
        return nativeStringify(...args);
      };
      let next;
      try { next = implementation.resolveNextPlayableIndex(fixture.refs, fixture.current, fixture.failed); }
      finally { JSON.stringify = nativeStringify; }
      assert.equal(next, -1);
      counts.push({ kind: 'queue', side, size, mode, signatureEntries, ...reads });
    }
  }
  for (const lineCount of [100, 300]) for (const [side, implementation] of Object.entries(implementations)) {
    const input = implementation.mergeLyricTracks(lyricFixture(lineCount));
    const NativeMap = globalThis.Map;
    let maps = 0, entries = 0;
    globalThis.Map = class extends NativeMap {
      constructor(iterable) { super(iterable); maps++; if (iterable) entries += this.size; }
    };
    let rows;
    try { rows = implementation.parseLyrics(input); } finally { globalThis.Map = NativeMap; }
    assert.equal(rows.filter(row => row.words?.length === 6).length, lineCount);
    counts.push({ kind: 'lyrics', side, lineCount, maps, entries });
  }
}
const median = values => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)];
const summaries = [...new Set(measurements.map(row => row.name))].map(name => {
  const bySide = Object.fromEntries(['baseline', 'candidate'].map(side => {
    const samples = measurements.filter(row => row.name === name && row.side === side).map(row => row.msPerOperation);
    return [side, { medianMs: median(samples), minMs: Math.min(...samples), maxMs: Math.max(...samples), samples: samples.length }];
  }));
  const comparison = bySide.candidate.maxMs < bySide.baseline.minMs
    ? 'candidate faster across measured ranges'
    : bySide.baseline.maxMs < bySide.candidate.minMs
      ? 'candidate slower across measured ranges'
      : 'ranges overlap; no unqualified speedup claim';
  return { name, ...bySide, medianRatio: bySide.baseline.medianMs / bySide.candidate.medianMs,
    intervalSeparation: comparison };
});
const report = {
  baseline: baselineSnapshot ?? git('rev-parse', baseline).trim(), candidateHead: git('rev-parse', 'HEAD').trim(),
  baselineSourceHash: createHash('sha256').update(JSON.stringify(Object.fromEntries([...baselineSource].sort(([a], [b]) => a.localeCompare(b))), null, 2)).digest('hex'),
  candidateDiff, candidateSourceHash,
  node: process.version, date: new Date().toISOString(), profileOnly,
  system: { cpuModel: cpus()[0]?.model, cores: availableParallelism(), load: loadavg() },
  errors: 0, work, checksum, summaries, measurements, counts,
  limitations: [
    'Node public-function measurements of Vite builds. Not whole-app, browser, native WebKit, network latency, or battery measurements.',
    'The recovery hook stops before five failed keys. The 5000-failed-key case is a direct function stress case, not normal playback recovery.',
    'Baseline and candidate alternate on a shared host. Report ranges and rerun if ranges overlap.',
    'Compilation, fixture generation, assertions, and operation counters are outside timed intervals.',
  ],
};
const reportPath = path.join(outputDir, profileOnly ? 'profile-run.json' : 'results.json');
writeFileSync(reportPath, JSON.stringify(report, null, 2) + '\n');
console.log(JSON.stringify({ report: reportPath, errors: report.errors, work, summaries }, null, 2));
