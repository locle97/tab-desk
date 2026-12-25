// End-to-end smoke test for a card's chat: asking, live steps, a message sent while it works, a formatted
// answer, "Fix it", "@" for another agent that knows what was said, a question, Stop and the full page.
// Loads the extension in Chromium with the real Claude Code helper and a fake `claude`.
// Run with: npm run smoke:chat   (SHOTS_DIR=… saves screenshots)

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
writeFileSync(wrapper, `#!/bin/sh\nTABDESK_AGENTS_DIR=${JSON.stringify(agentsDir)} TABDESK_GH=/nonexistent FAKE_CLAUDE_DELAY=500 TABDESK_CLAUDE=${JSON.stringify(fake)} exec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(ROOT, 'native-host', 'tab-desk-claude-host.mjs'))} "$@"\n`);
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
  // waitForFunction takes a promise for a yes, so storage is asked from here.
  const until = async (what, fn, ms = 45000) => { for (const end = Date.now() + ms; ; await page.waitForTimeout(200)) { if (await page.evaluate(fn)) return; if (Date.now() > end) throw new Error(`Timed out: ${what}\n${JSON.stringify((await chat()).map(m => [m.from, m.text?.slice(0, 80), m.state, m.error]))}`); } };
  const shot = name => (SHOTS ? page.waitForTimeout(300).then(() => page.screenshot({ path: join(SHOTS, `${name}.png`) })) : null);
  const chat = () => page.evaluate(() => chrome.storage.local.get('cardChats').then(r => Object.values(r.cardChats || {})[0]?.msgs || []));
  const ask = async text => { await page.fill('.ch-field textarea', ''); await page.locator('.ch-field textarea').pressSequentially(text, { delay: 5 }); await page.keyboard.press('Enter'); };
  const idle = n => page.waitForFunction(k => document.querySelectorAll('.ch-msg:not(:has(.ch-now))').length >= k && !document.querySelector('.ch-now'), n, { timeout: 40000 });
  await row('Webhook retries').waitFor();
  await row('Webhook retries').locator('.b-name').click();
  await page.waitForSelector('.ch-empty button:has-text("#139")');
  assert.match(await page.textContent('.ch-mode'), /Can change files/, 'a new chat may change files');
  assert.equal((await page.textContent('.ch-model')).trim(), 'Sonnet', 'a new chat starts on the agent’s model');
  await shot('empty');
  await page.click('.ch-empty button >> nth=0');
  await page.waitForSelector('#chMsg-x, .ch-compose .wk-ask-folder');
  await page.locator('[data-chf]').fill(join(root, 'nope'));
  await page.keyboard.press('Enter');
  await page.waitForSelector('.toast:has-text("doesn’t exist")').catch(() => {});
  assert.ok(await page.isVisible('[data-chf]'));
  await page.locator('[data-chf]').fill(repo);
  await page.keyboard.press('Enter');
  await page.waitForSelector('.ch-now');
  await idle(1);
  step('a suggested question asks for the folder once, then the agent answers');

  assert.match(await page.textContent('.ch-usage'), /^Chat size \d+k of 200k\s*\$0\.12 so far\s*Open in terminal$/);
  assert.match(await page.getAttribute('.ch-ctx', 'title'), /^Assistant uses \d+% of what it can hold/);
  await page.click('.ch-got:has-text("Assistant started with this card’s tabs.") [data-act=ch-got]');
  await page.waitForSelector('.ch-first:has-text("First input: 43,705 tokens")');
  assert.match(await page.textContent('.ch-first'), /(About \d+k|Less than 1k) from Tab Desk[\s\S]*About 4\dk from Claude Code[\s\S]*the split is an estimate/);
  await shot('usage');
  await page.click('.ch-got [data-act=ch-got]');
  assert.match(await page.getAttribute('.ch-usage [data-act=ag-term]', 'title'), /Assistant’s session[\s\S]*\/context[\s\S]*\/usage[\s\S]*claude --resume \S+$/);
  await page.click('.ch-usage [data-act=ag-term]');
  await page.waitForFunction(() => /\/context or \/usage|claude --resume/.test(document.querySelector('.toast')?.textContent || ''));
  await shot('terminal');
  // Once the run has settled nothing else writes it, so its context can be set (under the lock the app uses).
  await until('the run settles', async () => (await chrome.storage.local.get('agentRuns')).agentRuns.every(r => r.status === 'done'));
  const setContext = n => page.evaluate(n => navigator.locks.request('tabdesk-runs', async () => {
    const { agentRuns } = await chrome.storage.local.get('agentRuns');
    await chrome.storage.local.set({ agentRuns: agentRuns.map(r => ({ ...r, context: n })) });
  }), n);
  await setContext(170000);
  await page.waitForSelector('.ch-ctx.high:has-text("170k of 200k, nearly full")');
  await shot('usage-high');
  await setContext(45000);
  await page.waitForSelector('.ch-ctx:not(.high)');
  step('under the message box: how full the agent’s context is, and what the chat has cost; a nearly full one stands out');

  await page.click('.ch-mode');
  await page.waitForSelector('.ch-mode:not(.on)');
  await ask('Why is it slow? Look at the check');
  await page.waitForSelector('.ch-msg .ch-tools:has-text("so far")');
  await page.locator('.ch-field textarea').pressSequentially('and look at the pric');
  await page.waitForSelector('.ch-send:not(.stop)');
  await page.waitForFunction(() => /^(?:Reading|Searching|Running|Editing|Checking)/.test(document.querySelector('.ch-now b')?.textContent || ''));
  assert.match(await row('Webhook retries').locator('.wk-line1 .ag-chip').textContent(), /(?:Reading|Searching|Running|Editing|Checking) /, 'the card says what the agent is doing');
  await shot('working');
  await page.waitForTimeout(1500);
  assert.equal(await page.inputValue('.ch-field textarea'), 'and look at the pric', 'what you type survives the live steps');
  await page.keyboard.type('ing rules');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.ch-under:has-text("reads this after its current step")', { timeout: 10000 });
  await shot('joined');
  await page.waitForSelector('.md table', { timeout: 40000 });
  await idle(2);
  assert.equal(await page.locator('.ch-you').count(), 3);
  assert.equal(await page.locator('.ch-msg').count(), 2, 'one answer to both messages');
  const md = page.locator('.ch-msg:last-of-type .md');
  assert.deepEqual(await md.evaluate(n => ['h4', 'table', 'ol ul', '.ln.add', '.ln.del', '.hl-s', 'blockquote', 'a[href$="/issues/139"]', 'a[href*="/actions/runs/88231"]'].map(q => !!n.querySelector(q))), Array(9).fill(true));
  assert.doesNotMatch(await page.textContent('.ch-log'), /ASK NEXT|```|\*\*/);
  assert.equal(await page.evaluate(() => { const n = document.querySelector('.b-detail'); return n.scrollWidth <= n.clientWidth && [...n.querySelectorAll('.ch-in, .ch-body, .md')].every(x => x.scrollWidth <= x.clientWidth + 1); }), true, 'wide content scrolls in its own box');
  await shot('answer-top');
  await page.locator('.ch-log').evaluate(n => { n.scrollTop = n.scrollHeight; });
  await shot('answer');
  if (SHOTS) { await page.emulateMedia({ colorScheme: 'dark' }); await shot('answer-dark'); await page.emulateMedia({ colorScheme: 'light' }); }
  step('steps show live, a message sent meanwhile joins the answer, and the answer is formatted');

  /* Marking text survives; the steps and Copy work. */
  await page.click('.ch-msg:last-of-type [data-act=ch-steps]');
  await page.waitForSelector('.ch-msg:last-of-type .ch-steps li:has-text("Ran gh run view")');
  await page.click('.ch-msg:last-of-type [data-act=ch-steps]');
  await page.evaluate(() => { const p = document.querySelector('.ch-msg:last-of-type .md p'); getSelection().selectAllChildren(p); return chrome.storage.local.set({ boardGroups: {} }); });
  await page.waitForTimeout(500);
  assert.match(await page.evaluate(() => String(getSelection())), /real bug/);
  await page.evaluate(() => getSelection().removeAllRanges());
  assert.match(await page.textContent('.ch-mode'), /Look only/);
  assert.deepEqual(await page.$$eval('.ch-acts button', ns => ns.map(n => n.textContent)), ['Fix it', 'Does it only happen with two codes?', 'When did this start?']);
  await page.click('.ch-acts button:has-text("two codes")');
  await idle(3);

  /* "Fix it" lets it change files; "Look only" was kept until then. */
  await page.click('.ch-model');
  await page.waitForSelector('.ch-menu.models p:has-text("at full price")');
  assert.deepEqual(await page.$$eval('.ch-menu.models b', ns => ns.map(n => n.textContent)), ['Haiku', 'Sonnet now', 'Opus']);
  await shot('models');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('.ch-model').textContent.trim() === 'Opus' && !document.querySelector('.ch-menu'));
  await ask('why again');
  await idle(4);
  await page.click('.ch-acts [data-act=ch-fix]');
  await page.waitForFunction(() => /Can change files/.test(document.querySelector('.ch-mode').textContent));
  await idle(5);
  const runs = () => page.evaluate(() => chrome.storage.local.get('agentRuns').then(r => r.agentRuns));
  let all = await runs();
  assert.equal(all.length, 1, 'one session for the whole talk');
  assert.equal(all[0].level, 'push');
  assert.equal(all[0].model, 'opus', 'the model you picked, kept for the next message');
  assert.deepEqual((await chat()).filter(m => m.from === 'agent').map(m => m.level), ['push', 'read', 'read', 'read', 'push']);
  step('follow-up buttons, another model, and Fix it, which lets it change files in the same session');

  /* Another agent joins with @, and knows what was said. */
  await page.locator('.ch-field textarea').pressSequentially('@inv');
  await page.waitForSelector('.ch-menu [aria-selected=true]:has-text("Investigator")');
  await shot('picker');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => /Investigator/.test(document.querySelector('.ch-who').textContent) && document.querySelector('.ch-field textarea').value === '');
  assert.match(await page.textContent('.ch-mode'), /Look only/);
  await page.keyboard.type('please ask me something');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.ch-msg:last-of-type .ch-box.ask', { timeout: 30000 });
  all = await runs();
  const inv = all.find(r => r.name === 'Investigator');
  assert.match(readFileSync(join(agentsDir, inv.id, 'prompt.txt'), 'utf8'), /please ask me something[\s\S]*Webhook retries[\s\S]*acme\/payments[\s\S]*# Said in this chat so far[\s\S]*Assistant: [\s\S]*real bug/);
  await page.click('.ch-got:has-text("Investigator joined") [data-act=ch-got]');
  await page.waitForSelector('.ch-got li:has-text("earlier messages, word for word")');
  await shot('question');
  await page.waitForFunction(() => !document.querySelector('.b-row.cs-run'));
  assert.equal(await page.locator('.b-row.cs-ask').count(), 1);
  await ask('Use the one in 1Password');
  await idle(7);
  assert.equal(await page.locator('.b-row.cs-ask').count(), 0);
  await ask('@Assistant thanks, sum up');
  await page.waitForSelector('.ch-now');
  await idle(8);
  assert.match(readFileSync(join(agentsDir, all.find(r => r.name === 'Assistant').id, 'events.jsonl'), 'utf8'), /# Said in this chat that you haven’t seen[\s\S]*Investigator/);
  step('@ brings in another agent, each knows what the others said, and a question is answered in the chat');

  await ask('sleep');
  await page.waitForSelector('.ch-send.stop');
  await page.waitForSelector('.ch-msg .ch-tools:has-text("so far")');
  await page.click('.ch-send.stop');
  await page.waitForSelector('.ch-box:has-text("Stopped by you")', { timeout: 20000 });
  await page.waitForSelector('.ch-acts button:has-text("Continue")');

  /* The whole page. */
  await page.click('[data-act=b-full]');
  await page.waitForSelector('.b-detail.full .p-tabs .b-tabrow');
  await shot('full');
  if (SHOTS) { await page.emulateMedia({ colorScheme: 'dark' }); await shot('full-dark'); await page.emulateMedia({ colorScheme: 'light' }); }
  await page.keyboard.press('Escape');
  await page.waitForFunction(() => !document.querySelector('.b-detail.full'));
  step('stop, and the full page with the tabs beside the chat');

  /* New lines and images. */
  const field = page.locator('.ch-field textarea');
  await field.fill('');
  await field.pressSequentially('look at');
  await page.keyboard.press('Alt+Enter');
  await page.keyboard.type('this');
  await page.keyboard.press('Shift+Enter');
  await page.keyboard.type('too');
  assert.equal(await field.inputValue(), 'look at\nthis\ntoo');
  const paste = (text = '') => field.evaluate(async (el, text) => {
    const c = new OffscreenCanvas(2400, 1200), g = c.getContext('2d');
    g.fillStyle = '#e8edf4'; g.fillRect(0, 0, 2400, 1200); g.fillStyle = '#b3261e'; g.font = 'bold 260px sans-serif'; g.fillText('Total 80.00', 300, 700);
    const d = new DataTransfer();
    d.items.add(new File([await c.convertToBlob()], 'x.png', { type: 'image/png' }));
    if (text) d.setData('text/plain', text);
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData: d, bubbles: true, cancelable: true }));
  }, text);
  await paste('A1\tB1');
  await paste(); await page.waitForSelector('.ch-thumbs img[src^=blob]');
  await paste(); await page.waitForFunction(() => document.querySelectorAll('.ch-thumbs img').length === 2);
  await page.click('.ch-thumbs [data-act=ch-no-pic] >> nth=0');
  await page.waitForFunction(() => document.querySelectorAll('.ch-thumbs img').length === 1);
  assert.equal(await field.inputValue(), 'look at\nthis\ntoo');
  await shot('image');
  let count = await page.locator('.ch-msg').count();
  await page.keyboard.press('Enter');
  await idle(count + 1);
  await page.waitForFunction(() => { const i = [...document.querySelectorAll('.ch-you .ch-pic img')].at(-1); return i?.complete && i.naturalWidth === 2000; });
  assert.match(await page.textContent('.ch-msg:last-of-type .md'), /look at \(1 image: image\/png\)/);
  assert.equal(await page.locator('.ch-thumbs').count(), 0);
  assert.ok(await page.locator('.ch-log').evaluate(n => n.scrollHeight - n.scrollTop - n.clientHeight) < 4, 'the chat stays at its end');
  await shot('image-sent');
  step('Alt+Enter makes a new line, and a pasted image reaches the agent');

  /* History. */
  const before = (await chat()).length;
  await page.click('.b-views [data-act=ch-new]');
  await page.waitForSelector('.ch-empty');
  await page.reload();
  await row('Webhook retries').locator('.b-name').click();
  await page.waitForSelector('.ch-empty');
  // Two chats that may change files take turns in the folder; one that only looks works on beside the other.
  assert.match(await page.textContent('.ch-mode'), /Can change files/, 'so may the next new chat');
  assert.equal((await page.textContent('.ch-model')).trim(), 'Sonnet', 'and it is back on the default model');
  await page.click('.ch-mode');
  await page.waitForSelector('.ch-mode:not(.on)');
  await ask('sleep on a second topic');
  await page.waitForSelector('.ch-now');
  await page.click('.b-views [data-act=ch-history]');
  await page.waitForFunction(() => document.querySelectorAll('.ch-line').length === 2 && document.querySelector('.ch-line em'));
  await shot('history');
  if (SHOTS) { await page.emulateMedia({ colorScheme: 'dark' }); await shot('history-dark'); await page.emulateMedia({ colorScheme: 'light' }); }
  await page.keyboard.type('pricing disc');
  await page.waitForFunction(() => document.querySelectorAll('.ch-line').length === 1);
  await shot('history-search');
  await page.click('.ch-line [data-act=ch-open]');
  await page.waitForSelector('.md table');
  assert.equal(await page.locator('.ch-now').count(), 0, 'the other chat’s agent works on there');
  assert.equal((await chat()).length, before);
  await shot('history-opened');
  count = await page.locator('.ch-msg').count();
  await ask('@Assistant one more thing');
  await idle(count + 1);
  const talks = (await runs()).filter(r => r.name === 'Assistant');
  assert.equal(talks.length, 2, 'the old chat went on in its own session');
  await page.click('.b-views [data-act=ch-history]');
  await page.click('.ch-line:has(em) [data-act=ch-open]');
  await page.click('.ch-send.stop');
  await page.waitForSelector('.ch-box:has-text("Stopped by you")', { timeout: 20000 });
  await page.click('.b-views [data-act=ch-history]');
  await page.click('.ch-line [data-act=ch-del]');
  await page.waitForFunction(() => document.querySelectorAll('.ch-line').length === 1);
  await page.click('.toast [data-undo]');
  await page.waitForFunction(() => document.querySelectorAll('.ch-line').length === 2);
  await page.click('.b-views [data-act=ch-history]');
  await page.click('.b-views [data-act=ch-new]');
  await page.waitForSelector('.ch-empty');
  step('New chat keeps the old one; History finds it, opens it and goes on in the same session');

  /* Resolve: from the chat, from the card, and what takes it back. */
  const card = row('Webhook retries'), badge = () => ctx.serviceWorkers()[0].evaluate(() => chrome.action.getBadgeText({}));
  await ask('@Assistant is it done?');
  await page.waitForSelector('.ch-now');
  assert.equal(await page.locator('[data-act=ch-resolve]').count(), 0, 'not while an agent works');
  await idle(1);
  await page.waitForSelector('.ch-done [data-act=ch-resolve]');
  await card.locator('.wk-resolve').waitFor();
  await shot('resolve');
  await page.click('.ch-done [data-act=ch-resolve]');
  await page.waitForSelector('.ch-empty');
  await card.locator('.wk-line1 button').first().waitFor({ state: 'detached' });
  assert.doesNotMatch(await card.getAttribute('class'), / cs-/);
  await page.click('.toast [data-undo]');
  await card.locator('.wk-resolve').waitFor();
  await page.waitForSelector('.ch-you:has-text("is it done?")');
  await page.click('.b-detail [data-act=b-close]');
  await page.waitForFunction(() => !document.querySelector('.b-detail'));
  await shot('resolve-card');
  await card.locator('.wk-resolve').click();
  await card.locator('.wk-line1 button').first().waitFor({ state: 'detached' });
  assert.equal(await page.locator('.b-detail').count(), 0, 'the card stays closed');
  assert.equal(await badge(), '');
  await shot('resolved');
  await card.locator('.b-name').click();
  await page.click('.b-views [data-act=ch-history]');
  await page.waitForSelector('.ch-line:has-text("is it done?") .ch-ok');
  await shot('history-resolved');
  await page.click('.ch-line:has-text("is it done?") [data-act=ch-open]');
  await page.waitForSelector('.ch-old:has-text("You resolved this chat")');
  await ask('and now?');
  await page.waitForSelector('.ch-now');
  assert.equal(await page.locator('.ch-old').count(), 0);
  await idle(2);
  await card.locator('.wk-resolve').waitFor();
  await page.click('.b-views [data-act=ch-new]');
  await card.locator('.wk-line1 button').first().waitFor({ state: 'detached' });
  step('Resolve clears the card and keeps the chat under History, Undo brings it back, and writing in it opens it again');

  /* An agent asks before it uses something new. */
  await page.click('.ch-field textarea');
  await ask('look in jira');
  await page.waitForSelector('.ch-box.perm:has-text("Assistant wants to use Jira")');
  await card.locator('.ag-chip.st-ask:has-text("Needs your OK")').waitFor();
  assert.equal(await page.getAttribute('.ch-field textarea', 'placeholder'), 'Or tell it what to do instead');
  await shot('perm');
  await page.check('.ch-box.perm [data-permwide]');
  await page.click('.ch-box.perm button:has-text("Always allow")');
  await page.waitForSelector('.toast:has-text("Everything in Jira")');
  await page.waitForSelector('.ch-box.perm:has-text("wants to run a command")');
  assert.match(await page.textContent('.ch-box.perm'), /npm test -- checkout[\s\S]*covers commands that start with npm test\./);
  await page.waitForSelector('.ch-told .ok:has-text("You always allow this")');
  await shot('perm-command');
  if (SHOTS) { await page.emulateMedia({ colorScheme: 'dark' }); await shot('perm-dark'); await page.emulateMedia({ colorScheme: 'light' }); }
  await page.click('.ch-box.perm button:has-text("Don’t allow")');
  await page.waitForSelector('.ch-msg:last-of-type:has-text("I searched Jira and did not run the tests.")');
  await ask('jira once more');
  await page.waitForSelector('.ch-box.perm:has-text("npm test")');
  assert.equal(await page.locator('.ch-told li').count(), 0, 'Jira isn’t asked about again');
  await ask('skip the tests');
  await page.waitForSelector('.ch-msg:last-of-type:has-text("Also read: skip the tests")', { timeout: 30000 });
  await page.evaluate(() => localStorage.setItem('tabdesk.settingsTab', 'allowed'));
  await page.evaluate(() => [...document.querySelectorAll('button')].find(b => /^\s*Settings\s*$/.test(b.textContent)).click());
  await page.waitForSelector('.pm-list li:has-text("Everything in Jira")');
  await shot('perm-settings');
  await page.click('[data-pmdrop]');
  await page.waitForSelector('[data-pmback]');
  await page.click('.dialog-foot [data-m=ok]');
  await until('the rule is gone', async () => (await chrome.storage.local.get('agentAllowed')).agentAllowed.length === 0);
  await page.click('.b-views [data-act=ch-new]');
  step('an agent asks before Jira and a command: always, no, and a message instead; Settings lists what is always allowed');

  const panel = await ctx.newPage();
  panel.on('pageerror', e => errors.push(e.message));
  await panel.setViewportSize({ width: 380, height: 760 });
  await panel.goto(`chrome-extension://${extId}/panel.html`);
  await panel.locator('.b-row:has(.nm:text-is("Webhook retries")) .b-name').click();
  await panel.fill('.ch-field textarea', 'why?');
  await panel.keyboard.press('Enter');
  await panel.waitForSelector('.md table', { timeout: 30000 });
  await panel.waitForTimeout(500);
  if (SHOTS) await panel.screenshot({ path: join(SHOTS, 'panel.png') });
  assert.equal(await panel.isVisible('.ch-usage'), true);
  assert.equal(await panel.evaluate(() => { const n = document.querySelector('.ch-row'), s = n.querySelector('.ch-send'), m = n.querySelector('.ch-model span'); return m.scrollWidth <= m.clientWidth && n.scrollWidth <= n.clientWidth && s.getBoundingClientRect().right <= n.getBoundingClientRect().right + 1; }), true, 'the row under the field fits');
  assert.equal(await panel.evaluate(() => { const n = document.querySelector('.b-detail'); return n.scrollWidth <= n.clientWidth && document.querySelector('.ch-in').scrollWidth <= document.querySelector('.ch-in').clientWidth; }), true);
  step('the side panel has the same chat, and nothing sticks out');

  /* "Chat about this page", on a tab without a group. The menu itself and opening the panel need a real click. */
  const cart = await ctx.newPage();
  await cart.goto('https://github.com/acme/shop/issues/12');
  const bg = ctx.serviceWorkers()[0];
  await bg.evaluate(async () => {
    const [tab] = await chrome.tabs.query({ url: 'https://github.com/acme/shop/issues/12' });
    chrome.contextMenus.onClicked.dispatch({ menuItemId: 'chat:words', selectionText: 'the total is wrong', pageUrl: tab.url }, tab);
  });
  await panel.bringToFront();
  await panel.waitForSelector('.ch-about:has-text("the total is wrong")');
  await panel.waitForTimeout(300);
  if (SHOTS) await panel.screenshot({ path: join(SHOTS, 'page.png') });
  await panel.fill('.ch-field textarea', 'Is it?');
  await panel.keyboard.press('Enter');
  await panel.waitForSelector('[data-chf]');
  await panel.fill('[data-chf]', repo);
  await panel.keyboard.press('Enter');
  await panel.waitForSelector('.ch-you .ch-under:has-text("the total is wrong")');
  await panel.waitForSelector('.ch-msg .md', { timeout: 40000 });
  const asked = (await runs()).find(r => r.task === 'Is it?');
  assert.match(readFileSync(join(agentsDir, asked.id, 'prompt.txt'), 'utf8'), /^Is it\?\n\n# The page I mean\n.*issues\/12\nThe words I marked there:\n> the total is wrong/);
  step('"Chat about" a page opens its card’s chat with the page and the marked words in it');

  /* The card's context: written by agents, opened by the next chat. */
  await page.bringToFront();
  await row('Saved cards').locator('.b-name').click();
  await page.click('.b-views [data-view=context]');
  await page.waitForSelector('.cx-none:has-text("Nothing to remember yet")');
  await shot('context-empty');
  await page.click('.b-views [data-view=chat]');
  await ask('Why is the total wrong?');
  await page.waitForSelector('[data-chf]');
  await page.fill('[data-chf]', repo);
  await page.keyboard.press('Enter');
  await page.waitForSelector('.ch-msg .md table', { timeout: 15000 });
  await page.waitForSelector('.ch-done');
  const noteOf = title => page.evaluate(async t => Object.values((await chrome.storage.local.get('cardContext')).cardContext || {}).flatMap(c => c.notes).find(n => n.title === t) || null, title);
  await page.click('.ch-msg [data-act=ch-save]');
  await page.waitForSelector('.ch-wrote.now:has-text("Assistant is writing the note")');
  assert.equal(await page.locator('.ch-msg').count(), 1, 'the save isn’t a message of its own');
  await shot('context-saving');
  await page.waitForSelector('.ch-msg .ch-wrote:has-text("Saved to context: Why the second discount is wrong")', { timeout: 15000 });
  assert.equal(await page.locator('.ch-msg').count(), 1);
  const inView = sel => page.locator(sel).last().evaluate(n => { const a = n.getBoundingClientRect(), b = n.closest('.ch-log').getBoundingClientRect(); return a.top >= b.top - 1 && a.bottom <= b.bottom + 1; });
  assert.equal(await inView('.ch-wrote'), true, 'saving leaves you where you were');
  assert.equal(await page.locator('.ch-you').count(), 1);
  assert.equal(await page.locator('.ch-acts [data-act=ch-next]').count(), 2, 'the answer keeps its questions');
  await page.waitForSelector('.b-views [data-view=context]:has-text("Context 1")');
  await shot('context-saved');
  step('Save to context under an answer: its agent writes the note in its own words, shown under that answer');

  // Words you mark.
  const li = page.locator('.ch-msg .md li:has-text("one after the other")').last();
  await li.scrollIntoViewIfNeeded();
  const box = await li.boundingBox();
  await page.mouse.move(box.x + 2, box.y + box.height / 2); await page.mouse.down(); await page.mouse.move(box.x + 210, box.y + box.height / 2, { steps: 5 }); await page.mouse.up();
  await page.waitForSelector('.ch-mark');
  await shot('context-mark');
  await page.click('.ch-mark');
  await page.waitForSelector('.ch-wrote:has-text("How codes stack")', { timeout: 15000 });
  assert.equal(await page.locator('.ch-mark').count(), 0);
  await page.click('.ch-wrote:has-text("How codes stack") [data-act=ch-unwrite]');
  await page.waitForSelector('.ch-wrote:has-text("How codes stack")', { state: 'detached' });
  assert.equal(await noteOf('How codes stack'), null);
  step('marked words can be saved too, and Undo takes a note back');

  await ask('Wrap up please');
  await page.waitForSelector('.ch-wrote:has-text("Updated in context: Where it stands")', { timeout: 15000 });
  await page.waitForSelector('.ch-wrote:has-text("Retries may take up to 8 seconds")');
  assert.doesNotMatch(await page.textContent('.ch-log'), /CARD NOW|CONTEXT NOTE|END NOTE/);
  assert.equal(await inView('.ch-wrote'), true, 'and the new answer is in view');
  await shot('context-wrote');
  await page.click('.ch-wrote:has-text("Retries may take") [data-act=cx-show]');
  await page.waitForSelector('.b-detail.v-context .cx-note:has-text("Retries") .cx-body');
  assert.match(await page.textContent('.cx-now'), /It waits for a review from alice\.\s*Assistant, /);
  assert.equal(await page.locator('.cx-note').count(), 2);
  assert.equal(await page.locator('.p-context :is(input, textarea)').count(), 0, 'nobody types here');
  await shot('context-tab');
  step('an agent keeps the context by itself, and the card’s Context tab shows it');

  await page.click('.cx-note:has-text("Retries") [data-act=cx-forget]');
  await page.waitForSelector('.toast:has-text("Forgotten: Retries may take up to 8 seconds")');
  await page.waitForFunction(() => document.querySelectorAll('.cx-note').length === 1);
  await page.click('.toast [data-undo]');
  await page.waitForFunction(() => document.querySelectorAll('.cx-note').length === 2);
  await page.click('.cx-note:has-text("Retries") [data-act=cx-discuss]');
  await page.waitForSelector('.ch-about:has-text("Retries may take up to 8 seconds")');
  await shot('context-discuss');
  await page.click('.ch-about [data-act=ch-no-page]');
  step('a note can be forgotten (and brought back), or go with your next message');

  await page.click('[data-act=ch-new]');
  await page.waitForSelector('.ch-empty:has-text("starts with this card’s context and tabs")');
  await ask('Pick up the fix');
  await page.waitForSelector('.ch-got:has-text("Assistant started with this card’s context.")', { timeout: 15000 });
  await page.waitForSelector('.ch-msg .md:has-text("Done.")', { timeout: 15000 });
  await page.click('.ch-got [data-act=ch-got]');
  await page.waitForFunction(() => document.querySelectorAll('.ch-notes b').length === 2);
  await page.waitForSelector('.ch-first:has-text("First input: 43,705 tokens")');
  assert.match(await page.textContent('.ch-first'), /(About \d+k|Less than 1k) from Tab Desk[\s\S]*About 4\dk from Claude Code[\s\S]*the split is an estimate/);
  await shot('context-new-chat');
  const picked = (await runs()).find(r => r.task === 'Pick up the fix');
  const given = readFileSync(join(agentsDir, picked.id, 'prompt.txt'), 'utf8');
  assert.match(given, /# This card’s context[^\n]*\nWhere it stands \(Assistant, [\d-]+\): The fix is in #139/);
  const file = /- Why the second discount is wrong \([^)]*\): (\S+\.md)/.exec(given)[1];
  assert.match(readFileSync(file, 'utf8'), /The fix belongs in `cart\/discounts\.js`/);
  await page.click('.b-views [data-view=context]');
  await page.click('.cx-note:has-text("Why the second") .cx-head');
  await page.click('.cx-note:has-text("Why the second") [data-act=cx-from]');
  await page.waitForSelector('.b-detail.v-chat .ch-msg .md table');
  await page.click('.b-dhead [data-act=b-full]');
  await page.waitForSelector('.b-detail.full .p-context .cx-now');
  await shot('context-full');
  await page.click('.b-dhead [data-act=b-full]');
  step('a new chat starts from the context, shows which notes it opened, and a note leads back to its chat');

  await panel.bringToFront();
  if (await panel.isVisible('.b-detail')) await panel.click('.b-dhead [data-act=b-close]');
  await panel.click('.b-row:has(.nm:text-is("Saved cards")) .b-name');
  await panel.click('.b-views [data-view=context]');
  await panel.waitForSelector('.cx-note');
  assert.equal(await panel.evaluate(() => { const n = document.querySelector('.b-side'); return n.scrollWidth <= n.clientWidth && document.querySelector('.b-views').scrollWidth <= document.querySelector('.b-views').clientWidth; }), true);
  if (SHOTS) { await panel.emulateMedia({ colorScheme: 'dark' }); await panel.waitForTimeout(300); await panel.screenshot({ path: join(SHOTS, 'context-panel-dark.png') }); }
  await page.bringToFront();

  // A guide of your own that doesn't ask for it.
  await page.evaluate(() => chrome.storage.local.set({ agentGuide: { v: 2, instructions: 'Be brief.', tabs: [], projects: {} } }));
  await page.click('.b-views [data-view=context]');
  await page.click('.cx-ask [data-act=cx-guide]');
  await page.waitForSelector('.cx-ask', { state: 'detached' });
  assert.match(await page.evaluate(async () => (await chrome.storage.local.get('agentGuide')).agentGuide.instructions), /^Be brief\.\n\n# The card's context/);
  step('a guide of your own gets the part about the context on a click');

  assert.deepEqual(errors, []);
  step('no page errors');
} catch (e) {
  if (SHOTS) for (const p of ctx.pages().slice(-1)) await p.screenshot({ path: join(SHOTS, 'failed.png') }).catch(() => {});
  throw e;
} finally {
  await ctx.close();
}
