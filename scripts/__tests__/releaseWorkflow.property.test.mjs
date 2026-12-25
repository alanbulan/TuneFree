// @vitest-environment node
import { readFileSync } from 'node:fs';
import { Script } from 'node:vm';
import { expect, it } from 'vitest';

const workflow = readFileSync(new URL('../../.github/workflows/release.yml', import.meta.url), 'utf8');
const statuses = ['success', 'failure', 'cancelled', 'skipped'];

function jobCondition(name, source) {
  const job = source.replace(/\r\n/g, '\n').split(`\n  ${name}:\n`)[1]?.split(/\n  [\w-]+:\n/)[0];
  const expression = /if: >-\s*\$\{\{([\s\S]*?)\}\}/.exec(job)?.[1];
  const dependencies = /needs: \[([^\]]+)\]/.exec(job)?.[1].split(',').map(value => value.trim());
  expect(expression).toBeTruthy();
  expect(dependencies).toBeTruthy();
  const script = new Script(expression.replace(/needs\.([\w-]+)\.result/g, 'needs["$1"].result'));
  return (results, event, platform, cancelled) => {
    const explicitStatus = /\b(?:always|cancelled|success|failure)\(/.test(expression);
    const needs = Object.fromEntries(Object.entries(results).map(([key, result]) => [key, { result }]));
    return (explicitStatus || dependencies.every(key => results[key] === 'success')) && script.runInNewContext({
      needs, github: { event_name: event }, inputs: { platform }, cancelled: () => cancelled,
    }, { timeout: 100 });
  };
}

it.each(['\n', '\r\n'])('the actual signing and upload conditions handle every dependency result combination with %j line endings', (newline) => {
  const source = workflow.replace(/\r?\n/g, newline);
  const signs = jobCondition('sign-and-manifest', source);
  const uploads = jobCondition('upload-and-publish', source);
  for (const prepared of statuses) for (const windows of statuses) for (const macos of statuses) {
    for (const cancelled of [false, true]) for (const event of ['push', 'workflow_dispatch']) {
      for (const platform of ['windows', 'macos']) {
        const results = { 'prepare-release': prepared, 'build-windows-x64': windows, 'build-macos-universal': macos };
        const requestedSucceeded = event === 'push' ? windows === 'success' && macos === 'success'
          : platform === 'windows' ? windows === 'success' && macos === 'skipped'
            : macos === 'success' && windows === 'skipped';
        expect(signs(results, event, platform, cancelled)).toBe(!cancelled && prepared === 'success' && requestedSucceeded);
      }
    }
  }
  for (const prepared of statuses) for (const signed of statuses) for (const android of statuses) {
    const results = { 'prepare-release': prepared, 'sign-and-manifest': signed, android };
    for (const cancelled of [false, true]) {
      const ready = !cancelled && prepared === 'success' && signed === 'success';
      expect(uploads(results, 'push', undefined, cancelled)).toBe(ready && android === 'success');
      for (const platform of ['windows', 'macos']) {
        expect(uploads(results, 'workflow_dispatch', platform, cancelled)).toBe(ready && android === 'skipped');
      }
    }
  }
});
