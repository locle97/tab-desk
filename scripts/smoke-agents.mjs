// End-to-end smoke test for agents. Loads the extension in Chromium with Playwright, installs the real
// Claude Code helper with a fake `claude` (test/fixtures/fake-claude-agent.mjs) that prints a stream-json
// session, and drives Settings › Agents, the Delegate sheet and the run on a task's card against a real
// git repo with an origin. GitHub pages are served by Playwright, so nothing leaves this computer.
// Run with: npm run smoke:agents   (SHOTS_DIR=… saves screenshots)

import { mkdtempSync, cpSync, readFileSync, writeFileSync, mkdirSync, chmodSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const SRC = join(ROOT, 'src');
const SHOTS = process.env.SHOTS_DIR;
const step = msg => console.log('✓', msg);
const PR = 'https://github.com/acme/payments/pull/139';
const RUN = 'https://github.com/acme/payments/actions/runs/88231';

// A repo with an origin that has the PR's branch.
const root = mkdtempSync(join(tmpdir(), 'tabdesk-agents-'));
const repo = join(root, 'payments'), origin = join(root, 'origin.git');
const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString().trim();
execFileSync('git', ['init', '-q', '--bare', origin]);
execFileSync('git', ['init', '-q', '-b', 'main', repo]);
git(repo, 'config', 'user.email', 't@t'); git(repo, 'config', 'user.name', 't');
writeFileSync(join(repo, 'README.md'), 'payments\n');
git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'one');
git(repo, 'remote', 'add', 'origin', origin);
git(repo, 'push', '-q', 'origin', 'main');
git(repo, 'checkout', '-qb', 'fix/webhook-retry'); writeFileSync(join(repo, 'retry.ts'), 'x\n'); git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'two'); git(repo, 'push', '-q', 'origin', 'fix/webhook-retry');
git(repo, 'checkout', '-q', 'main');
// Make origin look like GitHub for agent-folder.
git(repo, 'remote', 'set-url', 'origin', 'git@github.com:acme/payments.git');
git(repo, 'config', `url.${origin}.insteadOf`, 'git@github.com:acme/payments.git');

const ext = mkdtempSync(join(tmpdir(), 'tabdesk-ext-'));
cpSync(SRC, ext, { recursive: true });
const mf = JSON.parse(readFileSync(join(ext, 'manifest.json'), 'utf8'));
mf.host_permissions = ['<all_urls>'];
mf.permissions.push('nativeMessaging'); // granted up front: headless Chromium can't answer a permission prompt
writeFileSync(join(ext, 'manifest.json'), JSON.stringify(mf, null, 2));

const userDir = mkdtempSync(join(tmpdir(), 'tabdesk-ud-'));
const ctx = await chromium.launchPersistentContext(userDir, {
  headless: true, channel: 'chromium', args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
  viewport: { width: 1280, height: 900 }, deviceScaleFactor: SHOTS ? 2 : 1,
});
await ctx.route('https://github.com/**', r => r.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html><title>${r.request().url().includes('/actions/') ? 'Run 88231 · webhook e2e failed' : r.request().url().includes('/pull/7') ? 'Add saved cards to checkout by bo · Pull Request #7' : 'Retry payment webhooks by alice · Pull Request #139'}</title><main>GitHub</main>` }));
const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
const extId = new URL(sw.url()).host;

// The real helper, with the fake claude and no gh.
const fake = join(ROOT, 'test', 'fixtures', 'fake-claude-agent.mjs');
chmodSync(fake, 0o755);
const agentsDir = join(root, 'agents');
// A fake GitHub CLI: PR #139 with a failed e2e check, and run 88231 failed.
const gh = join(root, 'gh');
writeFileSync(gh, `#!${process.execPath}
const a = process.argv.slice(2);
if (a[0] === '--version') { console.log('gh version 9.9.9'); process.exit(0); }
const q = a.find(x => x.startsWith('query=')) || '';
const num = +((a.find(x => x.startsWith('number=')) || 'number=0').slice(7));
if (a[0] === 'api' && q) {
  const pr = num === 139
    ? { number: 139, title: 'Retry payment webhooks', url: '${PR}', state: 'OPEN', isDraft: false, headRefName: 'fix/webhook-retry', baseRefName: 'main', author: { login: 'alice' }, reviewThreads: { totalCount: 0, nodes: [] }, comments: { nodes: [] },
        commits: { nodes: [{ commit: { oid: 'abc', statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [{ __typename: 'CheckRun', name: 'test-e2e', status: 'COMPLETED', conclusion: 'FAILURE' }, { __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' }] } } } }] } }
    : { number: 7, title: 'Saved cards', url: 'https://github.com/acme/web/pull/7', state: 'OPEN', isDraft: false, headRefName: 'saved-cards', baseRefName: 'main', author: { login: 'bo' }, reviewThreads: { totalCount: 0, nodes: [] }, comments: { nodes: [] },
        commits: { nodes: [{ commit: { oid: 'def', statusCheckRollup: { state: 'SUCCESS', contexts: { nodes: [{ __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }] } } } }] } };
  console.log(JSON.stringify({ data: { repository: { pullRequest: pr } } }));
  process.exit(0);
}
if (a[0] === 'run' && a[1] === 'view') {
  if (a.includes('--log-failed')) { console.log('test-e2e\\tRun tests\\tExpected retry at 10:00:05, got 10:00:07'); process.exit(0); }
  console.log(JSON.stringify({ databaseId: 88231, number: 412, attempt: 1, name: 'CI', workflowName: 'CI', displayTitle: 'Retry payment webhooks', event: 'pull_request', headBranch: 'fix/webhook-retry', status: 'completed', conclusion: 'failure', url: '${RUN}', jobs: [{ databaseId: 1, name: 'test-e2e', status: 'completed', conclusion: 'failure', steps: [{ name: 'Run tests', status: 'completed', conclusion: 'failure' }] }, { databaseId: 2, name: 'lint', status: 'completed', conclusion: 'success', steps: [] }] }));
  process.exit(0);
}
process.exit(1);
`);
chmodSync(gh, 0o755);
const wrapper = join(root, 'host');
writeFileSync(wrapper, `#!/bin/sh\nTABDESK_AGENTS_DIR=${JSON.stringify(agentsDir)} TABDESK_GH=${JSON.stringify(gh)} FAKE_CLAUDE_STORY=1 FAKE_CLAUDE_DELAY=450 TABDESK_CLAUDE=${JSON.stringify(fake)} exec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(ROOT, 'native-host', 'tab-desk-claude-host.mjs'))} "$@"\n`);
chmodSync(wrapper, 0o755);
const hosts = join(userDir, 'NativeMessagingHosts');
mkdirSync(hosts, { recursive: true });
writeFileSync(join(hosts, 'com.tabdesk.claude_code.json'), JSON.stringify({ name: 'com.tabdesk.claude_code', description: 'test', path: wrapper, type: 'stdio', allowed_origins: [`chrome-extension://${extId}/`] }));

const errors = [];
try {
  for (const u of [PR, RUN, 'https://github.com/acme/web/pull/7']) { const p = await ctx.newPage(); await p.goto(u); }
  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(e.message));
  if (process.env.DEBUG) page.on('console', m => console.log('console', m.type(), m.text()));
  await page.goto(`chrome-extension://${extId}/dashboard.html`);
  await page.evaluate(async ([pr, run]) => {
    const tabs = await chrome.tabs.query({});
    const id = u => tabs.find(t => t.url === u).id;
    const g = await chrome.tabs.group({ tabIds: [id(pr), id(run)] });
    await chrome.tabGroups.update(g, { title: 'Incident 4821', color: 'red' });
    const h = await chrome.tabs.group({ tabIds: [id('https://github.com/acme/web/pull/7')] });
    await chrome.tabGroups.update(h, { title: 'Checkout redesign', color: 'orange' });
  }, [PR, RUN]);
  await page.waitForSelector('.b-row:has-text("Incident 4821")');
  // The PR badge reads the PR with gh (its branch goes to the agent).
  await page.waitForFunction(() => chrome.storage.local.get('prBadges').then(r => r.prBadges?.['acme/payments#139']?.data?.head === 'fix/webhook-retry'), null, { timeout: 30000 });

  /* Settings › Agents: the starter agents; give CI fixer its folder. */
  await page.click('#settingsBtn');
  await page.click('[role=tab][data-tab=agents]');
  await page.waitForSelector('.ag-edit:has-text("CI fixer")');
  assert.equal(await page.locator('.ag-edit').count(), 7, 'seven starter agents');
  await page.click('.ag-edit:has-text("CI fixer") summary');
  await page.fill('.ag-edit:has-text("CI fixer") [data-f=folder]', repo);
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'settings-agents.png') });
  await page.click('[data-m=ok]');
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('Settings saved'));
  const agents = (await page.evaluate(() => chrome.storage.local.get('agents'))).agents;
  assert.equal(agents.find(a => a.name === 'CI fixer').folder, repo);
  step('Settings › Agents lists the starter agents and saves a folder');

  /* Delegate from the open card. */
  const delegate = async () => {
    if (!(await page.isVisible('.b-detail'))) await page.click('.b-row:has-text("Incident 4821") .b-name');
    await page.click('.b-views [data-view=tabs]');
    await page.click('.b-dfoot [data-act=ag-delegate]');
  };
  // The row's button opens the card's chat, ready to type.
  await page.hover('.b-row:has-text("Incident 4821") .b-name');
  await page.locator('.b-row:has-text("Incident 4821") [data-act=b-chat]').dispatchEvent('click');
  await page.waitForFunction(() => document.activeElement?.matches('.ch-field textarea'));
  await delegate();
  await page.waitForSelector('.ag-sheet');
  await page.click('.ag-pick:has-text("CI fixer")');
  assert.equal(await page.inputValue('#agFolder'), repo, 'the agent’s folder');
  assert.ok(await page.isChecked('[data-ctx=pr0]'), 'the PR goes along');
  assert.match(await page.textContent('.ag-ctx'), /fix\/webhook-retry/, 'with its branch from the PR badge');
  await page.fill('#agTask', 'Fix the failing check on PR #139 and push to its branch. Don’t change the public API.');
  await page.dispatchEvent('#agFolder', 'change');
  await page.waitForFunction(() => /acme\/payments/.test(document.querySelector('#agFolderMsg').textContent));
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'delegate-sheet.png') });
  assert.equal(await page.isHidden('#agShared'), true, 'no other agent works in the folder');
  await page.click('[data-m=ok]');
  await page.waitForSelector('.ch-task:has-text("Task for CI fixer")');
  await page.waitForSelector('.ch-now');
  await page.click('.ch-msg [data-act=ch-steps]');
  step('Delegate sheet: agent, task, the PR and run from the tabs, folder checked against the PR’s repo');

  await page.waitForFunction(() => document.querySelectorAll('.ch-steps li').length >= 4);
  assert.match(await page.getAttribute('.b-row:has-text("Incident 4821") .ag-chip', 'aria-label'), /CI fixer · /);
  assert.equal(await page.locator('.b-row.cs-agent:has-text("Incident 4821")').count(), 1, 'a working agent turns the border purple');
  if (SHOTS) await page.locator('body').screenshot({ path: join(SHOTS, 'board-running.png') });
  step('the run shows on the row and its steps on the card while it works');

  await page.waitForSelector('.ch-box.ask', { timeout: 30000 });
  assert.match(await page.textContent('.ch-box.ask'), /STRIPE_TEST_KEY/);
  assert.match(await page.getAttribute('.b-row:has-text("Incident 4821") .ag-chip', 'aria-label'), /CI fixer needs you/);
  if (SHOTS) await page.locator('body').screenshot({ path: join(SHOTS, 'board-needs-you.png') });
  let run = (await page.evaluate(() => chrome.storage.local.get('agentRuns'))).agentRuns[0];
  assert.equal(run.status, 'needs_you');
  const tree = run.tree;
  assert.match(tree, /^incident-4821-/, 'the card’s own worktree');
  assert.equal(run.cwd, join(repo, '.claude', 'worktrees', tree));
  assert.ok(existsSync(join(run.cwd, 'notes.txt')) && !existsSync(join(repo, 'notes.txt')), 'it worked there, not in the folder');
  const sys = readFileSync(join(agentsDir, run.id, 'system.txt'), 'utf8');
  assert.match(sys, /You fix failing CI/);
  assert.match(sys, /git checkout -b worktree-incident-4821-\w+-pr origin\/fix\/webhook-retry/);
  assert.match(sys, /git push origin HEAD:fix\/webhook-retry/);
  const prompt = readFileSync(join(agentsDir, run.id, 'prompt.txt'), 'utf8');
  assert.match(prompt, /Pull request #139 in acme\/payments/);
  step('a question ends the run as Needs you, in the card’s worktree, told the PR’s branch');

  /* Reply: the same session continues. */
  await page.fill('.ch-field textarea', 'Skip the e2e run, push, and let CI check it.');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => /pushed 1 commit/.test(document.querySelector('.ch-msg:last-of-type')?.textContent || ''), null, { timeout: 30000 });
  // The card is open, so the result counts as seen: no green border.
  await page.waitForFunction(() => !document.querySelector('.b-row.cs-done') && document.querySelector('.b-row[aria-expanded="true"]'));
  if (SHOTS) await page.locator('body').screenshot({ path: join(SHOTS, 'board-done.png') });
  run = (await page.evaluate(() => chrome.storage.local.get('agentRuns'))).agentRuns[0];
  assert.ok(Math.abs(run.costUsd - 0.63) < 1e-9);
  step('Reply resumes the session; the result shows on the card');

  /* Open in terminal, then Resolve. */
  await page.click('.ch-msg:last-of-type [data-act=ch-steps]');
  await page.click('.ch-msg:last-of-type [data-act=ag-term]');
  await page.waitForFunction(() => /Copied|claude --resume/.test(document.querySelector('.toast')?.textContent || ''));
  await page.click('.ch-log [data-act=ch-resolve]');
  await page.waitForFunction(() => !document.querySelector('.b-row .ag-chip') && !document.querySelector('.ch-msg'));
  step('Open in terminal copies the resume command; Resolve clears the card');

  /* Several agents on one task at once, in its worktree: the sheet says so, and the second is told who else works there. */
  await delegate();
  await page.waitForSelector('.ag-sheet');
  assert.equal(await page.locator('.ag-also').count(), 0, 'nothing else works on it yet');
  await page.click('.ag-pick:has-text("CI fixer")');
  await page.fill('#agTask', 'Look into the flaky webhook test.');
  await page.click('[data-m=ok]');
  await page.waitForFunction(() => document.querySelectorAll('.ch-now').length === 1);
  await delegate();
  await page.waitForSelector('.ag-sheet');
  assert.match(await page.textContent('.ag-also'), /CI fixer is already working on this task/);
  assert.match(await page.textContent('#agShared'), /CI fixer is working in this worktree too/, 'CI fixer’s own folder');
  await page.click('.ag-pick:has-text("Investigator")');
  await page.fill('#agFolder', repo);
  assert.match(await page.textContent('#agShared'), /CI fixer is working in this worktree too/);
  await page.fill('#agTask', 'Find out why the e2e job is slow.');
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'delegate-shared-folder.png') });
  await page.click('[data-m=ok]');
  await page.waitForFunction(() => document.querySelectorAll('.ch-now').length === 2);
  assert.match(await page.getAttribute('.b-row:has-text("Incident 4821") .ag-chip', 'aria-label'), /2 agents working/);
  assert.equal(await page.locator('.ag-run').count(), 0, 'each run shows once, in the chat');
  if (SHOTS) await page.locator('body').screenshot({ path: join(SHOTS, 'board-two-agents.png') });
  const both = (await page.evaluate(() => chrome.storage.local.get('agentRuns'))).agentRuns.filter(x => !x.resolvedAt);
  assert.equal(both.length, 2);
  assert.ok(both.every(x => x.tree === tree), 'both work in the card’s worktree');
  assert.match(readFileSync(join(agentsDir, both.find(x => x.name === 'Investigator').id, 'system.txt'), 'utf8'), /Other agents \(CI fixer\) are working in this same worktree/);
  step('two agents work on one task at once in its worktree; the sheet warns and the second is told');

  await page.waitForFunction(() => document.querySelectorAll('.ch-box.ask').length === 2, null, { timeout: 40000 });
  for (const name of ['CI fixer', 'Investigator']) {
    await page.click('.ch-who');
    await page.click(`.ch-menu button:has(b:text-is("${name}"))`);
    await page.fill('.ch-field textarea', 'Skip it.');
    await page.keyboard.press('Enter');
  }
  await page.waitForFunction(() => document.querySelectorAll('.ch-msg').length === 4 && !document.querySelector('.ch-now'), null, { timeout: 40000 });
  if (SHOTS) await page.locator('body').screenshot({ path: join(SHOTS, 'board-two-done.png') });
  step('both are answered in the chat, each in its own session');

  /* Delegate a tab to the PR babysitter: starts at once with no task written (its preset on a PR), in the repo's folder, told the PR's branch. */
  const quick = (agentId, url) => page.evaluate(async ([agentId, url]) => {
    const { delegateTabTo } = await import('./lib/quick-run.js');
    const tab = (await chrome.tabs.query({})).find(t => t.url === url);
    const { run, sheet } = await delegateTabTo(tab, agentId);
    const g = (await chrome.tabs.get(tab.id)).groupId;
    return { id: run?.id || '', sheet, group: g >= 0 ? (await chrome.tabGroups.get(g)).title : '' };
  }, [agentId, url]);
  const q = await quick('pr-babysitter', PR);
  assert.ok(q.id, 'a run started');
  await page.waitForSelector('.ch-task:has-text("PR babysitter")');
  run = (await page.evaluate(() => chrome.storage.local.get('agentRuns'))).agentRuns.find(x => x.id === q.id);
  assert.equal(run.name, 'PR babysitter');
  assert.equal(run.group, 'Incident 4821', 'the tab’s own task');
  assert.match(run.task, /Babysit pull request #139 in acme\/payments/);
  assert.equal(run.tree, tree, 'the card’s worktree');
  assert.match(readFileSync(join(agentsDir, run.id, 'system.txt'), 'utf8'), /origin\/fix\/webhook-retry/);
  assert.match(readFileSync(join(agentsDir, run.id, 'prompt.txt'), 'utf8'), /branch fix\/webhook-retry into main/);
  step('delegating a tab to the PR babysitter starts it at once with no task written, on the tab’s task, in its worktree');

  // In Tab Desk: right-click a tab on the card › an agent.
  await page.click('.b-views [data-view=tabs]');
  await page.click('.b-detail .b-tabrow:has-text("Run 88231") .b-tab', { button: 'right' });
  await page.waitForSelector('.ag-menu');
  assert.deepEqual(await page.locator('.ag-menu [data-agent] .n').allTextContents(), ['Assistant', 'CI fixer', 'Review answerer', 'PR babysitter', 'Investigator', 'Deployer', 'Reproducer']);
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'tab-menu.png') });
  await page.click('.ag-menu [data-agent=investigator]');
  await page.waitForFunction(() => /Investigator started on Incident 4821/.test(document.querySelector('.toast')?.textContent || ''));
  assert.equal(await page.locator('.ag-menu').count(), 0);
  run = (await page.evaluate(() => chrome.storage.local.get('agentRuns'))).agentRuns.find(x => x.name === 'Investigator' && /88231/.test(x.task));
  assert.match(run.task, /Find out why GitHub Actions run 88231 in acme\/payments failed/);
  assert.match(readFileSync(join(agentsDir, run.id, 'prompt.txt'), 'utf8'), /GitHub Actions run 88231 in acme\/payments: https:\/\/github\.com\/acme\/payments\/actions\/runs\/88231/);
  step('in Tab Desk, right-click a tab › an agent starts it on that tab');

  // A PR in a repo with no folder yet, in no group: it gets a group, and the sheet opens with the preset filled in.
  const other = 'https://github.com/acme/web/pull/12';
  { const p2 = await ctx.newPage(); await p2.goto(other); }
  const q2 = await quick('pr-babysitter', other);
  assert.equal(q2.id, '');
  assert.equal(q2.sheet, true, 'the sheet must ask for the folder');
  assert.match(q2.group, /^#12/, 'a new group named after the PR');
  await page.goto('about:blank');
  await page.goto(`chrome-extension://${extId}/dashboard.html`);
  await page.click('.b-row:has(.nm:has-text("#12")) .b-tabrow .b-tab', { button: 'right' });
  await page.click('.ag-menu [data-agent=pr-babysitter]');
  await page.waitForSelector('.ag-sheet');
  assert.equal(await page.getAttribute('[data-preset=babysit]', 'aria-pressed'), 'true');
  assert.equal(await page.getAttribute('.ag-pick:has-text("PR babysitter")', 'aria-pressed'), 'true');
  assert.match(await page.inputValue('#agTask'), /Babysit pull request #12 in acme\/web/);
  assert.equal(await page.inputValue('#agFolder'), '', 'asks for the folder once');
  await page.click('[data-preset=why]');
  assert.equal(await page.getAttribute('.ag-pick:has-text("Investigator")', 'aria-pressed'), 'true');
  assert.match(await page.inputValue('#agTask'), /Find out why the checks on pull request #12/);
  await page.click('[data-preset=babysit]');
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'delegate-quick.png') });
  await page.click('[data-m=cancel]');
  step('with no folder for the repo, the tab gets a group and the Delegate sheet opens with that agent and its task; quick tasks switch agent and task');

  assert.deepEqual(errors, []);
  step('no page errors');
} catch (e) {
  if (SHOTS) await Promise.all(ctx.pages().filter(p => p.url().includes('dashboard.html')).map((p, i) => p.screenshot({ path: join(SHOTS, `failed${i || ''}.png`) }).catch(() => {})));
  throw e;
} finally {
  await ctx.close();
}
