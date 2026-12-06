import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CookieJar } from '../src/core/services/sources/cookieJar.ts';

const root = fileURLToPath(new URL('..', import.meta.url));
const proofs = ['virtual-window-bounds', 'queue-index-bounds', 'queue-cycle-uniqueness', 'recovery-progress'];
const output = execFileSync('z3', ['scripts/proofs/core-invariants.smt2'], {
  cwd: root, encoding: 'utf8', timeout: 45000,
}).trim().split(/\s+/);
assert.deepEqual(output, proofs.map(() => 'unsat'), 'A model proof failed or timed out');
const jar = new CookieJar();
jar.store('https://login.example.com/', ['secret=fixture; Domain=com']);
const leaked = jar.headerFor('https://unrelated.com/');
assert.equal(leaked, '', 'A public suffix cookie escaped its request host');
assert.equal(jar.size(), 0);
const sources = ['src/desktop/components/virtualWindow.ts', 'src/core/player/queueNavigation.ts',
  'src/core/player/playbackRecovery.ts', 'src/core/services/sources/cookieJar.ts'];
console.log(JSON.stringify({
  solver: execFileSync('z3', ['-version'], { encoding: 'utf8' }).trim(),
  proofs: proofs.map(name => ({ name, result: 'unsat', scope: 'mathematical model under stated assumptions' })),
  sourceHashes: Object.fromEntries(sources.map(file => [file,
    createHash('sha256').update(readFileSync(new URL(`../${file}`, import.meta.url))).digest('hex')])),
  regressions: [{ name: 'cookie-public-suffix-isolation',
    status: 'PASS',
    input: 'login.example.com sets Domain=com; unrelated.com requests a cookie', observed: leaked }],
  limitations: 'The solver verifies mathematical models. It does not prove source equivalence, IEEE-754 behavior, browser/native integration, or the complete application.',
}, null, 2));
