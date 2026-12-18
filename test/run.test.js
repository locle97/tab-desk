import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseActionsUrl, runsOfTabs, stateOf, summarizeRun, runShort, runLine, runTip, shortName } from '../src/lib/run.js';
import { prTabChanges } from '../src/lib/pr.js';
import { ghArgs, handle } from '../native-host/tab-desk-claude-host.mjs';

test('parseActionsUrl: a run (any job or attempt) and a workflow page, nothing else', () => {
  assert.deepEqual(parseActionsUrl('https://github.com/acme/web/actions/runs/123456'), { kind: 'run', repo: 'acme/web', run: '123456', key: 'run:acme/web#123456', url: 'https://github.com/acme/web/actions/runs/123456' });
  assert.equal(parseActionsUrl('https://github.com/acme/web/actions/runs/123456/job/789?pr=4').key, 'run:acme/web#123456');
  assert.equal(parseActionsUrl('https://github.com/acme/web/actions/runs/123456/attempts/2').run, '123456');
  const w = parseActionsUrl('https://github.com/acme/web/actions/workflows/ci.yml');
  assert.deepEqual([w.kind, w.file, w.branch, w.key], ['workflow', 'ci.yml', '', 'wf:acme/web/ci.yml']);
  const b = parseActionsUrl('https://github.com/acme/web/actions/workflows/deploy.yaml?query=branch%3Amain+event%3Apush');
  assert.deepEqual([b.branch, b.key], ['main', 'wf:acme/web/deploy.yaml@main']);
  assert.equal(parseActionsUrl('https://github.com/acme/web/actions/workflows/ci.yml?query=branch:..%2Fx').branch, '', 'no odd branch names');
  for (const u of ['https://github.com/acme/web/actions', 'https://github.com/acme/web/pull/3', 'https://github.com/acme/web/actions/runs/x', '', null]) assert.equal(parseActionsUrl(u), null, String(u));
});

test('runsOfTabs: one per run, jobs of a run count once, most recently used first', () => {
  const r = runsOfTabs([
    { id: 1, url: 'https://github.com/acme/web/actions/runs/5', lastAccessed: 10 },
    { id: 2, url: 'https://github.com/acme/web/actions/runs/5/job/9', lastAccessed: 30 },
    { id: 3, url: 'https://github.com/acme/web/actions/workflows/ci.yml', lastAccessed: 20 },
    { id: 4, url: 'https://github.com/acme/web/pull/5', lastAccessed: 99 },
  ]);
  assert.deepEqual(r.map(x => [x.key, x.tabId]), [['run:acme/web#5', 2], ['wf:acme/web/ci.yml', 3]]);
});

test('stateOf: GitHub run and job states', () => {
  assert.equal(stateOf('in_progress', ''), 'run');
  assert.equal(stateOf('queued', null), 'run');
  assert.equal(stateOf('waiting', ''), 'wait');
  assert.equal(stateOf('completed', 'success'), 'pass');
  assert.equal(stateOf('completed', 'failure'), 'fail');
  assert.equal(stateOf('completed', 'timed_out'), 'fail');
  assert.equal(stateOf('completed', 'cancelled'), 'cancel');
  assert.equal(stateOf('completed', 'skipped'), 'skip');
  assert.equal(stateOf('COMPLETED', 'SUCCESS'), 'pass', 'GraphQL casing too');
});

const RUN = {
  databaseId: 987, number: 412, attempt: 2, workflowName: 'CI', displayTitle: 'Fix login redirect', event: 'pull_request', headBranch: 'fix/login',
  status: 'completed', conclusion: 'failure', url: 'https://github.com/acme/web/actions/runs/987', createdAt: '2026-12-03T10:00:00Z', updatedAt: '2026-12-03T10:06:00Z',
  jobs: [
    { databaseId: 1, name: 'build', status: 'completed', conclusion: 'success', steps: [] },
    { databaseId: 2, name: 'e2e (chromium)', status: 'completed', conclusion: 'failure', steps: [{ name: 'Set up', conclusion: 'success' }, { name: 'Run Playwright', conclusion: 'failure' }] },
    { databaseId: 3, name: 'lint', status: 'completed', conclusion: 'skipped', steps: [] },
  ],
  failedLog: Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n'),
};

test('summarizeRun: state, jobs, the failed step and the log’s tail', () => {
  const r = summarizeRun(RUN, 5);
  assert.deepEqual([r.id, r.number, r.attempt, r.name, r.title, r.branch, r.state, r.at], ['987', 412, 2, 'CI', 'Fix login redirect', 'fix/login', 'fail', 5]);
  assert.deepEqual([r.jobs.total, r.jobs.passed, r.jobs.failed, r.jobs.running], [3, 2, 1, 0]);
  assert.deepEqual(r.jobs.list[1], { name: 'e2e (chromium)', state: 'fail', step: 'Run Playwright', now: '', url: 'https://github.com/acme/web/actions/runs/987/job/2' });
  assert.equal(r.failedLog.split('\n').length, 20);
  assert.ok(r.failedLog.endsWith('line 29'));
  const going = summarizeRun({ ...RUN, status: 'in_progress', conclusion: '', jobs: [RUN.jobs[0], { databaseId: 4, name: 'test', status: 'in_progress', steps: [{ name: 'npm test', status: 'in_progress' }] }] });
  assert.deepEqual([going.state, going.jobs.running, going.jobs.list[1].now], ['run', 1, 'npm test']);
  assert.equal(summarizeRun({}), null);
  assert.equal(summarizeRun(null), null);
});

test('run words: short text, line, hover', () => {
  const r = summarizeRun(RUN);
  assert.equal(runShort(r), '1 failed');
  assert.equal(runShort(r, true), '1');
  assert.equal(runLine(r), '1 of 3 jobs failed');
  assert.equal(runShort({ state: 'run', jobs: { total: 7, passed: 3, failed: 0 } }), '3/7');
  assert.equal(runLine({ state: 'pass', jobs: { total: 6 } }), 'Succeeded · 6 jobs');
  assert.equal(runShort({ state: 'cancel', jobs: {} }), 'cancelled');
  const tip = runTip({ kind: 'workflow', repo: 'acme/web' }, r, { at: 1, ago: () => 'just now' });
  assert.match(tip, /^CI #412 \(attempt 2\) · latest run\nFix login redirect\nacme\/web · fix\/login · pull_request\n1 of 3 jobs failed\nFailed: e2e \(chromium\) \(Run Playwright\)/);
  assert.match(runTip({ kind: 'run', repo: 'acme/web', run: '5' }, null), /Actions run 5 in acme\/web/);
  assert.equal(shortName('Deploy to production and staging', 12), 'Deploy to p…');
});

test('Actions tab changes read the run again (favicon swap when it finishes)', () => {
  const sigs = new Map();
  const u = 'https://github.com/acme/web/actions/runs/5';
  prTabChanges(sigs, [{ url: u, favIconUrl: 'favicon-pending.svg', title: 'CI', status: 'complete' }], parseActionsUrl);
  assert.deepEqual(prTabChanges(sigs, [{ url: u, favIconUrl: 'favicon-success.svg', title: 'CI', status: 'complete' }], parseActionsUrl), ['run:acme/web#5']);
});

test('helper: a workflow page lists its latest run with checked names only', () => {
  assert.deepEqual(ghArgs({ kind: 'workflow', repo: 'acme/web', file: 'ci.yml' }), ['run', 'list', '-R', 'acme/web', '--workflow', 'ci.yml', '--limit', '1', '--json', 'databaseId']);
  assert.deepEqual(ghArgs({ kind: 'workflow', repo: 'acme/web', file: 'deploy.yaml', branch: 'release/1.2' }).slice(6, 8), ['--branch', 'release/1.2']);
  for (const bad of [{ kind: 'workflow', repo: 'acme/web', file: 'x.sh' }, { kind: 'workflow', repo: 'acme/web', file: '../ci.yml' }, { kind: 'workflow', repo: 'acme/web', file: 'ci.yml', branch: '--help' },
    { kind: 'workflow', repo: 'acme/web', file: 'ci.yml', branch: 'a..b' }, { kind: 'workflow', repo: 'acme/web', file: 'ci.yml', branch: 'a b' }]) assert.equal(ghArgs(bad), null, JSON.stringify(bad));
});

test('helper end to end: a workflow with no runs says so', async () => {
  const { mkdtempSync, writeFileSync, chmodSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'tabdesk-gh-'));
  // A fake `gh` that also works on Windows: a node script behind a .cmd shim (Windows) or an sh wrapper (elsewhere).
  const js = join(dir, 'gh.js');
  const gh = join(dir, process.platform === 'win32' ? 'gh.cmd' : 'gh');
  const fake = runs => writeFileSync(js, [
    'const [a, b, c] = process.argv.slice(2);',
    `if (a === 'run' && b === 'list') { console.log(${JSON.stringify(JSON.stringify(runs))}); process.exit(0); }`,
    `if (a === 'run' && b === 'view' && c === '7') { console.log('{"databaseId":7,"number":3,"status":"completed","conclusion":"success","jobs":[]}'); process.exit(0); }`,
    'process.exit(1);', ''].join('\n'));
  fake([]);
  writeFileSync(gh, process.platform === 'win32'
    ? `@echo off\r\n"${process.execPath}" "%~dp0gh.js" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "$(dirname "$0")/gh.js" "$@"\n`);
  chmodSync(gh, 0o755);
  const before = process.env.TABDESK_GH;
  process.env.TABDESK_GH = gh;
  try {
    const none = await handle({ id: 1, type: 'gh', kind: 'workflow', repo: 'acme/web', file: 'ci.yml' });
    assert.deepEqual([none.ok, none.code], [false, 'gh-not-found']);
    fake([{ databaseId: 7 }]);
    const ok = await handle({ id: 2, type: 'gh', kind: 'workflow', repo: 'acme/web', file: 'ci.yml' });
    assert.equal(ok.ok, true);
    assert.equal(summarizeRun(ok.data).number, 3);
  } finally {
    if (before === undefined) delete process.env.TABDESK_GH; else process.env.TABDESK_GH = before;
  }
});
