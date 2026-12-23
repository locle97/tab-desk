// End-to-end smoke test for work items: to-dos you hand to agents with "@", the queue
// (two cards at once, agents that edit taking turns in one folder), answering, checking and notes.
// Loads the extension in Chromium with the real Claude Code helper and a fake `claude`.
// Run with: npm run smoke:work   (SHOTS_DIR=… saves screenshots)

import { mkdtempSync, cpSync, readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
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
const wrapper = join(root, 'host');
writeFileSync(wrapper, `#!/bin/sh\nTABDESK_AGENTS_DIR=${JSON.stringify(agentsDir)} TABDESK_GH=/nonexistent FAKE_CLAUDE_DELAY=700 TABDESK_CLAUDE=${JSON.stringify(fake)} exec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(ROOT, 'native-host', 'tab-desk-claude-host.mjs'))} "$@"\n`);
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
  const items = () => page.evaluate(() => chrome.storage.local.get('workItems').then(r => Object.values(r.workItems || {})));
  // waitForFunction takes a promise for a yes, so storage is asked from here.
  const until = async (what, fn, ms = 45000) => { for (const end = Date.now() + ms; ; await page.waitForTimeout(200)) { if (await page.evaluate(fn)) return; if (Date.now() > end) throw new Error(`Timed out: ${what}\n${JSON.stringify((await items()).map(i => i.todos.map(t => [t.text, t.agentName, t.state, t.error])))}`); } };
  const shot = name => (SHOTS ? page.waitForTimeout(300).then(() => page.screenshot({ path: join(SHOTS, `${name}.png`) })) : null);
  const add = async text => { await page.fill('.wk [data-wk=add]', ''); await page.locator('.wk [data-wk=add]').pressSequentially(text, { delay: 5 }); await page.keyboard.press('Enter'); };
  const open = async name => { await row(name).locator('.b-name').click(); await page.click('.b-views [data-view=todos]'); };
  await row('Webhook retries').waitFor();
  assert.equal(await page.locator('.wk-team .wk-agent').count(), 7);
  assert.match(await page.textContent('.wk-team'), /7 ready/);
  step('the team strip shows every agent, ready');

  await open('Webhook retries');
  await page.locator('.wk [data-wk=add]').pressSequentially('Get the checks green @ci', { delay: 20 });
  await page.waitForSelector('.wk-pick');
  assert.match(await page.textContent('.wk-pick [aria-selected=true]'), /CI fixer/);
  // A redraw while you type (a tab changed) keeps the words, the caret and the picker.
  await page.evaluate(() => chrome.tabGroups.query({ title: 'Saved cards' }).then(([g]) => chrome.tabGroups.update(g.id, { color: 'cyan' })));
  await page.waitForTimeout(600);
  assert.equal(await page.inputValue('.wk [data-wk=add]'), 'Get the checks green @ci');
  assert.equal(await page.evaluate(() => document.activeElement.dataset.wk), 'add');
  await page.waitForSelector('.wk-pick');
  await shot('mention');
  await page.keyboard.press('Enter');
  assert.equal(await page.inputValue('.wk [data-wk=add]'), 'Get the checks green @CI fixer ');
  await page.keyboard.press('Enter');
  step('typing @ picks an agent, and what you type survives a redraw');

  await page.waitForSelector('.wk-ask-folder');
  await page.fill('.wk [data-wk=folder]', repo);
  await page.keyboard.press('Enter');
  await page.waitForSelector('.wk-todo.st-run');
  step('with no folder known, the card asks once, then starts');

  await page.locator('.wk [data-wk=add]').pressSequentially('Watch it until it can merge @PR babysitter');
  await page.check('[data-wkafter]');
  await page.click('.wk [data-act=wk-add]');
  await page.waitForSelector('.wk-todo.st-wait:has-text("Waiting for CI fixer")');
  await add('Tell Dana about the change');
  await page.waitForFunction(() => document.querySelectorAll('.wk-todo').length === 3);
  await shot('card-working');

  /* A second card at the same time, in the same folder: it takes its turn. */
  await open('Saved cards');
  await page.waitForFunction(() => document.querySelector('.wk') && !document.querySelector('.wk-todo'));
  await shot('empty-card');
  await page.click('.wk-quick [data-agent=reproducer]');
  await page.waitForSelector('.wk-ask-folder');
  await page.fill('.wk [data-wk=folder]', repo);
  await page.keyboard.press('Enter');
  await page.waitForSelector('.wk-todo.st-wait:has-text("editing in the same folder")');
  await add('Why was this built? @Investigator');
  await page.waitForSelector('.wk-todo.st-run:has-text("Why was this built")');
  await page.waitForSelector('.wk-agent.st-working:has-text("Investigator")');
  await shot('two-cards');
  if (SHOTS) { await page.keyboard.press('Escape'); await page.keyboard.press('Escape'); await page.waitForSelector('.b-detail', { state: 'detached' }); await shot('board'); await open('Saved cards'); }
  step('two cards at once: a reader starts right away, an editor in the same folder waits and says for whom');

  await until('every agent to finish', () => chrome.storage.local.get('workItems').then(r => Object.values(r.workItems).flatMap(i => i.todos).filter(t => t.agentId).every(t => t.state === 'done')));
  const all = await items();
  const runs = await page.evaluate(() => chrome.storage.local.get('agentRuns').then(r => r.agentRuns));
  assert.deepEqual(runs.map(r => r.name).sort(), ['CI fixer', 'Investigator', 'PR babysitter', 'Reproducer'], 'each to-do started once');
  const promptOf = name => readFileSync(join(agentsDir, runs.find(r => r.name === name).id, 'prompt.txt'), 'utf8');
  assert.match(promptOf('CI fixer'), /# Your to-do\nGet the checks green[\s\S]*“Webhook retries”[\s\S]*acme\/payments/);
  assert.match(promptOf('PR babysitter'), /What teammates found[\s\S]*- CI fixer: Done\. Wrote notes\.txt/);
  assert.match(promptOf('Reproducer'), /acme\/web/);
  step('the queue finished them all by itself; each agent got the tab and what teammates found');

  assert.equal(all.find(i => i.name === 'Webhook retries').todos[2].state, 'open', 'yours is still yours');
  await page.waitForFunction(() => /4 to check/.test(document.querySelector('.dash-count').textContent));
  assert.match(await row('Webhook retries').locator('.wk-count').textContent(), /2\/3/);
  await open('Webhook retries');
  await shot('to-check');
  await page.locator('.wk-todo:has-text("Get the checks green") [data-act=wk-ok]').click();
  await page.locator('.wk-todo:has-text("Tell Dana") [data-act=wk-tick]').click();
  await page.waitForFunction(() => document.querySelectorAll('.wk-todo.st-done').length === 2);
  await page.locator('.wk-todo:has-text("Watch it until") [data-act=wk-open]').click();
  await page.waitForSelector('.wk-todo:has-text("Watch it until") .ag-run .ag-steps');
  await shot('todo-open');
  step('done to-dos wait for your check; Looks right, your own tick, and a click opens the work');

  /* A question: orange border, answered on the to-do. */
  await add('Please ask me something @Investigator');
  await page.waitForSelector('.wk-todo.st-ask', { timeout: 30000 });
  assert.equal(await page.locator('.b-row.cs-ask').count(), 1);
  assert.match(await page.textContent('.wk-todo.st-ask .wk-said'), /STRIPE_TEST_KEY/);
  await shot('question');
  if (SHOTS) {
    await page.emulateMedia({ colorScheme: 'dark' }); await shot('question-dark'); await page.emulateMedia({ colorScheme: 'light' });
    await page.setViewportSize({ width: 1720, height: 1000 }); await shot('wide'); await page.setViewportSize({ width: 1280, height: 1000 });
  }
  await page.fill('.wk-todo.st-ask [data-wk=reply]', 'Use the one in 1Password');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.wk-todo.st-check:has-text("Please ask me")', { timeout: 30000 });
  step('a question turns the border orange and is answered on the to-do');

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
  await page.click('.b-views [data-view=todos]');
  await add('Please learn how to test, see https://grafana.acme.dev/d/1. @Investigator');
  await page.waitForSelector('.wk-todo.st-check:has-text("Please learn")', { timeout: 30000 });
  const learner = await page.evaluate(() => chrome.storage.local.get('agentRuns').then(r => r.agentRuns.find(x => /Please learn/.test(x.task)).id));
  const sys = readFileSync(join(agentsDir, learner, 'system.txt'), 'utf8'), task = readFileSync(join(agentsDir, learner, 'prompt.txt'), 'utf8');
  assert.doesNotMatch(sys, /^\/\//m, 'your notes stay yours');
  assert.match(sys, /story” is a Jira ticket[\s\S]*develop branch[\s\S]*- The e2e suite needs Node 22/);
  assert.match(task, /acme\/payments: https:\/\/github\.com\/acme\/payments\/pull\/139.*What it’s for: Code review/);
  assert.match(task, /A link in the task: https:\/\/grafana\.acme\.dev\/d\/1\. What it’s for: Production metrics/);
  await until('the memory', () => chrome.storage.local.get('agentMemory').then(r => Object.values(r.agentMemory)[0].length === 2));
  await page.click('.wk-todo:has-text("Please learn") [data-act=wk-open]');
  await page.waitForSelector('.ag-out:has-text("Remembered for next time"):has-text("Start Docker")');
  await shot('learned');
  await page.click('.b-dfoot [data-act=wk-guide]');
  await page.waitForFunction(() => document.querySelectorAll('.gd-mem li').length === 2);
  assert.deepEqual(await page.$$eval('.gd-mem li', ns => ns.map(n => `${n.querySelector('input').value}|${n.querySelector('span').textContent}`)), ['Start Docker before npm test, or 12 tests fail.|Investigator', 'The e2e suite needs Node 22.|You'], 'a secret isn’t kept');
  await shot('guide-memory');
  await page.click('.gd-mem li:last-child button');
  await page.click('[data-m=ok]');
  await until('the forgotten note to go', () => chrome.storage.local.get('agentMemory').then(r => Object.values(r.agentMemory)[0].length === 1));
  await page.click('.wk-todo:has-text("Please learn") [data-act=wk-remove]');
  step('the agent guide reaches the agent: instructions, what tabs are for, context and memory; it adds what it learns, and you can forget it');

  /* Stop, edit, remove; a rename keeps everything. */
  await add('sleep @Investigator');
  await page.click('.wk-todo.st-run:has-text("sleep") [data-act=wk-open]');
  await page.click('.wk-todo.st-run [data-act=wk-stop]');
  await page.waitForSelector('.wk-todo.st-fail:has-text("sleep")', { timeout: 20000 });
  await page.click('.wk-todo.st-fail [data-act=wk-edit]');
  await page.fill('[data-wk=edit]', 'Write the changelog');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.wk-todo.st-mine:has-text("Write the changelog")');
  if (!(await page.isVisible('.wk-todo.st-mine [data-act=wk-remove]'))) await page.click('.wk-todo.st-mine [data-act=wk-open]');
  await page.click('.wk-todo.st-mine [data-act=wk-remove]');
  await page.waitForFunction(() => !/Write the changelog/.test(document.querySelector('.wk-list').textContent));
  await page.evaluate(() => chrome.tabGroups.query({ title: 'Webhook retries' }).then(([g]) => chrome.tabGroups.update(g.id, { title: 'Webhooks v2' })));
  await row('Webhooks v2').waitFor();
  await until('the rename to reach the to-dos', () => chrome.storage.local.get(['workItems', 'agentRuns']).then(r => Object.values(r.workItems).some(i => i.name === 'Webhooks v2') && !r.agentRuns.some(x => x.group === 'Webhook retries')));
  assert.equal(await page.locator('.wk-todo').count(), 4);
  step('stop, edit and remove a to-do; renaming the group keeps its to-dos and runs');

  assert.deepEqual(errors, []);
  step('no page errors');
} catch (e) {
  if (SHOTS) for (const p of ctx.pages().slice(-1)) await p.screenshot({ path: join(SHOTS, 'failed.png') }).catch(() => {});
  throw e;
} finally {
  await ctx.close();
}
