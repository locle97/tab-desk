// PR badges smoke test: loads the unpacked extension into Chromium with Playwright, opens fake GitHub
// pull request tabs in groups (one group with two PRs, one with four), gives the badges what gh would
// have read, and checks the board, the cards, the open card and the side panel.
// Run with: node scripts/smoke-pr.mjs   (SHOTS_DIR=… to save screenshots)

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { summarizePr, prKey } from '../src/lib/pr.js';
import { summarizeRun, parseActionsUrl } from '../src/lib/run.js';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const EXT = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
const SHOTS = process.env.SHOTS_DIR;
const DARK = process.env.DARK === '1';
const step = msg => console.log('✓', msg);

const FAV = s => `https://github.githubassets.com/favicons/favicon-${s}.svg`;
const PRS = {
  'acme/web#142': { title: 'Checkout: one-page flow', fav: 'failure' },
  'acme/web#150': { title: 'Search filters on the results page', fav: 'pending' },
  'acme/api#147': { title: 'Token bucket rate limiter', fav: 'success' },
  'acme/web#138': { title: 'Invoice CSV export', fav: 'success' },
  'acme/infra#61': { title: 'Upgrade Node to 24', fav: 'success' },
  'acme/infra#62': { title: 'Upgrade Postgres to 18', fav: 'failure' },
  'acme/infra#63': { title: 'Drop the old queue', fav: 'pending' },
};
const url = k => { const [repo, n] = k.split('#'); return `https://github.com/${repo}/pull/${n}`; };

const ctx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), 'tabdesk-pr-')), {
  headless: true,
  channel: 'chromium',
  colorScheme: DARK ? 'dark' : 'light',
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  viewport: { width: 1280, height: 860 },
  deviceScaleFactor: SHOTS ? 2 : 1,
});
await ctx.route('https://github.githubassets.com/**', r => r.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="7"/></svg>' }));
await ctx.route('https://github.com/**', r => {
  const u = new URL(r.request().url());
  if (u.pathname.includes('/actions/')) return r.fulfill({ contentType: 'text/html', body: `<!doctype html><meta charset="utf-8"><title>${u.pathname.includes('workflows') ? 'Deploy · Workflow runs' : 'Fix login redirect · acme/api@abc'} · GitHub</title><link rel="icon" href="${FAV(u.pathname.includes('workflows') ? 'pending' : 'failure')}"><h1>${u.pathname}</h1>` });
  const m = /^\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(u.pathname);
  const k = m ? `${m[1]}#${m[2]}` : '';
  const p = PRS[k];
  r.fulfill({ contentType: 'text/html', body: `<!doctype html><meta charset="utf-8"><title>${p ? `${p.title} by loc · Pull Request #${m[2]} · ${m[1]}` : 'GitHub'}</title><link rel="icon" href="${FAV(p?.fav || 'success')}"><h1>${u.pathname}</h1>` });
});
await ctx.route('https://preview.acme.dev/**', r => r.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><title>Checkout preview</title><h1>Preview</h1>' }));
await ctx.route('https://status.acme.dev/**', r => r.fulfill({ contentType: 'text/html', body: '<!doctype html><meta charset="utf-8"><title>Incident 4821 · Status</title><h1>Incident</h1>' }));

const errors = [];
const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
const extId = new URL(sw.url()).host;

// What gh would have read for each PR.
const check = (name, conclusion, extra = {}) => ({ __typename: 'CheckRun', name, status: conclusion ? 'COMPLETED' : 'IN_PROGRESS', conclusion, ...extra });
const thread = (author, path, line, body, hoursAgo, isResolved = false) => ({ isResolved, path, line, comments: { nodes: [{ author: { login: author }, body, url: `https://github.com/acme/web/pull/142#discussion_r${line}`, createdAt: new Date(Date.now() - hoursAgo * 3600e3).toISOString() }] } });
const sonar = (issues, gate, hotspots = 0) => check('SonarCloud Code Analysis', gate === 'passed' ? 'SUCCESS' : 'FAILURE', { title: `Quality Gate ${gate}`, detailsUrl: 'https://sonarcloud.io/summary/new_code?id=acme_web&pullRequest=142', summary: `**Quality Gate ${gate}**\nIssues\n[${issues} New issues](https://sonarcloud.io/x)\n[0 Accepted issues](https://sonarcloud.io/x)\nMeasures\n[${hotspots} Security Hotspots](https://sonarcloud.io/x)\n[78.5% Coverage on New Code](https://sonarcloud.io/x)\n[0.0% Duplication on New Code](https://sonarcloud.io/x)` });
const raw = (k, { state = 'OPEN', isDraft = false, checks = [], threads = [], author = 'loc', head = 'feat/x' } = {}) => {
  const [repo, n] = k.split('#');
  return { data: { repository: { pullRequest: { number: +n, title: PRS[k].title, url: url(k), state, isDraft, headRefName: head, baseRefName: 'main', author: { login: author },
    reviewThreads: { totalCount: threads.length, nodes: threads }, comments: { nodes: [] },
    commits: { nodes: [{ commit: { oid: 'abc', statusCheckRollup: { contexts: { nodes: checks } } } }] } } } } };
};
const CI = { checkSuite: { workflowRun: { workflow: { name: 'CI' } } } };
const data = {
  'acme/web#142': raw('acme/web#142', { head: 'feat/one-page-checkout', checks: [
    check('build', 'SUCCESS', CI), check('typecheck', 'SUCCESS', CI), check('unit', 'SUCCESS', CI),
    check('e2e (chromium)', 'FAILURE', { ...CI, title: '3 tests failed in checkout.spec.ts', detailsUrl: 'https://github.com/acme/web/actions/runs/1/job/2' }),
    check('lint', 'FAILURE', { ...CI, title: "'useCart' is defined but never used" }), check('CodeQL', 'SUCCESS'), check('codecov/patch', 'SUCCESS'), check('preview', 'SUCCESS'),
    sonar(3, 'passed', 1)],
  threads: [thread('mai-t', 'src/cart/summary.tsx', 48, 'Can this total be negative after the coupon?', 1), thread('mai-t', 'src/cart/summary.tsx', 91, 'Let’s move this to the shared formatter.', 1.1),
    thread('mai-t', 'src/api/order.ts', 12, 'Missing await here, I think.', 0.9), thread('copilot', 'src/api/order.ts', 30, 'Consider handling the 409 response.', 2), thread('loc', 'README.md', 3, 'Done', 3, true)] }),
  'acme/web#150': raw('acme/web#150', { isDraft: true, head: 'feat/search-filters', checks: [check('build', 'SUCCESS', CI), check('unit', 'SUCCESS', CI), check('e2e (chromium)', null, CI), check('lint', null, CI), check('typecheck', null, CI), check('preview', null)] }),
  'acme/api#147': raw('acme/api#147', { head: 'feat/rate-limit', checks: [check('build', 'SUCCESS', CI), check('unit', 'SUCCESS', CI), check('lint', 'SUCCESS', CI), sonar(0, 'passed')] }),
  'acme/web#138': raw('acme/web#138', { state: 'MERGED', head: 'feat/invoice-csv', checks: [check('build', 'SUCCESS', CI)] }),
  'acme/infra#61': raw('acme/infra#61', { state: 'MERGED', checks: [check('plan', 'SUCCESS')] }),
  'acme/infra#62': raw('acme/infra#62', { checks: [check('plan', 'FAILURE'), sonar(12, 'failed')], threads: [thread('ops-bot', 'db/main.tf', 20, 'Plan shows a replace on the primary.', 0.5)] }),
  'acme/infra#63': raw('acme/infra#63', { isDraft: true, checks: [check('plan', null)] }),
};
const now = Date.now();
const RUN_URL = 'https://github.com/acme/api/actions/runs/9001';
const WF_URL = 'https://github.com/acme/infra/actions/workflows/deploy.yml?query=branch%3Amain';
const job = (id, name, status, conclusion, steps = []) => ({ databaseId: id, name, status, conclusion, steps });
const runs = {
  [RUN_URL]: { databaseId: 9001, number: 412, attempt: 1, workflowName: 'CI', displayTitle: 'Token bucket rate limiter', event: 'pull_request', headBranch: 'feat/rate-limit', status: 'completed', conclusion: 'failure',
    url: RUN_URL, createdAt: new Date(Date.now() - 20 * 60e3).toISOString(), jobs: [job(1, 'build', 'completed', 'success'), job(2, 'unit', 'completed', 'success'),
      job(3, 'integration (redis 7)', 'completed', 'failure', [{ name: 'Start Redis', conclusion: 'success' }, { name: 'Run integration tests', conclusion: 'failure' }]), job(4, 'lint', 'completed', 'success')],
    failedLog: 'FAIL test/limiter.int.test.ts\n  ● refills after the window\n    expect(received).toBe(expected)\n    Expected: 10\n    Received: 9\nTests: 1 failed, 41 passed, 42 total' },
  [WF_URL]: { databaseId: 9100, number: 88, attempt: 1, workflowName: 'Deploy', displayTitle: 'Upgrade Node to 24', event: 'push', headBranch: 'main', status: 'in_progress', conclusion: '',
    url: 'https://github.com/acme/infra/actions/runs/9100', createdAt: new Date(Date.now() - 4 * 60e3).toISOString(), jobs: [job(1, 'build image', 'completed', 'success'), job(2, 'migrate', 'completed', 'success'),
      job(3, 'deploy staging', 'in_progress', '', [{ name: 'kubectl rollout', status: 'in_progress' }]), job(4, 'deploy production', 'queued', '')] },
};
const prBadges = Object.fromEntries(Object.entries(data).map(([k, r]) => { const [repo, n] = k.split('#'); return [prKey(repo, +n), { data: summarizePr(r, now - 120e3), at: now - 120e3 }]; }));
for (const [u, r] of Object.entries(runs)) prBadges[parseActionsUrl(u).key] = { data: summarizeRun(r, now - 30e3), at: now - 30e3 };

try {
  const groups = [
    { title: 'Checkout redesign', color: 'blue', stage: 'review', urls: [url('acme/web#142'), 'https://preview.acme.dev/checkout', url('acme/web#150') + '/files'] },
    { title: 'Rate limiter', color: 'orange', stage: 'review', urls: [url('acme/api#147'), url('acme/api#147') + '/checks', RUN_URL + '/job/3'] },
    { title: 'Incident 4821', color: 'red', stage: 'test', urls: ['https://status.acme.dev/incident'] },
    { title: 'Invoice export', color: 'green', stage: 'test', urls: [url('acme/web#138')] },
    { title: 'Platform upgrade', color: 'purple', stage: 'build', urls: [url('acme/infra#62'), url('acme/infra#61'), url('acme/infra#63'), url('acme/web#138') + '/commits', WF_URL] },
  ];
  for (const g of groups) for (const u of g.urls) { const p = await ctx.newPage(); await p.goto(u); }
  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`chrome-extension://${extId}/dashboard.html`);
  await page.evaluate(async ({ groups, prBadges }) => {
    const tabs = await chrome.tabs.query({});
    for (const g of groups) {
      const ids = g.urls.map(u => tabs.find(t => t.url === u).id);
      const gid = await chrome.tabs.group({ tabIds: ids });
      await chrome.tabGroups.update(gid, { title: g.title, color: g.color });
    }
    const since = Date.now() - 40 * 60e3;
    await chrome.storage.local.set({ prBadges, boardGroups: Object.fromEntries(groups.map(g => [g.title, { stage: g.stage, placed: true, since }])) });
  }, { groups, prBadges });
  await page.reload();
  await page.waitForFunction(() => document.querySelectorAll('.b-row').length === 5);

  // Board rows: a PR's badge sits on its tab's row. Tabs past the first three still show theirs on the "+ N more" line.
  const brow = n => `.b-row:has-text("${n}")`;
  await page.waitForSelector(`${brow('Checkout redesign')} .prb .ci.fail`);
  assert.equal(await page.locator(`${brow('Checkout redesign')} .prb`).count(), 2, 'two PR tabs, two badges');
  assert.deepEqual(await page.$$eval(`${brow('Checkout redesign')} .b-tabrow .prb .num`, ns => ns.map(n => n.textContent).sort()), ['#142', '#150']);
  assert.equal(await page.locator(`${brow('Checkout redesign')} .b-tabrow:has(.b-tab[title*="preview.acme.dev"]) .prb`).count(), 0, 'a tab that isn’t a PR has no badge');
  assert.match(await page.textContent(`${brow('Checkout redesign')} .prb:has(.num:text("#142")) .ci`), /2 failed/);
  assert.equal((await page.textContent(`${brow('Checkout redesign')} .prb:has(.num:text("#142")) .sq`)).trim(), '3');
  assert.equal((await page.textContent(`${brow('Checkout redesign')} .prb:has(.num:text("#142")) .cm`)).trim(), '4', 'resolved threads don’t count');
  assert.equal(await page.locator(`${brow('Checkout redesign')} .prb:has(.num:text("#150")) .sq`).count(), 0, 'no Sonar check, no Sonar part');
  assert.equal(await page.locator(`${brow('Rate limiter')} .prb:not(.run)`).count(), 2, 'each tab on the PR carries its badge');
  assert.equal(await page.locator(`${brow('Incident 4821')} .prb`).count(), 0, 'no PR, no badge');
  assert.equal(await page.locator(`${brow('Invoice export')} .prb .ci`).count(), 0, 'a merged PR drops CI');
  assert.equal(await page.locator(`${brow('Platform upgrade')} .b-tabrow`).count(), 3, 'five tabs: the first three in tab-strip order show');
  assert.match(await page.textContent(`${brow('Platform upgrade')} .b-more`), /\+ 2 more tabs/);
  assert.equal(await page.locator(`${brow('Platform upgrade')} .b-more-row .prb:not(.run)`).count(), 1, 'the hidden PR tab’s badge shows on the “more” line');
  assert.equal(await page.locator(`${brow('Platform upgrade')} .prb:not(.run)`).count(), 4);
  assert.match(await page.getAttribute(`${brow('Checkout redesign')} .prb:has(.num:text("#142"))`, 'title'), /CI: 2 of 9 checks failed[\s\S]*Sonar: 3 new issues · quality gate passed[\s\S]*4 unresolved comments: mai-t \(3\), copilot/);
  // Actions: a run tab gets that run's badge, a workflow page its latest run's.
  assert.match(await page.textContent(`${brow('Rate limiter')} .prb.run`), /CI#412\s*1 failed/);
  assert.match(await page.textContent(`${brow('Platform upgrade')} .prb.run`), /Deploy#88\s*2\/4/);
  assert.match(await page.getAttribute(`${brow('Rate limiter')} .prb.run`, 'title'), /Failed: integration \(redis 7\) \(Run integration tests\)/);
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'pr-board.png') });
  step('board rows show each PR’s badge on its tab; hidden tabs’ badges on the “more” line; nothing without a PR');

  // The opened card lists every tab with its badge, and no separate Pull request section.
  await page.click(`${brow('Checkout redesign')} .b-name`);
  await page.click('.b-views [data-view=tabs]');
  await page.waitForSelector('.b-detail .b-tablist');
  assert.equal(await page.locator('.b-detail .prds, .b-detail .prd').count(), 0, 'no Pull request section in the card');
  assert.equal(await page.locator('.b-detail .b-tabrow .prb:not(.run)').count(), 2, 'the card’s tabs carry their badges');
  if (SHOTS) { await page.waitForTimeout(300); await page.screenshot({ path: join(SHOTS, 'pr-board-card.png') }); }
  await page.click(`${brow('Checkout redesign')} .b-name`);
  await page.waitForSelector('.b-detail', { state: 'detached' });
  step('the opened card lists its tabs with their badges, with no Pull request section');

  // "+ 2 more tabs" lists every tab on the row, each with its badge.
  await page.click(`${brow('Platform upgrade')} .b-more`);
  await page.waitForFunction(() => { const r = [...document.querySelectorAll('.b-row')].find(n => n.textContent.includes('Platform upgrade')); return r && r.querySelectorAll('.b-tabrow').length === 5 && r.querySelectorAll('.b-tabrow .prb:not(.run)').length === 4; }, null, { timeout: 5000 });
  step('“+ N more tabs” lists every tab on the row');

  // Clicking CI opens the checks page next to the PR tab, in its group.
  const before = await page.evaluate(() => chrome.tabs.query({}).then(t => t.length));
  await page.click(`${brow('Rate limiter')} .prb:not(.run) .ci`);
  await page.waitForFunction(async n => (await chrome.tabs.query({})).length >= n, before);
  const checksTab = await page.evaluate(async () => (await chrome.tabs.query({ url: 'https://github.com/acme/api/pull/147/checks' })).length);
  assert.equal(checksTab, 1, 'an open tab on the checks page is switched to, not opened twice');
  await page.bringToFront();
  assert.equal(await page.isVisible(`${brow('Rate limiter')} .prb:not(.run) .cm`), false, 'no unresolved comments: a card doesn’t say so');
  await page.locator(`${brow('Rate limiter')} .prb:not(.run) .cm`).first().dispatchEvent('click');
  await page.waitForFunction(async () => (await chrome.tabs.query({ url: 'https://github.com/acme/api/pull/147/files' })).length === 1);
  const filesTab = await page.evaluate(async () => { const [t] = await chrome.tabs.query({ url: 'https://github.com/acme/api/pull/147/files' }); const g = await chrome.tabGroups.get(t.groupId); return g.title; });
  assert.equal(filesTab, 'Rate limiter', 'a new PR page opens in the PR’s group');
  await page.bringToFront();
  step('a badge part opens its page: an open tab is reused, a new one joins the group');

  // The comment count takes the PR's own tab to its oldest unresolved comment, without opening another tab.
  const count = await page.evaluate(() => chrome.tabs.query({}).then(t => t.length));
  await page.click(`${brow('Checkout redesign')} .prb:has(.num:text("#142")) .cm`);
  await page.waitForFunction(async () => (await chrome.tabs.query({ url: 'https://github.com/acme/web/pull/142*' })).some(t => t.url.endsWith('#discussion_r30') && t.active), null, { timeout: 5000 });
  assert.equal(await page.evaluate(() => chrome.tabs.query({}).then(t => t.length)), count, 'no new tab: the PR tab goes to the comment');
  await page.bringToFront();
  step('the comment count takes the PR tab to its oldest unresolved comment');

  // Cards view.
  await page.evaluate(() => { localStorage.setItem('tabdesk.dashboard', JSON.stringify({ sort: 'manual', view: 'grid', board: 1 })); });
  await page.reload();
  await page.waitForSelector('.card .card-prs .prb');
  assert.equal(await page.locator('.card:has-text("Checkout redesign") .card-prs .prb').count(), 2);
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'pr-cards.png') });
  step('cards show the badges under the header');

  // The card: each pull request unfolds on its tab, with its checks and comments.
  await page.click('.card:has-text("Checkout redesign") .card-name');
  await page.click('.b-views [data-view=tabs]');
  const more = page.locator('.b-detail .b-tabrow:has(.prb .num:text("#142")) [data-act=b-prs]');
  assert.equal(await page.locator('.b-detail .prd').count(), 0, 'folded at first');
  await more.click();
  assert.equal(await page.locator('.b-detail .prd').count(), 1);
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'pr-card.png') });
  await more.click();
  assert.equal(await page.locator('.b-detail .prd').count(), 0);
  step('a tab on the card unfolds its pull request');

  // Side panel: compact badges.
  const panel = await ctx.newPage();
  panel.on('pageerror', e => errors.push(e.message));
  await panel.setViewportSize({ width: 380, height: 760 });
  await panel.goto(`chrome-extension://${extId}/panel.html`);
  await panel.evaluate(() => { localStorage.setItem('tabdesk.dashboard', JSON.stringify({ sort: 'manual', view: 'board', board: 1 })); });
  await panel.reload();
  await panel.waitForSelector('.b-row .prb.compact');
  assert.equal((await panel.textContent('.b-row:has-text("Checkout redesign") .b-tabrow .prb.compact:has(.num:text("#142")) .ci')).trim(), '2');
  if (SHOTS) await panel.screenshot({ path: join(SHOTS, 'pr-panel.png') });
  step('the side panel shows compact badges');

  assert.deepEqual(errors, [], 'no page errors');
  step('no page errors');
} finally {
  await ctx.close();
}
