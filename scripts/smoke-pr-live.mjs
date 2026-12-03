// PR badges, live: the real helper with a fake `gh`, through Chrome native messaging. Checks that a
// badge reads its PR on its own and updates without Refresh when GitHub's PR tab changes (CI finished,
// so its favicon swaps) and when you switch to the PR tab, also with Tab Desk in a background tab.
// Linux only. Run with: node scripts/smoke-pr-live.mjs

import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, cpSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');
const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const step = msg => console.log('✓', msg);

const tmp = mkdtempSync(join(tmpdir(), 'tabdesk-live-'));
// The extension, with the native messaging permission already given (headless Chrome can't click Allow).
const EXT = join(tmp, 'ext');
cpSync(join(ROOT, 'src'), EXT, { recursive: true });
const man = JSON.parse(readFileSync(join(EXT, 'manifest.json'), 'utf8'));
man.permissions.push('nativeMessaging');
writeFileSync(join(EXT, 'manifest.json'), JSON.stringify(man, null, 2));

// A fake gh: `--version`, and `api graphql` answers with the PR in state.json.
const STATE = join(tmp, 'state.json');
const CALLS = join(tmp, 'calls.log');
const setState = s => writeFileSync(STATE, JSON.stringify(s));
writeFileSync(join(tmp, 'fake-gh.mjs'), `
import { readFileSync, appendFileSync } from 'node:fs';
const a = process.argv.slice(2);
if (a[0] === '--version') { console.log('gh version 9.9.9 (fake)'); process.exit(0); }
appendFileSync(${JSON.stringify(CALLS)}, a.join(' ').slice(0, 40) + '\\n');
const s = JSON.parse(readFileSync(${JSON.stringify(STATE)}, 'utf8'));
if (a[0] === 'run' && a[1] === 'view') {
  if (a.includes('--log-failed')) { console.log('build\\tRun tests\\t2026-12-03T10:00:00.0000000Z FAIL limiter.test.ts'); process.exit(0); }
  const done = s.run !== 'running';
  console.log(JSON.stringify({ databaseId: 77, number: 9, attempt: 1, workflowName: 'CI', displayTitle: 'Fix login', status: done ? 'completed' : 'in_progress', conclusion: done ? s.run : '', url: 'https://github.com/acme/web/actions/runs/77',
    jobs: [{ databaseId: 1, name: 'build', status: 'completed', conclusion: 'success', steps: [] }, { databaseId: 2, name: 'test', status: done ? 'completed' : 'in_progress', conclusion: done ? s.run : '', steps: [{ name: 'Run tests', status: done ? 'completed' : 'in_progress', conclusion: done ? s.run : '' }] }] }));
  process.exit(0);
}
const check = (name, conclusion) => ({ __typename: 'CheckRun', name, status: conclusion ? 'COMPLETED' : 'IN_PROGRESS', conclusion });
console.log(JSON.stringify({ data: { repository: { pullRequest: {
  number: 142, title: 'Fix login', url: 'https://github.com/acme/web/pull/142', state: 'OPEN', isDraft: false, author: { login: 'loc' }, headRefName: 'fix', baseRefName: 'main',
  reviewThreads: { totalCount: s.threads, nodes: Array.from({ length: s.threads }, (_, i) => ({ isResolved: false, path: 'a.ts', line: i + 1, comments: { nodes: [{ author: { login: 'mai-t' }, body: 'Why ' + i, url: 'u', createdAt: new Date().toISOString() }] } })) },
  comments: { nodes: [] },
  commits: { nodes: [{ commit: { oid: 'a', statusCheckRollup: { contexts: { nodes: [check('build', 'SUCCESS'), check('e2e', s.ci)] } } } }] },
} } } }));
`);
const GH = join(tmp, 'gh');
writeFileSync(GH, `#!/bin/sh\nexec "${process.execPath}" "${join(tmp, 'fake-gh.mjs')}" "$@"\n`);
chmodSync(GH, 0o755);
const HOST = join(tmp, 'host');
writeFileSync(HOST, `#!/bin/sh\nexport TABDESK_GH="${GH}"\nexec "${process.execPath}" "${join(ROOT, 'native-host', 'tab-desk-claude-host.mjs')}" "$@"\n`);
chmodSync(HOST, 0o755);
setState({ ci: null, threads: 1, run: 'running' });

const UDD = join(tmp, 'profile');
const ctx = await chromium.launchPersistentContext(UDD, {
  headless: true, channel: 'chromium',
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  viewport: { width: 1280, height: 820 },
});
let fav = 'pending';
await ctx.route('https://github.githubassets.com/**', r => r.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7"/></svg>' }));
await ctx.route('https://github.com/**', r => r.fulfill({ contentType: 'text/html', body: `<!doctype html><meta charset="utf-8"><title>Fix login · Pull Request #142 · acme/web</title><link rel="icon" href="https://github.githubassets.com/favicons/favicon-${fav}.svg"><h1>PR</h1>` }));
const errors = [];
try {
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  const extId = new URL(sw.url()).host;
  mkdirSync(join(UDD, 'NativeMessagingHosts'), { recursive: true });
  writeFileSync(join(UDD, 'NativeMessagingHosts', 'com.tabdesk.claude_code.json'), JSON.stringify({ name: 'com.tabdesk.claude_code', description: 'test', path: HOST, type: 'stdio', allowed_origins: [`chrome-extension://${extId}/`] }));

  const pr = await ctx.newPage();
  await pr.goto('https://github.com/acme/web/pull/142');
  const runTab = await ctx.newPage();
  await runTab.goto('https://github.com/acme/web/actions/runs/77');
  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(e.message));
  await page.goto(`chrome-extension://${extId}/dashboard.html`);
  await page.evaluate(async () => {
    const [t] = await chrome.tabs.query({ url: 'https://github.com/acme/web/pull/142' });
    const [r] = await chrome.tabs.query({ url: 'https://github.com/acme/web/actions/runs/77' });
    const g = await chrome.tabs.group({ tabIds: [t.id, r.id] });
    await chrome.tabGroups.update(g, { title: 'Login fix', color: 'blue' });
  });
  const ci = () => page.$eval('.b-row .prb:not(.run) .ci', b => b.className).catch(() => '');
  const cm = () => page.$eval('.b-row .prb:not(.run) .cm', b => b.textContent.trim()).catch(() => '');

  await page.waitForSelector('.b-row .prb:not(.run):not(.bare)', { timeout: 30000 }).catch(async e => { console.log(await page.$eval('.b-row .prb', b => b.title).catch(() => 'no badge')); throw e; });
  assert.match(await ci(), /\brun\b/);
  assert.equal(await cm(), '1');
  step('the badge reads its PR through the helper on its own (CI running, 1 comment)');

  // CI finishes: GitHub swaps the PR page's favicon live. The badge follows within seconds, no Refresh.
  setState({ ci: 'FAILURE', threads: 1, run: 'running' });
  await page.waitForTimeout(11000); // past the 10 s guard after the first read
  const t0 = Date.now();
  fav = 'failure';
  await pr.evaluate(() => { document.querySelector('link[rel=icon]').href = 'https://github.githubassets.com/favicons/favicon-failure.svg'; });
  await page.waitForFunction(() => document.querySelector('.b-row .prb:not(.run) .ci')?.classList.contains('fail'), null, { timeout: 15000 });
  const took = Date.now() - t0;
  assert.ok(took < 8000, `followed the favicon in ${took} ms, not on the 30 s timer`);
  step(`CI finished on GitHub: the badge turned red ${(took / 1000).toFixed(1)} s later, without Refresh`);

  // A new review comment; you switch to the PR tab (Tab Desk goes to the background) and it still updates.
  setState({ ci: 'FAILURE', threads: 3, run: 'running' });
  await page.waitForTimeout(10500);
  const t1 = Date.now();
  await pr.bringToFront();
  await page.waitForFunction(() => document.querySelector('.b-row .prb:not(.run) .cm')?.textContent.trim() === '3', null, { timeout: 15000 });
  step(`switching to the PR tab read it again: 3 comments ${((Date.now() - t1) / 1000).toFixed(1)} s later, with Tab Desk in the background`);

  // The Actions run: running, then it fails; the run page's favicon swaps and the badge follows.
  await page.bringToFront();
  await page.waitForFunction(() => document.querySelector('.b-row .prb.run .ci')?.classList.contains('run'), null, { timeout: 30000 });
  setState({ ci: 'FAILURE', threads: 3, run: 'failure' });
  await page.waitForTimeout(10500);
  const t2 = Date.now();
  await runTab.evaluate(() => { document.querySelector('link[rel=icon]').href = 'https://github.githubassets.com/favicons/favicon-failure.svg'; });
  await page.waitForFunction(() => document.querySelector('.b-row .prb.run .ci')?.classList.contains('fail'), null, { timeout: 15000 });
  const tookRun = Date.now() - t2;
  assert.ok(tookRun < 8000, `run followed in ${tookRun} ms`);
  assert.match(await page.$eval('.b-row .prb.run', b => b.title), /Failed: test \(Run tests\)/);
  step(`the Actions run failed: its badge turned red ${(tookRun / 1000).toFixed(1)} s after the run page changed`);

  const calls = readFileSync(CALLS, 'utf8').trim().split('\n');
  assert.ok(calls.every(c => c.startsWith('api graphql') || c.startsWith('run view 77')), 'only the fixed reads run');
  assert.ok(calls.length <= 12, `${calls.length} reads, not a flood`);
  step(`${calls.length} gh reads in all`);
  assert.deepEqual(errors, []);
  step('no page errors');
} finally {
  await ctx.close();
}
