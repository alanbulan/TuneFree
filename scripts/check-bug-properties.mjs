import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const base = 'e40cb5bc86815bf65781614bb071238296e72aa4';
const lines = readFileSync(new URL('../docs/bug-property-map.tsv', import.meta.url), 'utf8').trim().split('\n');
assert.equal(lines.shift(), 'sha\tclassification\tsubject\tdomains\tproperty_candidates\tstatus');
const revisions = execFileSync('git', ['rev-list', '--no-merges', base], { cwd: root, encoding: 'utf8' }).trim().split('\n');
const records = lines.map(line => {
  const columns = line.split('\t');
  assert.equal(columns.length, 6);
  const [sha, classification, subject, domains, properties, status] = columns;
  const propertyFiles = properties ? properties.split(',') : [];
  for (const file of propertyFiles) assert.ok(existsSync(new URL(`../${file}`, import.meta.url)), `Missing property file: ${file}`);
  assert.ok(['partial-domain-properties', 'unconverted', 'no-bug-claim-reviewed'].includes(status));
  return { sha, classification, subject, domains, propertyFiles, status };
});
assert.deepEqual(records.map(record => record.sha).sort(), revisions.sort(), 'History inventory is incomplete or duplicated');
console.log(JSON.stringify({ base, commits: records.length,
  statusCounts: records.reduce((counts, record) => {
    counts[record.status] = (counts[record.status] ?? 0) + 1;
    return counts;
  }, {}),
  limitation: 'Checks census completeness and file existence only. A domain property is not verified coverage of every bug in a commit.',
}, null, 2));
