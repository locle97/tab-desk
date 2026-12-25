// End-to-end smoke test for several cards at work: the team strip, "@" for an agent, two cards at once (agents that
// edit taking turns in one folder), the folder, the agent guide and its memory, a rename, and to-dos from before.
// Loads the extension in Chromium with the real Claude Code helper and a fake `claude`.
// Run with: npm run smoke:work   (SHOTS_DIR=… saves screenshots)

import { mkdtempSync, cpSync, readFileSync, writeFileSync, mkdirSync, chmodSync, rmSync, existsSync } from 'node:fs';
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
const PR7 = 'https://github.com/acme/web/pull/7';

// A repo with an origin that has the PR's branch.
const root = mkdtempSync(join(tmpdir(), 'tabdesk-work-'));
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
  viewport: { width: 1280, height: 1000 }, deviceScaleFactor: SHOTS ? 2 : 1,
});
await ctx.route('https://github.com/**', r => r.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html><title>${r.request().url().includes('/pull/7') ? 'Add saved cards to checkout by bo · Pull Request #7' : 'Retry payment webhooks by alice · Pull Request #139'}</title><main>GitHub</main>` }));
const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
const extId = new URL(sw.url()).host;

const fake = join(ROOT, 'test', 'fixtures', 'fake-claude-agent.mjs');
chmodSync(fake, 0o755);
const agentsDir = join(root, 'agents');
const noTree = join(root, 'no-worktrees'); // while this file is there, the fake claude can't make a worktree
const wrapper = join(root, 'host');
writeFileSync(wrapper, `#!/bin/sh\nTABDESK_AGENTS_DIR=${JSON.stringify(agentsDir)} TABDESK_GH=/nonexistent FAKE_CLAUDE_NO_TREE=${JSON.stringify(noTree)} FAKE_CLAUDE_DELAY=700 TABDESK_CLAUDE=${JSON.stringify(fake)} exec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(ROOT, 'native-host', 'tab-desk-claude-host.mjs'))} "$@"\n`);
chmodSync(wrapper, 0o755);
const hosts = join(userDir, 'NativeMessagingHosts');
mkdirSync(hosts, { recursive: true });
writeFileSync(join(hosts, 'com.tabdesk.claude_code.json'), JSON.stringify({ name: 'com.tabdesk.claude_code', description: 'test', path: wrapper, type: 'stdio', allowed_origins: [`chrome-extension://${extId}/`] }));

const errors = [];
try {
  for (const u of [PR, PR7]) { const p = await ctx.newPage(); await p.goto(u); }
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);
  page.on('pageerror', e => errors.push(e.message));
  if (process.env.DEBUG) page.on('console', m => console.log('console', m.type(), m.text()));
  await page.goto(`chrome-extension://${extId}/dashboard.html`);
  await page.evaluate(async ([a, b]) => {
    const tabs = await chrome.tabs.query({});
    for (const [u, title, color] of [[a, 'Webhook retries', 'red'], [b, 'Saved cards', 'blue']]) {
      const g = await chrome.tabs.group({ tabIds: [tabs.find(t => t.url === u).id] });
      await chrome.tabGroups.update(g, { title, color });
    }
  }, [PR, PR7]);
  const row = name => page.locator(`.b-row:has(.nm:text-is("${name}"))`);
  const runs = () => page.evaluate(() => chrome.storage.local.get('agentRuns').then(r => r.agentRuns || []));
  // waitForFunction takes a promise for a yes, so storage is asked from here.
  const until = async (what, fn, ms = 45000) => { for (const end = Date.now() + ms; ; await page.waitForTimeout(200)) { if (await page.evaluate(fn)) return; if (Date.now() > end) throw new Error(`Timed out: ${what}\n${JSON.stringify(await runs().then(l => l.map(r => [r.name, r.group, r.status, r.error])))}`); } };
  const shot = name => (SHOTS ? page.waitForTimeout(300).then(() => page.screenshot({ path: join(SHOTS, `${name}.png`) })) : null);
  const FIELD = '.ch-field textarea';
  const ask = async text => { await page.fill(FIELD, ''); await page.locator(FIELD).pressSequentially(text, { delay: 5 }); await page.keyboard.press('Enter'); };
  const to = async name => { await page.click('.ch-who'); await page.click(`.ch-menu button:has(b:text-is("${name}"))`); await page.waitForFunction(n => document.querySelector('.ch-who').textContent.includes(n), name); };
  const may = async () => { if (!/Can change/.test(await page.textContent('.ch-mode'))) await page.click('.ch-mode'); await page.waitForSelector('.ch-mode.on'); };
  const folder = async path => { await page.fill('.ch-compose [data-chf]', path); await page.keyboard.press('Enter'); };
  const open = async name => { await row(name).locator('.b-name').click(); await page.waitForFunction(n => document.querySelector('.b-detail .nm')?.textContent === n, name); };
  await row('Webhook retries').waitFor();
  assert.equal(await page.locator('.wk-team .wk-agent').count(), 0, 'nothing to say about ready agents');
  assert.match(await page.textContent('.wk-team'), /7 ready/);
  await page.click('.wk-ready');
  assert.equal(await page.locator('.wk-idle').count(), 7);
  await page.click('.wk-ready');
  step('the team strip shows every agent, ready');

  await open('Webhook retries');
  assert.deepEqual(await page.$$eval('.b-views [role=tab]', ns => ns.map(n => n.dataset.view)), ['chat', 'tabs', 'context']);
  await page.locator(FIELD).pressSequentially('Get the checks green @ci', { delay: 20 });
  await page.waitForSelector('.ch-menu [aria-selected=true]:has-text("CI fixer")');
  // A redraw while you type (a tab changed) keeps the words, the caret and the picker.
  await page.evaluate(() => chrome.tabGroups.query({ title: 'Saved cards' }).then(([g]) => chrome.tabGroups.update(g.id, { color: 'cyan' })));
  await page.waitForTimeout(600);
  assert.equal(await page.inputValue(FIELD), 'Get the checks green @ci');
  assert.equal(await page.evaluate(() => document.activeElement.matches('.ch-field textarea')), true);
  await page.waitForSelector('.ch-menu');
  await shot('mention');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => /CI fixer/.test(document.querySelector('.ch-who').textContent));
  assert.equal((await page.inputValue(FIELD)).trim(), 'Get the checks green');
  await may();
  await page.focus(FIELD);
  await page.keyboard.press('Enter');
  step('typing @ picks an agent, and what you type survives a redraw');

  await page.waitForSelector('.ch-compose .wk-ask-folder');
  await folder(repo);
  await page.waitForSelector('.ch-now');
  step('with no folder known, the card asks once, then starts');

  /* A second card at the same time, in the same repo: each works in its own worktree. On one card, editors take turns. */
  await open('Saved cards');
  await page.waitForSelector('.ch-empty');
  await to('Reproducer');
  await may();
  await ask('Make the problem happen');
  await page.waitForSelector('.ch-compose .wk-ask-folder');
  await folder(repo);
  await until('two cards at work at once', () => chrome.storage.local.get('agentRuns').then(r => r.agentRuns.filter(x => x.status === 'running').length === 2));
  assert.deepEqual((await runs()).map(x => x.tree.replace(/-\w+$/, '')).sort(), ['saved-cards', 'webhook-retries']);
  await to('Deployer');
  await may();
  await ask('Put it on test');
  await page.waitForSelector('.ch-under:has-text("Waiting for Reproducer, which is editing in the same worktree")');
  await to('Investigator');
  await ask('Tell me who built this');
  await page.waitForSelector('.wk-agent.st-working:has-text("Investigator")');
  await shot('two-cards');
  if (SHOTS) { await page.keyboard.press('Escape'); await page.keyboard.press('Escape'); await page.waitForSelector('.b-detail', { state: 'detached' }); await shot('board'); await open('Saved cards'); }
  step('two cards at once: both work, each in its own worktree; on one card a reader starts right away, an editor waits and says for whom');

  await until('every agent to finish', () => chrome.storage.local.get('agentRuns').then(r => r.agentRuns.length === 4 && r.agentRuns.every(x => x.status === 'done')));
  const all = await runs();
  assert.deepEqual(all.map(r => r.name).sort(), ['CI fixer', 'Deployer', 'Investigator', 'Reproducer'], 'each started once');
  const promptOf = name => readFileSync(join(agentsDir, all.find(r => r.name === name).id, 'prompt.txt'), 'utf8');
  assert.match(promptOf('CI fixer'), /^Get the checks green[\s\S]*“Webhook retries”[\s\S]*acme\/payments/);
  assert.match(promptOf('Reproducer'), /acme\/web/);
  step('the one that waited started by itself; each agent got its card’s tab');

  await open('Webhook retries');
  await page.click('.b-views [data-view=tabs]');
  assert.match(await page.textContent('.b-dfoot .wk-folder'), /Agents work in payments on worktree-webhook-retries-/);
  assert.equal(execFileSync('git', ['status', '--porcelain'], { cwd: repo }).toString(), '', 'your folder is as it was');
  await page.click('.b-dfoot [data-act=wk-refolder]');
  await page.fill('.b-dfoot [data-wk=folder]', '/somewhere/else');
  await shot('folder');
  await page.keyboard.press('Escape');
  await page.waitForSelector('.b-dfoot .wk-folder');
  await page.click('.b-dfoot [data-act=wk-refolder]');
  await page.fill('.b-dfoot [data-wk=folder]', `${repo}/`);
  await page.keyboard.press('Enter');
  await until('the new folder', () => chrome.storage.local.get('workItems').then(r => Object.values(r.workItems).some(i => i.folder.endsWith('/'))));
  await page.click('.b-dfoot [data-act=wk-refolder]');
  await page.fill('.b-dfoot [data-wk=folder]', repo);
  await page.click('.b-dfoot [data-act=wk-folder]');
  await page.waitForSelector('.b-dfoot .wk-folder');
  step('the folder can be changed on the card');

  /* The card's worktree: removed only without uncommitted work, switched off, and what happens when it can't be made. */
  const toast = async re => { await page.waitForFunction(s => new RegExp(s).test(document.querySelector('.toast')?.textContent || ''), re.source); };
  const at = (await runs()).find(x => x.name === 'CI fixer').cwd;
  await page.click('.b-dfoot [data-act=wk-refolder]');
  await shot('worktree');
  await page.click('.b-dfoot [data-act=wk-untree]');
  await toast(/uncommitted changes, so it stays/);
  git(at, 'add', '.'); git(at, 'commit', '-qm', 'work');
  await page.click('.b-dfoot [data-act=wk-untree]');
  await toast(/Worktree removed. Its branch worktree-webhook-retries-\w+ stays/);
  assert.ok(!existsSync(at));
  step('the worktree is removed from the card, but never with uncommitted work');

  writeFileSync(noTree, '');
  await page.click('.b-views [data-view=chat]');
  await ask('Look at it once more');
  await page.waitForSelector('.ch-box.bad:has-text("Error creating worktree")');
  await shot('worktree-failed');
  await page.click('.ch-msg [data-act=ch-infolder]');
  await until('the answer from the folder', () => chrome.storage.local.get('agentRuns').then(r => r.agentRuns[0].tree === '' && r.agentRuns[0].status === 'done'));
  assert.equal((await runs())[0].cwd, repo);
  rmSync(noTree);
  await page.click('.b-views [data-view=tabs]');
  assert.match(await page.textContent('.b-dfoot .wk-folder'), /Agents work right in payments/);
  await page.click('.b-dfoot [data-act=wk-refolder]');
  assert.equal(await page.isChecked('[data-act=wk-intree]'), false);
  await page.click('[data-act=wk-intree]');
  await until('the worktree back on', () => chrome.storage.local.get(['workItems', 'workInFolder']).then(r => Object.values(r.workItems).some(i => i.inFolder === false) && !Object.keys(r.workInFolder).length));
  await page.waitForSelector('[data-act=wk-intree]:checked');
  await page.click('.b-dfoot [data-act=wk-folder]');
  await page.waitForSelector('.b-dfoot .wk-folder');
  step('when the worktree can’t be made the chat says why, and one click works in the folder instead; the card switches back');

  /* The guide: your instructions, what tabs are for, a project's context and memory reach the agent; what it learns comes back. */
  await page.click('.b-dfoot [data-act=wk-guide]');
  await page.waitForSelector('#setPanel-guide:not([hidden])');
  assert.equal(await page.inputValue('#gdProject'), repo, 'opened on the card’s project');
  assert.match(await page.inputValue('#gdAll'), /^\/\/ This is the whole system prompt[\s\S]*# Who you are[\s\S]*# How to finish/);
  assert.ok(!(await page.isVisible('#gdReset')) && !(await page.isVisible('#gdMissing')));
  await page.locator('#gdAll').evaluate(n => n.closest('label').scrollIntoView());
  await shot('guide-default');
  const own = (await page.inputValue('#gdAll')).replace('# My words and rules\n', '# My words and rules\nA “story” is a Jira ticket. Write commit messages in English.\n');
  await page.fill('#gdAll', 'Be quick.');
  await page.waitForSelector('#gdMissing li:has-text("NOT DONE:")');
  await shot('guide-missing');
  await page.click('#gdReset');
  assert.match(await page.inputValue('#gdAll'), /# Who you are/);
  await page.fill('#gdAll', own);
  await page.click('#gdOpen');
  assert.deepEqual(await page.$$eval('.gd-tab [data-f=pattern]', ns => ns.map(n => n.value)), ['github.com']);
  await page.fill('.gd-tab [data-f=about]', 'Code review: read the PR with gh');
  await page.click('#gdAdd');
  await page.fill('.gd-tab:last-child [data-f=pattern]', 'grafana.acme.dev');
  await page.fill('.gd-tab:last-child [data-f=about]', 'Production metrics, only look');
  await page.fill('#gdContext', 'Payments API. Staging is deployed from the develop branch.');
  await page.fill('#gdFact', 'The e2e suite needs Node 22.');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.gd-mem li');
  await shot('guide');
  await page.click('.gd-preview summary');
  await page.waitForFunction(() => /A “story” is a Jira ticket[\s\S]*grafana\.acme\.dev: Production metrics[\s\S]*develop branch[\s\S]*needs Node 22[\s\S]*# Your job: Assistant/.test(document.querySelector('#gdPreview').textContent));
  assert.deepEqual(await page.$$eval('.gd-part header b', ns => ns.map(n => n.textContent)), ['Instructions for every agent', 'What your tabs are for', 'What agents should know about payments', 'What agents remember', 'Assistant’s own instructions']);
  await page.selectOption('#gdAs', { label: 'Investigator' });
  await page.waitForSelector('.gd-part:has-text("without changing anything")');
  await page.locator('.gd-part').first().scrollIntoViewIfNeeded();
  await page.locator('.gd-preview').evaluate(n => n.scrollIntoView());
  await shot('guide-preview');
  await page.click('[data-m=ok]');
  await page.click('.b-views [data-view=tabs]');
  await page.waitForSelector('.b-detail .b-about:has-text("Code review")');
  await page.click('.b-views [data-view=chat]');
  await to('Investigator');
  await ask('Please learn how to test, see https://grafana.acme.dev/d/1.');
  await page.waitForSelector('.ch-learned:has-text("Start Docker")', { timeout: 30000 });
  const learner = await page.evaluate(() => chrome.storage.local.get('agentRuns').then(r => r.agentRuns.find(x => /Please learn/.test(x.task)).id));
  const sys = readFileSync(join(agentsDir, learner, 'system.txt'), 'utf8'), task = readFileSync(join(agentsDir, learner, 'prompt.txt'), 'utf8');
  assert.doesNotMatch(sys, /^\/\//m, 'your notes stay yours');
  assert.match(sys, /story” is a Jira ticket[\s\S]*develop branch[\s\S]*- The e2e suite needs Node 22/);
  assert.match(task, /acme\/payments: https:\/\/github\.com\/acme\/payments\/pull\/139.*What it’s for: Code review/);
  assert.match(task, /A link in the task: https:\/\/grafana\.acme\.dev\/d\/1\. What it’s for: Production metrics/);
  await until('the memory', () => chrome.storage.local.get('agentMemory').then(r => Object.values(r.agentMemory)[0].length === 2));
  await shot('learned');
  await page.click('.b-views [data-view=tabs]');
  await page.click('.b-dfoot [data-act=wk-guide]');
  await page.waitForFunction(() => document.querySelectorAll('.gd-mem li').length === 2);
  assert.deepEqual(await page.$$eval('.gd-mem li', ns => ns.map(n => `${n.querySelector('input').value}|${n.querySelector('span').textContent}`)), ['Start Docker before npm test, or 12 tests fail.|Investigator', 'The e2e suite needs Node 22.|You'], 'a secret isn’t kept');
  await shot('guide-memory');
  await page.click('.gd-mem li:last-child button');
  await page.click('[data-m=ok]');
  await until('the forgotten note to go', () => chrome.storage.local.get('agentMemory').then(r => Object.values(r.agentMemory)[0].length === 1));
  step('the agent guide reaches the agent: instructions, what tabs are for, context and memory; it adds what it learns, and you can forget it');

  /* A rename keeps everything. To-dos from before the chat go away; their agents' work moves to the chat. */
  await page.evaluate(() => chrome.tabGroups.query({ title: 'Webhook retries' }).then(([g]) => chrome.tabGroups.update(g.id, { title: 'Webhooks v2' })));
  await row('Webhooks v2').waitFor();
  await until('the rename to reach the runs', () => chrome.storage.local.get(['workItems', 'agentRuns']).then(r => Object.values(r.workItems).some(i => i.name === 'Webhooks v2') && !r.agentRuns.some(x => x.group === 'Webhook retries')));
  await page.click('.b-views [data-view=chat]');
  assert.ok(await page.locator('.ch-msg').count() >= 2);
  await page.evaluate(async () => {
    const { workItems, agentRuns } = await chrome.storage.local.get(['workItems', 'agentRuns']);
    const i = Object.values(workItems).find(x => x.name === 'Webhooks v2');
    const old = { ...agentRuns[0], id: 'old-run', name: 'Deployer', agentId: 'deployer', group: i.name, task: 'Deploy it', result: 'Deployed from a to-do.', itemId: undefined, chat: undefined, chatId: undefined, answers: undefined, resolvedAt: undefined, seen: false, created: Date.now(), endedAt: Date.now() };
    i.todos = [{ id: 't1', text: 'Deploy it', agentId: 'deployer', agentName: 'Deployer', state: 'done', runId: 'old-run' }, { id: 't2', text: 'Later', agentId: 'ci-fixer', agentName: 'CI fixer', state: 'queued', folder: i.folder }];
    await chrome.storage.local.set({ workItems, agentRuns: [old, ...agentRuns] });
  });
  await page.waitForSelector('.ch-msg:has-text("Deployed from a to-do.")');
  await until('the to-dos to retire', () => chrome.storage.local.get('workItems').then(r => Object.values(r.workItems).every(i => !i.todos) && Object.values(r.workItems).some(i => i.oldTodos?.length === 2)));
  await page.waitForTimeout(1500);
  assert.equal((await runs()).filter(r => ['starting', 'running'].includes(r.status)).length, 0, 'a to-do that waited doesn’t start');
  step('renaming the group keeps its chat; to-dos from before retire, and their agents’ work shows in the chat');

  assert.deepEqual(errors, []);
  step('no page errors');
} catch (e) {
  if (SHOTS) for (const p of ctx.pages().slice(-1)) await p.screenshot({ path: join(SHOTS, 'failed.png') }).catch(() => {});
  throw e;
} finally {
  await ctx.close();
}
