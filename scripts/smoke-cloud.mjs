// End-to-end smoke test for agents in the cloud: the setting, the branch a session starts from, picking another one,
// follow-ups, and pushing the card's own commits first.
// Loads the extension in Chromium with the real Claude Code helper and a fake `claude`.
// Run with: npm run smoke:cloud   (SHOTS_DIR=… saves screenshots)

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
const root = mkdtempSync(join(tmpdir(), 'tabdesk-cloud-'));
const repo = join(root, 'payments'), origin = join(root, 'origin.git');
const git = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString().trim();
execFileSync('git', ['init', '-q', '--bare', '-b', 'main', origin]);
execFileSync('git', ['init', '-q', '-b', 'main', repo]);
git(repo, 'config', 'user.email', 't@t'); git(repo, 'config', 'user.name', 't');
writeFileSync(join(repo, 'README.md'), 'payments\n');
git(repo, 'add', '.'); git(repo, 'commit', '-qm', 'one');
git(repo, 'remote', 'add', 'origin', origin);
git(repo, 'push', '-q', 'origin', 'main', 'main:feat/saved-cards', 'main:chore/deps');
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
writeFileSync(wrapper, `#!/bin/sh\nTABDESK_AGENTS_DIR=${JSON.stringify(agentsDir)} TABDESK_GH=/nonexistent FAKE_CLAUDE_DELAY=500 TABDESK_CLAUDE=${JSON.stringify(fake)} FAKE_CLAUDE_LOG=${JSON.stringify(join(root, 'log'))} exec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(ROOT, 'native-host', 'tab-desk-claude-host.mjs'))} "$@"\n`);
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
  await row('Webhook retries').waitFor();
  const logged = () => readFileSync(join(root, 'log'), 'utf8').trim().split('\n').map(l => JSON.parse(l)).filter(l => l.args.includes('--cloud'));
  const send = async text => { await page.fill('.ch-field textarea', text); await page.keyboard.press('Enter'); };
  const both = async name => { await shot(name); if (SHOTS) { await page.emulateMedia({ colorScheme: 'dark' }); await shot(`${name}-dark`); await page.emulateMedia({ colorScheme: 'light' }); } };

  // Settings: one agent moves to the cloud.
  await page.click('#settingsBtn, [data-act=settings], [aria-label="Settings"]');
  await page.click('#setTab-agents');
  const first = page.locator('.ag-edit').first();
  await first.locator('summary').click();
  assert.equal(await first.locator('[data-f=where]').inputValue(), 'local');
  assert.equal(await first.locator('.ag-cloudnote').isVisible(), false);
  await first.locator('[data-f=folder]').fill(repo);
  await first.locator('[data-f=where]').selectOption('cloud');
  assert.equal(await first.locator('.ag-cloudnote').isVisible(), true);
  await both('settings');
  await page.locator('.dialog-foot .btn.primary, .modal .btn.primary').last().click();
  await until('the setting is saved', async () => (await chrome.storage.local.get('agents')).agents?.[0]?.where === 'cloud');
  const { name, id } = await page.evaluate(async () => (await chrome.storage.local.get('agents')).agents[0]);
  step('Settings › Agents: an agent runs in the cloud');

  await row('Webhook retries').locator('.b-name').click();
  await page.click('.ch-who');
  await page.click(`.ch-menu [data-agent="${id}"]`);
  await page.waitForSelector('.ch-local:has-text("doesn’t know the branch of pull request #139")');
  assert.match(await page.textContent('.ch-branch'), /Pick a branch/);
  // The address of a tab doesn't say the branch: this is what Tab Desk keeps once GitHub told it.
  await page.evaluate(async () => {
    const { summarizePr } = await import('/lib/pr.js');
    const data = summarizePr({ data: { repository: { pullRequest: { number: 139, title: 'Retry payment webhooks', url: 'https://github.com/acme/payments/pull/139', state: 'OPEN', isDraft: false, headRefName: 'fix/webhook-retry', baseRefName: 'main', author: { login: 'alice' }, reviewThreads: { totalCount: 0, nodes: [] }, comments: { nodes: [] }, commits: { nodes: [] } } } } }, Date.now());
    const { prBadges = {} } = await chrome.storage.local.get('prBadges');
    await chrome.storage.local.set({ prBadges: { ...prBadges, 'acme/payments#139': { data, at: Date.now() } } });
  });
  await page.waitForSelector('.ch-branch:has-text("fix/webhook-retry")');
  assert.equal(await page.locator('.ch-add').count(), 0, 'no images for the cloud');
  await both('composer');
  await send('Why does the retry fire twice?');
  await page.waitForSelector('.ch-box.cloud a');
  assert.match(await page.textContent('.ch-box.cloud'), /Started in the cloud\s*From fix\/webhook-retry, and it pushes there\./);
  assert.match(await page.getAttribute('.ch-box.cloud a', 'href'), /^https:\/\/claude\.ai\/code\/session_/);
  assert.equal(logged()[0].commit, git(origin, 'rev-parse', 'fix/webhook-retry'));
  assert.equal(git(repo, 'status', '--porcelain'), '');
  assert.equal(git(repo, 'branch', '--show-current'), 'main');
  await both('started');
  step('a cloud agent starts from the pull request’s branch, and the card links to its session');

  await send('Add a test too');
  await page.waitForSelector('.ch-box.cloud:has-text("Sent to its cloud session")');
  assert.equal(logged()[1].args[1], '--cloud');
  step('the next message goes to the same session');

  await page.click('.ch-branch');
  await page.waitForSelector('.ch-menu.branches [data-branch="feat/saved-cards"]');
  assert.deepEqual(await page.locator('.ch-menu.branches [role=option]').evaluateAll(l => l.map(x => x.dataset.branch)), ['fix/webhook-retry', 'main', 'chore/deps', 'feat/saved-cards']);
  await both('branches');
  await page.keyboard.type('cards');
  assert.equal(await page.locator('.ch-menu.branches [role=option]').count(), 1);
  await page.keyboard.press('Enter');
  await page.waitForSelector('.ch-branch:has-text("feat/saved-cards")');
  await send('Try it on this one');
  await page.waitForSelector('.ch-box.cloud:has-text("From feat/saved-cards")');
  assert.equal(logged()[2].commit, git(origin, 'rev-parse', 'feat/saved-cards'));
  assert.match(await page.locator('.ch-box.cloud').last().textContent(), /It pushes to claude\/webhook-retries-/);
  await both('another-branch');
  step('another branch, picked by typing, starts another session there');

  // The card's own worktree has a commit that GitHub doesn't.
  const other = row('Saved cards');
  await page.click('.b-dhead [data-act=b-close]');
  await other.locator('.b-name').click();
  const tree = 'saved-cards-x1';
  git(repo, 'worktree', 'add', '-q', '-b', `worktree-${tree}`, join(repo, '.claude', 'worktrees', tree), 'origin/main');
  const at = join(repo, '.claude', 'worktrees', tree);
  writeFileSync(join(at, 'card.ts'), 'x\n'); git(at, 'add', '.'); git(at, 'commit', '-qm', 'cards');
  await send('Look at this');
  await page.waitForSelector('.ch-box.cloud, .ch-msg');
  await page.evaluate(async ([folder, tree]) => { const { workItems } = await chrome.storage.local.get('workItems'); const i = Object.values(workItems).find(x => x.name === 'Saved cards'); i.trees = { [folder]: tree }; await chrome.storage.local.set({ workItems }); }, [repo, tree]);
  await page.click('.b-dhead [data-act=ch-new], [data-act=ch-new]');
  await page.waitForSelector('.ch-local:has-text("1 commit on this computer isn’t on GitHub")');
  await both('unpushed');
  await page.click('.ch-local [data-act=ch-push]');
  await page.waitForSelector(`.ch-branch:has-text("worktree-${tree}")`);
  await page.waitForSelector('.ch-local', { state: 'detached' });
  assert.equal(git(origin, 'rev-parse', `worktree-${tree}`), git(at, 'rev-parse', 'HEAD'));
  step('commits that aren’t on GitHub are counted, and pushed on a click');

  const panel = await ctx.newPage();
  await panel.setViewportSize({ width: 380, height: 800 });
  await panel.goto(`chrome-extension://${extId}/panel.html`);
  await panel.click('.b-row:has(.nm:text-is("Webhook retries")) .b-name');
  await panel.waitForSelector('.ch-branch');
  assert.equal(await panel.evaluate(() => { const n = document.querySelector('.ch-compose'); return n.scrollWidth <= n.clientWidth; }), true, 'nothing sticks out');
  if (SHOTS) { await panel.waitForTimeout(300); await panel.screenshot({ path: join(SHOTS, 'panel.png') }); }
  step('it fits the side panel');

  assert.deepEqual(errors, []);
  step('no page errors');
} catch (e) {
  if (SHOTS) for (const p of ctx.pages().slice(-1)) await p.screenshot({ path: join(SHOTS, 'failed.png') }).catch(() => {});
  throw e;
} finally {
  await ctx.close();
}
