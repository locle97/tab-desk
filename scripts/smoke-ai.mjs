// End-to-end smoke test for AI summaries. Loads the extension in Chromium with Playwright.
// Headless Chromium has no on-device model and we don't want real Gemini or Claude calls, so the page gets
// fake `LanguageModel` / `Summarizer` globals and fake Gemini and Claude endpoints. Everything else
// (permissions, page reading, saved summaries, statuses, rules, settings, the UI) is the real code.
// Run with: npm run smoke:ai

import { createServer } from 'node:http';
import { mkdtempSync, cpSync, readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
const SHOTS = process.env.SHOTS_DIR;
const step = msg => console.log('✓', msg);

let liveText = 'The first version of this page.';
const server = createServer((req, res) => {
  res.setHeader('content-type', 'text/html');
  const body = req.url === '/live' ? `<main><h1>Live page</h1><p>${liveText}</p></main>`
    : req.url === '/issue/7'
    ? `<meta name="user-login" content="me-user"><main><h1>Fix the login page</h1><span class="State">Open</span><dl><dt>Assignee</dt><dd>me-user</dd><dt>Labels</dt><dd>bug</dd></dl><p>Long discussion that says Closed and Merged many times. ${'Closed. Merged. '.repeat(40)}</p></main>`
    : req.url === '/long'
    ? `<main><h1>Long read</h1><span class="State" title="Status: Merged">Merged</span><article><p>One comment</p></article><div class="reviewers"><svg class="octicon octicon-check-circle-fill color-fg-success" aria-hidden="true"><path d="M0 0"/></svg> reviewer-ann <svg class="octicon octicon-dot-fill fgColor-attention" aria-hidden="true"></svg> ci-build <button aria-label="Re-request review"><svg class="octicon octicon-sync"></svg></button><clipboard-copy aria-label="Copy code"><svg class="octicon octicon-check color-fg-success"></svg></clipboard-copy><button><svg class="octicon octicon-git-pull-request-closed"></svg> Close pull request</button></div>${Array.from({ length: 60 }, (_, i) => `<p>Paragraph ${i} ${'lorem ipsum '.repeat(30)}</p>`).join('')}<form><h3 class="status-heading">Pull request successfully merged and closed</h3></form></main>`
    : `<nav>Site menu</nav><main><h1>${req.url}</h1><p>The secret phrase on ${req.url} is purple-otter.</p></main><footer>Footer</footer>`;
  res.end(`<!doctype html><html lang="en"><title>Page ${req.url}</title>${body}`);
}).listen(0);
const port = server.address().port;
const U = p => `http://localhost:${port}${p}`;

// The AI APIs as the helper sees them (it adds keys from the keychain and calls these instead, through
// TABDESK_API_ORIGIN). Same answers as the in-page fakes below.
const apiSeen = [];
const apiServer = createServer((req, res) => {
  let raw = '';
  req.on('data', d => raw += d).on('end', () => {
    const body = raw ? JSON.parse(raw) : null;
    apiSeen.push({ url: req.url, headers: req.headers, body });
    if (req.url.startsWith('/v1/systemone')) {
      if (req.headers.authorization !== 'Bearer jev-test-key') { res.writeHead(401); res.end('{"detail":"Invalid API key"}'); return; }
      const st = String(body?.state || '');
      const q = Object.keys(body?.questions || { state: 1 })[0];
      const done = q === 'verdict' ? 'ready' : 'met';
      const [choice, confidence] = /JEV-DONE/.test(st) ? [done, 0.95] : /JEV-UNSURE/.test(st) ? [done, 0.4] : ['not_yet', 0.9];
      res.end(JSON.stringify({ model: 'jev-1.14.0', answers: { [q]: { type: 'choice', choice, confidence, probabilities: { [choice]: confidence } } }, usage: { input_tokens: 1000, output_tokens: 5 } }));
      return;
    }
    if (req.url.startsWith('/v1beta/')) {
      if (req.headers['x-goog-api-key'] !== 'good-key') { res.writeHead(400); res.end('{"error":{"message":"API key not valid."}}'); return; }
      if (req.url.includes('/models?')) { res.end('{"models":[]}'); return; }
      const ev = t => `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: t }] } }] })}\n\n`;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(body.generationConfig?.responseMimeType === 'application/json' ? ev('{"facts": "", ') : ev('This group is about **keychain** testing. '));
      setTimeout(() => res.end(body.generationConfig?.responseMimeType === 'application/json' ? ev('"summary": "A tab sentence through the keychain. Extra."}') : ev('Extra sentence.')), 30);
      return;
    }
    res.writeHead(404); res.end('{}');
  });
}).listen(0);
const keychainFile = join(mkdtempSync(join(tmpdir(), 'tabdesk-kc-')), 'keychain.json');
const keychain = () => { try { return JSON.parse(readFileSync(keychainFile, 'utf8')); } catch { return {}; } };
/** Everything Tab Desk stored, as one string: no API key may appear in it. */
const storedText = page => page.evaluate(async () => JSON.stringify([await chrome.storage.local.get(null), await chrome.storage.sync.get(null)]));

// Injected into every page before its scripts run. Only acts on the extension page.
function fakes() {
  if (location.protocol !== 'chrome-extension:') return;
  const ai = window.__ai = { calls: [], fetches: [], state: { lm: localStorage.getItem('__fakeLm') || 'downloadable' } };
  const needGesture = () => { if (ai.state.lm !== 'available' && !navigator.userActivation.isActive) throw new DOMException('needs a click', 'NotAllowedError'); };
  class FakeLM {
    static async availability() { return ai.state.lm; }
    static async create(o) {
      needGesture();
      for (const f of [0.25, 0.5, 1]) o.monitor?.({ addEventListener: (_, cb) => cb({ loaded: f, total: 1 }) });
      ai.state.lm = 'available';
      localStorage.setItem('__fakeLm', 'available');
      return new FakeLM(o);
    }
    constructor(o) { this.o = o; }
    async clone() { return new FakeLM(this.o); }
    async prompt(text, opts = {}) {
      ai.calls.push({ system: this.o.initialPrompts?.[0]?.content || '', text, json: !!opts.responseConstraint });
      if (/write instructions for an AI that summarizes/.test(this.o.initialPrompts?.[0]?.content || '')) {
        return 'Here you go:\n```\nThis page is: a test page.\nFacts: the secret phrase.\nSummary: say the secret phrase.\n```';
      }
      if (opts.responseConstraint) {
        const what = /purple-otter/.test(text) ? 'mentions purple-otter' : 'no page text';
        return JSON.stringify({ facts: '', summary: `Local summary ${what}. A second sentence that should be dropped.` });
      }
      return 'This group is about local testing of tabs. Another sentence.';
    }
    destroy() {}
  }
  window.LanguageModel = FakeLM;
  window.Summarizer = { availability: async () => 'unavailable' };
  const realFetch = window.fetch.bind(window);
  window.fetch = async (url, init = {}) => {
    if (String(url).startsWith('https://generativelanguage.googleapis.com/')) {
      const body = init.body ? JSON.parse(init.body) : null;
      ai.fetches.push({ url: String(url), headers: init.headers, body });
      if (init.headers?.['x-goog-api-key'] === 'bad') return new Response(JSON.stringify({ error: { message: 'API key not valid.' } }), { status: 400 });
      if (String(url).includes('/models?')) return new Response('{"models":[]}', { status: 200 });
      const ev = t => `data: ${JSON.stringify({ candidates: [{ content: { parts: [{ text: t }] } }] })}\n\n`;
      const out = body.generationConfig?.responseMimeType === 'application/json'
        ? ev('{"facts": "", ') + ev('"summary": "A cloud tab sentence from Gemini. Extra."}')
        : ev('This group is about **cloud** testing. ') + ev('Extra sentence.');
      return new Response(out, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    if (String(url).startsWith('https://api.anthropic.com/')) {
      const body = init.body ? JSON.parse(init.body) : null;
      ai.fetches.push({ url: String(url), headers: init.headers, body });
      if (init.headers?.['x-api-key'] === 'bad') return new Response(JSON.stringify({ type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } }), { status: 401 });
      if (String(url).includes('/v1/models')) return new Response('{"data":[]}', { status: 200 });
      const ev = t => `event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: t } })}\n\n`;
      const end = 'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n';
      const fmt = body.output_config?.format;
      const out = fmt
        ? ev('{"facts": "", ') + ev('"summary": "A cloud tab sentence from Claude. Extra."}')
        : ev('This group is about **Claude** testing. ') + ev('Extra sentence.');
      return new Response(out + end, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    if (String(url).startsWith('https://api.typesafe.ai/')) {
      const body = init.body ? JSON.parse(init.body) : null;
      ai.fetches.push({ url: String(url), headers: init.headers, body });
      if (init.headers?.authorization === 'Bearer bad') return new Response('{"detail":"Invalid API key"}', { status: 401 });
      const st = String(body?.state || '');
      const q = Object.keys(body?.questions || { state: 1 })[0];
      const done = q === 'verdict' ? 'ready' : 'met';
      const [choice, confidence] = /JEV-DONE/.test(st) ? [done, 0.95] : /JEV-UNSURE/.test(st) ? [done, 0.4] : ['not_yet', 0.9];
      return new Response(JSON.stringify({ model: 'jev-1.14.0', answers: { [q]: { type: 'choice', choice, confidence, probabilities: { [choice]: confidence } } }, usage: { input_tokens: 1000, output_tokens: 5 } }), { status: 200 });
    }
    return realFetch(url, init);
  };
}

async function launch(ext) {
  const userDir = mkdtempSync(join(tmpdir(), 'tabdesk-ai-'));
  const ctx = await chromium.launchPersistentContext(userDir, {
    headless: true,
    channel: 'chromium',
    args: [`--disable-extensions-except=${ext}`, `--load-extension=${ext}`],
    viewport: { width: 1280, height: 900 },
  });
  await ctx.addInitScript(fakes);
  const sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
  return { ctx, extId: new URL(sw.url()).host, userDir };
}

/**
 * Install the real Claude Code helper (native-host/) for this test browser, with a fake `claude` that
 * answers like `claude -p --output-format json`. Chromium reads user-level native messaging hosts from
 * <user data dir>/NativeMessagingHosts on Linux.
 */
function installFakeClaudeCode(userDir, extId) {
  const dir = mkdtempSync(join(tmpdir(), 'tabdesk-cc-'));
  const fake = join(dir, 'claude');
  writeFileSync(fake, `#!${process.execPath}
const fs = require('fs');
const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('9.9.9 (Claude Code)'); process.exit(0); }
let input = '';
process.stdin.on('data', d => input += d).on('end', () => {
  const sys = fs.readFileSync(args[args.indexOf('--system-prompt-file') + 1], 'utf8');
  fs.appendFileSync(${JSON.stringify(join(dir, 'calls.jsonl'))}, JSON.stringify({ args, sys, input }) + '\\n');
  const result = /Say OK/.test(input) ? 'OK'
    : /Reply with JSON only, in this order/.test(sys) ? '{"facts": "", "summary": "A tab sentence from Claude Code. Extra.", "status": "idle"}'
    : 'This group is about Claude Code testing. Extra sentence.';
  console.log(JSON.stringify({ type: 'result', is_error: false, result, modelUsage: { 'claude-haiku-5-5': {} },
    usage: { input_tokens: 4, output_tokens: 50, cache_read_input_tokens: 1000, cache_creation_input_tokens: 2000 }, total_cost_usd: 0.25, duration_ms: 1500 }));
});
`);
  chmodSync(fake, 0o755);
  // A fake GitHub CLI: one pull request with a failing codecov status and a running e2e check.
  const gh = join(dir, 'gh');
  writeFileSync(gh, `#!${process.execPath}
const a = process.argv.slice(2);
if (a[0] === '--version') { console.log('gh version 9.9.9'); process.exit(0); }
if (a[0] === 'pr') {
  console.log(JSON.stringify({ number: +a[2], title: 'Fix login from gh', state: 'OPEN', isDraft: false, author: { login: 'alice' }, reviewDecision: 'APPROVED',
    mergeable: 'MERGEABLE', mergeStateStatus: 'UNSTABLE', updatedAt: '2026-12-01T10:05:00Z',
    statusCheckRollup: [{ __typename: 'CheckRun', name: 'e2e', status: 'IN_PROGRESS' }, { __typename: 'StatusContext', context: 'codecov/patch', state: 'FAILURE' }] }));
  process.exit(0);
}
process.exit(1);
`);
  chmodSync(gh, 0o755);
  const wrapper = join(dir, 'host');
  writeFileSync(wrapper, `#!/bin/sh\nTABDESK_KEYCHAIN_FILE=${JSON.stringify(keychainFile)} TABDESK_API_ORIGIN=http://127.0.0.1:${apiServer.address().port} TABDESK_GH=${JSON.stringify(gh)} TABDESK_CLAUDE=${JSON.stringify(fake)} exec ${JSON.stringify(process.execPath)} ${JSON.stringify(join(SRC, '..', 'native-host', 'tab-desk-claude-host.mjs'))} "$@"\n`);
  chmodSync(wrapper, 0o755);
  const hosts = join(userDir, 'NativeMessagingHosts');
  mkdirSync(hosts, { recursive: true });
  writeFileSync(join(hosts, 'com.tabdesk.claude_code.json'), JSON.stringify({
    name: 'com.tabdesk.claude_code', description: 'test', path: wrapper, type: 'stdio', allowed_origins: [`chrome-extension://${extId}/`],
  }));
  return { calls: () => readFileSync(join(dir, 'calls.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l)) };
}

async function openDesk(ctx, extId, errors) {
  for (const u of [U('/alpha'), U('/pr/5'), U('/long'), U('/other')]) { const p = await ctx.newPage(); await p.goto(u); }
  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`chrome-extension://${extId}/dashboard.html`);
  await page.evaluate(async base => {
    const tabs = await chrome.tabs.query({});
    const id = p => tabs.find(t => t.url === base + p).id;
    const o = await chrome.tabs.group({ tabIds: [id('/other')] });
    await chrome.tabGroups.update(o, { title: 'Other', color: 'grey' });
    const g = await chrome.tabs.group({ tabIds: ['/alpha', '/pr/5', '/long'].map(id) });
    await chrome.tabGroups.update(g, { title: 'Research', color: 'purple' });
    await chrome.tabGroups.move(o, { index: 0 });
  }, `http://localhost:${port}`);
  await page.waitForSelector('[data-nav=group]:has-text("Research")');
  await page.click('[data-nav=group]:has-text("Research")');
  await page.waitForSelector('[data-act=ai-group]');
  return page;
}

const line = (page, path) => page.locator(`.tab:has-text("${path}") .ai-line`);
const waitLine = (page, path, re) => page.waitForFunction(([p, src]) => {
  const row = [...document.querySelectorAll('.tab, .card-tab')].find(r => r.textContent.includes(p));
  return new RegExp(src).test(row?.querySelector('.ai-line')?.textContent || '');
}, [path, re.source]);

const errors = [];

/* ---------- 1. Real manifest: page access is optional, so the explain dialog shows first ---------- */
{
  const { ctx, extId } = await launch(SRC);
  try {
    const page = await openDesk(ctx, extId, errors);
    await page.hover('.tab:has-text("/alpha")');
    await page.click('.tab:has-text("/alpha") [data-act=ai-tab]');
    await page.waitForSelector('#modal:not([hidden]) :text("read the pages you summarize")');
    step('first Summarize explains page access before Chrome asks');
    await page.click('[data-m=titles]');
    await page.waitForFunction(() => /^Local summary no page text\.$/.test([...document.querySelectorAll('.tab')].find(r => r.textContent.includes('/alpha'))?.querySelector('.ai-line')?.textContent || ''));
    assert.equal(await page.locator('.ai-st, .ai-edge').count(), 0, 'no tab statuses');
    step('“Use titles only” still gives a one-sentence summary, under the tab');
  } finally { await ctx.close(); }
}

/* ---------- 2. With page access granted (test copy of the manifest) ---------- */
const ext = mkdtempSync(join(tmpdir(), 'tabdesk-ext-'));
cpSync(SRC, ext, { recursive: true });
const mf = JSON.parse(readFileSync(join(ext, 'manifest.json'), 'utf8'));
mf.host_permissions = ['<all_urls>'];
mf.permissions.push('nativeMessaging'); // granted up front: headless Chromium can't answer a permission prompt
writeFileSync(join(ext, 'manifest.json'), JSON.stringify(mf, null, 2));

const { ctx, extId, userDir } = await launch(ext);
try {
  const page = await openDesk(ctx, extId, errors);
  assert.equal(await page.locator('.ai-line .ai-sum').count(), 0, 'nothing summarized before the model is downloaded');
  step('no automatic summaries before the on-device model is downloaded');

  // Settings: general instructions and a URL rule.
  await page.click('#settingsBtn');
  await page.waitForSelector('.settings-dialog [role=tab][data-tab=general][aria-selected=true]');
  assert.equal(await page.locator('#aiTabLines').count(), 0, 'the summary always shows under each tab');
  assert.equal(await page.textContent('#settingsBtn'), 'Settings');
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'settings-general.png') });
  assert.equal(await page.isVisible('#aiGeneral'), false);
  await page.click('[role=tab][data-tab=instructions]');
  await page.fill('#aiGeneral', 'Write in Vietnamese.');
  await page.click('#aiAddRule');
  await page.fill('.ai-rule:last-child .ai-rule-pat', `localhost:${port}/pr/*`);
  await page.waitForFunction(() => /matches 1 open tab/.test(document.querySelector('.ai-rule:last-child .ai-rule-count').textContent));
  await page.fill('.ai-rule:last-child .ai-rule-ins', 'PR rule: say if my review is needed.');
  await page.click('#aiAddRule');
  await page.fill('.ai-rule:last-child .ai-rule-pat', '/[/');
  await page.waitForFunction(() => /Not a valid pattern/.test(document.querySelector('.ai-rule:last-child .ai-rule-count').textContent));
  await page.click('.ai-rule:last-child [data-m=rdel]');
  if (SHOTS) {
    await page.locator('#aiRulesField').scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(SHOTS, 'ai-settings-rules.png') });
  }
  await page.click('[data-m=ok]');
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('Settings saved'));
  let saved = (await page.evaluate(() => chrome.storage.local.get('aiSettings'))).aiSettings;
  assert.equal(saved.general, 'Write in Vietnamese.');
  assert.deepEqual(saved.rules, [{ pattern: `localhost:${port}/pr/*`, instructions: 'PR rule: say if my review is needed.' }]);
  step('save general instructions and a URL rule (live match count, invalid pattern flagged)');

  await page.click('[data-act=group-more]');
  await page.click('.menu button:has-text("AI instructions")');
  await page.fill('#aiGroupInstr', 'Focus on the secret phrase.');
  await page.click('[data-m=ok]');
  await page.waitForSelector('.ai-instr-chip');
  step('save per-group instructions from the group menu');

  // Summarize the group: downloads the model (click = gesture), summarizes every tab, then the group.
  await page.click('[data-act=ai-group]');
  await page.waitForFunction(() => /local testing of tabs\.$/.test(document.querySelector('[data-sum^="group:"] .ai-gtext')?.textContent || ''));
  await waitLine(page, '/alpha', /^Local summary mentions purple-otter\.$/);
  await waitLine(page, '/pr/5', /mentions purple-otter/);
  assert.equal(await page.locator('.ai-st, .ai-edge').count(), 0, 'no tab statuses');
  assert.doesNotMatch(await page.textContent('.pane-meta'), /Need action|Working|Idle/);
  const calls = await page.evaluate(() => window.__ai.calls);
  const prCall = calls.find(c => c.json && c.text.includes('/pr/5'));
  const alphaCall = calls.find(c => c.json && c.text.includes('/alpha'));
  const longCall = calls.find(c => c.json && c.text.includes('/long'));
  assert.match(prCall.text, /^Instructions for this page:\nPR rule/, 'the page rule replaces group and general instructions');
  assert.doesNotMatch(prCall.text, /Vietnamese|Focus on the secret/);
  assert.match(alphaCall.text, /^Instructions for this page:\nFocus on the secret phrase\./, 'group instructions replace the general ones');
  assert.doesNotMatch(alphaCall.text, /Vietnamese/);
  assert.match(prCall.system || calls.find(c => c.json).system, /Reply with JSON only, in this order: \{"facts"/);
  assert.doesNotMatch(alphaCall.text, /PR rule/);
  assert.doesNotMatch(alphaCall.text, /Site menu|Footer/);
  assert.ok(longCall.text.length < 7000, 'long pages are trimmed for the on-device model');
  assert.match(longCall.text, /Page state: Status: Merged/, 'state badges are read and put first');
  assert.match(longCall.text, /successfully merged and closed/, 'the end of a long page (merge box) is kept');
  assert.match(longCall.text, /Paragraph 3 /, 'the whole main area is read, not just one comment');
  assert.match(longCall.text, /\[icon: passed\/approved, green\] reviewer-ann/, 'icons become text');
  assert.match(longCall.text, /\[icon: pending, yellow\] ci-build/);
  assert.match(longCall.text, /\[Re-request review\]/);
  assert.doesNotMatch(longCall.text, /\[icon: passed\/approved, green\] *\[Copy code\]|closed pull request/, 'icons on labelled buttons are left out');
  assert.equal((longCall.text.match(/passed\/approved/g) || []).length, 1);
  assert.match(calls.find(c => !c.json).system, /ONE short sentence/);
  assert.doesNotMatch(prCall.system || calls.find(c => c.json).system, /"status"|Need action/, 'the prompt asks for no status');
  step('Summarize group: one sentence per tab and for the group, URL rule only on matching pages');
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'ai-group-page.png') });

  const ins = await page.evaluate(async u => (await new Promise(r => setTimeout(r, 400)), (await chrome.storage.local.get('aiTabInsights')).aiTabInsights[u]), U('/alpha'));
  assert.equal(ins.status, undefined, 'no status is saved');

  // The tab's "AI instructions for pages like this" button suggests a rule for the URL.
  await page.hover('.tab:has-text("/long")');
  await page.click('.tab:has-text("/long") [data-act=ai-rule]');
  await page.waitForFunction(p => [...document.querySelectorAll('.ai-rule-pat')].some(i => i.value === p), `localhost:${port}/long`);
  // Draft with AI fills the template from the matching tab; Undo is not offered for an empty box.
  const rule = page.locator('.ai-rule:last-child');
  await rule.locator('[data-m=rdraft]').click();
  await page.waitForFunction(() => /^This page is: a test page\./.test(document.querySelector('.ai-rule:last-child .ai-rule-ins').value));
  const draftCall = await page.evaluate(() => window.__ai.calls.filter(c => /write instructions for an AI/.test(c.system)).at(-1));
  assert.match(draftCall.system, /This page is: …\nFacts: …/, 'the template is in the draft prompt');
  assert.match(draftCall.text, /Pattern: localhost:\d+\/long/);
  assert.match(draftCall.text, /Paragraph 3 /, 'the matching tab’s page text is used');
  assert.match(await rule.locator('.ai-rule-msg').textContent(), /Drafted by AI/);
  await rule.locator('.ai-rule-ins').fill('My own words');
  await rule.locator('[data-m=rtpl]').click();
  assert.match(await rule.locator('.ai-rule-ins').inputValue(), /^This page is: …/);
  await rule.locator('[data-m=rundo]').click();
  assert.equal(await rule.locator('.ai-rule-ins').inputValue(), 'My own words');
  if (SHOTS) { await rule.scrollIntoViewIfNeeded(); await page.screenshot({ path: join(SHOTS, 'ai-rule-draft.png') }); }
  await page.click('[data-m=cancel]');
  step('a tab offers instructions for pages like this one; Draft with AI fills the template from that page; Insert template and Undo');

  // A new tab isn't summarized on its own; the interval refresh picks it up when it is due.
  const p2 = await ctx.newPage();
  await p2.goto(U('/fresh'));
  await page.bringToFront();
  await page.click('[data-nav=inbox]');
  await page.waitForTimeout(800);
  assert.doesNotMatch(await line(page, '/fresh').textContent().catch(() => ''), /purple-otter/, 'no summary before the refresh is due');
  await page.evaluate(() => chrome.storage.local.set({ aiLastRefresh: 1 })); // as if the last refresh was long ago
  await page.reload();
  await page.click('[data-nav=inbox]');
  await waitLine(page, '/fresh', /mentions purple-otter/);
  step('new tabs wait for the interval refresh, which summarizes them once it is due');

  // Saved summaries come back after a reload, without calling the model again.
  await page.reload();
  await page.click('[data-nav=group]:has-text("Research")');
  await waitLine(page, '/pr/5', /mentions purple-otter/);
  await page.waitForTimeout(500);
  const after = await page.evaluate(() => window.__ai.calls.filter(c => c.json).length);
  assert.equal(after, 0, 'unchanged pages are not sent to the model again after a reload');
  step('summaries are saved and shown again after a reload without re-running the model');

  // A page that changes after its summary: marked outdated, not summarized again.
  const pLive = await ctx.newPage();
  await pLive.goto(U('/live'));
  await page.bringToFront();
  await page.click('[data-nav=inbox]');
  await page.hover('.tab:has-text("/live")');
  await page.click('.tab:has-text("/live") [data-act=ai-tab]');
  await page.waitForSelector('.tab:has-text("/live") .ai-sum');
  const before = await page.evaluate(() => window.__ai.calls.length);
  await pLive.reload(); // same text: not outdated
  await page.waitForTimeout(6500);
  assert.equal(await page.locator('.tab:has-text("/live") .ai-sum.is-stale').count(), 0, 'a reload without changes keeps the summary');
  liveText = 'A completely different second version, merged and closed.';
  await pLive.reload();
  await page.waitForSelector('.tab:has-text("/live") .ai-sum.is-stale', { timeout: 15000 });
  assert.match(await line(page, '/live').textContent(), /^Outdated/);
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'ai-outdated.png') });
  assert.equal(await page.evaluate(() => window.__ai.calls.length), before, 'marking a summary outdated calls no model');
  await page.hover('.tab:has-text("/live")');
  await page.click('.tab:has-text("/live") [data-act=ai-tab]');
  await page.waitForFunction(() => {
    const row = [...document.querySelectorAll('.tab')].find(r => r.textContent.includes('/live'));
    return row?.querySelector('.ai-sum') && !row.querySelector('.ai-sum.is-stale');
  });
  const redo = await page.evaluate(() => window.__ai.calls.filter(c => c.json).at(-1));
  assert.match(redo.text, /Previous summary of this tab[\s\S]*Title: /, 'the redo gets the previous summary before the page');
  assert.match(redo.text, /\nTitle: [\s\S]*second version/);
  step('a page that changed after its summary is marked Outdated without a model call; Summarize clears it');
  step('summarizing again sends the previous summary as context');

  // Leaving a tab you were on summarizes it, so its summary is current.
  liveText = 'A third version: the build is running now.';
  await pLive.reload();
  await page.waitForSelector('.tab:has-text("/live") .ai-sum.is-stale', { timeout: 15000 });
  const callsBeforeLeave = await page.evaluate(() => window.__ai.calls.length);
  await pLive.bringToFront();
  await pLive.waitForTimeout(5500);
  await page.bringToFront();
  await page.waitForFunction(() => {
    const row = [...document.querySelectorAll('.tab')].find(r => r.textContent.includes('/live'));
    return row?.querySelector('.ai-sum') && !row.querySelector('.ai-sum.is-stale');
  }, null, { timeout: 20000 });
  assert.ok(await page.evaluate(() => window.__ai.calls.length) > callsBeforeLeave, 'leaving the tab ran the model');
  step('leaving a tab after a few seconds summarizes it again, so its summary is up to date');

  // Dashboard: tab lines, group sentence and the sort menu.
  await page.click('[data-nav=dashboard]');
  await page.click('[data-act=view][data-v=grid]'); // the cards, not the board
  await page.waitForSelector('.card:has-text("Research") .ai-gtext');
  assert.match(await page.textContent('.card-tab:has-text("/pr/5") .ai-line'), /mentions purple-otter/);
  assert.equal(await page.locator('.ai-edge, .ai-st').count(), 0, 'no status edges or pills');
  assert.doesNotMatch(await page.textContent('.card:has-text("Research") .card-head'), /Need action|Working|Idle/);
  assert.ok(await page.isVisible('.card:has-text("Research") .card-head [data-act=ai-group]'), 'Summarize sits in the card header');
  assert.match(await page.textContent('.dash-bar .ai-next'), /^Next refresh in \d+ min$/, 'countdown to the next refresh in the header');
  assert.equal(await page.locator('text=Tabs changed').count(), 0, 'groups show no "Tabs changed"; only tabs show Outdated');
  assert.equal(await page.locator('.st-bar, .card.needs-you').count(), 0, 'no status bar or red border: the header color carries the group');
  assert.equal(await page.getAttribute('.card:has-text("Research")', 'data-color'), 'purple');
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'ai-dashboard.png') });
  await page.click('[data-act=sort]');
  assert.equal(await page.locator('.menu button:has-text("Most urgent")').count(), 0, 'no "Most urgent" sort without statuses');
  await page.click('.menu button:has-text("Tab strip order")');
  await page.waitForFunction(() => document.querySelector('.card .card-name')?.textContent.trim() === 'Other');
  await page.click('[data-act=sort]');
  await page.click('.menu button:has-text("Recently used")');
  assert.equal(await page.locator('.chip, .done-row').count(), 0, 'no status filter or Done row: groups never grey out or fold away');
  assert.doesNotMatch(await page.textContent('.card:has-text("Research") .card-meta'), /done/, 'no "X of Y done" footer');
  assert.equal(await page.locator('.card.is-done').count(), 0);
  assert.doesNotMatch(await page.textContent('.card:has-text("Other") .card-meta'), /working/, 'no "N of M working" footer');
  step('dashboard cards show tab summaries and the group sentence, no statuses; and the sort menu works');

  // The same page open in two groups (Research has its own instructions, Other doesn't): summarizing
  // one group must not rewrite the shared tab each time, back and forth.
  await page.evaluate(async base => {
    const [other] = await chrome.tabs.query({ url: base + '/other' });
    const t = await chrome.tabs.create({ url: base + '/alpha', active: false });
    await new Promise(r => { const f = (id, i) => { if (id === t.id && i.status === 'complete') { chrome.tabs.onUpdated.removeListener(f); r(); } }; chrome.tabs.onUpdated.addListener(f); });
    await chrome.tabs.group({ tabIds: [t.id], groupId: other.groupId });
  }, `http://localhost:${port}`);
  const card = n => page.locator(`.card:has(.card-name:text-is("${n}"))`);
  await card('Other').locator('.card-head [data-act=ai-group]').waitFor();
  const alphaAt = () => page.evaluate(async u => (await chrome.storage.local.get('aiTabInsights')).aiTabInsights?.[u]?.at, U('/alpha'));
  const atBefore = await alphaAt();
  for (const n of ['Other', 'Research', 'Other']) {
    await card(n).locator('.card-head [data-act=ai-group]').click();
    await page.waitForFunction(name => {
      const c = [...document.querySelectorAll('.card')].find(e => e.querySelector('.card-name')?.textContent.trim() === name);
      return c && c.querySelector('.ai-gtext') && !c.querySelector('.ai-gline.is-running');
    }, n);
  }
  await page.waitForTimeout(500);
  assert.equal(await alphaAt(), atBefore, 'the shared page keeps its summary');
  assert.equal(await page.locator('.ai-sum.is-stale').count(), 0, 'no tab shows Outdated');
  step('a page open in two groups keeps one summary; summarizing either group doesn\'t rewrite it');

  // A tab Chrome hasn't loaded (asleep, or restored after a restart and not opened yet) has no text.
  // It must not be summarized from its title ("page text unreadable"): Summarize loads it, reads it and
  // puts it back to sleep.
  const sleepyUrl = U('/sleepy');
  await page.evaluate(async url => {
    const [other] = await chrome.tabs.query({ url: url.replace('/sleepy', '/other') });
    const t = await chrome.tabs.create({ url, active: false });
    await new Promise(r => { const f = (id, i) => { if (id === t.id && i.status === 'complete') { chrome.tabs.onUpdated.removeListener(f); r(); } }; chrome.tabs.onUpdated.addListener(f); });
    await chrome.tabs.group({ tabIds: [t.id], groupId: other.groupId });
    await chrome.tabs.discard(t.id);
  }, sleepyUrl);
  const sleepyLine = () => page.locator('.card-tab:has-text("/sleepy") .ai-line');
  await page.waitForFunction(() => /Not loaded yet/.test(document.querySelector('.card-tab.is-sleeping .ai-line')?.textContent || ''));
  if (SHOTS) await card('Other').screenshot({ path: join(SHOTS, 'unloaded-before.png') });
  await card('Other').locator('.card-head [data-act=ai-group]').click();
  await page.waitForFunction(() => /purple-otter/.test([...document.querySelectorAll('.card-tab')].find(e => /\/sleepy/.test(e.textContent))?.querySelector('.ai-line')?.textContent || ''), null, { timeout: 30000 });
  assert.match(await sleepyLine().textContent(), /mentions purple-otter/, 'the summary is from the page text, not the title');
  const sleepyIns = await page.evaluate(async u => (await chrome.storage.local.get('aiTabInsights')).aiTabInsights[u], sleepyUrl);
  assert.equal(sleepyIns.readable, true);
  await page.waitForFunction(async u => (await chrome.tabs.query({ url: u }))[0]?.discarded, sleepyUrl);
  if (SHOTS) await card('Other').screenshot({ path: join(SHOTS, 'unloaded-after.png') });
  step('Summarize loads a tab Chrome hasn’t loaded, summarizes its page text, and puts it back to sleep');

  // Settings › Performance: keep such tabs loaded after Summarize loads them.
  await page.click('#settingsBtn');
  await page.click('#setTab-performance');
  assert.equal(await page.isChecked('#aiKeepLoaded'), false, 'off by default');
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'settings-performance.png') });
  await page.check('#aiKeepLoaded');
  await page.click('#setTab-instructions'); // leave the remembered tab as the later steps expect it
  await page.click('[data-m=ok]');
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('Settings saved'));
  assert.equal(await page.evaluate(async u => (await chrome.tabs.query({ url: u }))[0].discarded, sleepyUrl), true, 'still asleep from the last step');
  await card('Other').locator('.card-head [data-act=ai-group]').click();
  await page.waitForFunction(async u => { const [t] = await chrome.tabs.query({ url: u }); return t && !t.discarded && t.status === 'complete'; }, sleepyUrl, { timeout: 30000 });
  await page.waitForFunction(() => { const c = [...document.querySelectorAll('.card')].find(e => e.querySelector('.card-name')?.textContent.trim() === 'Other'); return c && !c.querySelector('.ai-gline.is-running'); });
  await page.waitForTimeout(500);
  assert.equal((await page.evaluate(async u => (await chrome.tabs.query({ url: u }))[0].discarded, sleepyUrl)), false, 'the tab stays loaded');
  await page.evaluate(async () => { const k = 'aiSettings'; const r = await chrome.storage.local.get(k); if (r[k]) await chrome.storage.local.set({ [k]: { ...r[k], keepLoaded: false } }); });
  step('Settings › Performance can keep tabs loaded after Summarize loads them');

  // The side panel shows the same summaries, read from storage, and picks up changes made in the page.
  const panel = await ctx.newPage();
  await panel.setViewportSize({ width: 380, height: 700 });
  panel.on('pageerror', e => errors.push(`panel: ${e.message}`));
  await panel.goto(`chrome-extension://${extId}/panel.html`);
  await panel.waitForSelector('.card:has-text("Research") .ai-gtext');
  assert.match(await panel.textContent('.card-tab:has-text("/pr/5") .ai-line'), /mentions purple-otter/);
  assert.equal(await panel.locator('.ai-edge, .ai-st').count(), 0);
  if (SHOTS) await panel.screenshot({ path: join(SHOTS, 'ai-side-panel.png') });
  step('side panel shows the same summaries, without statuses');

  // A long group name truncates; Summarize and More stay visible and on top, without hovering the card.
  const longName = 'Research with a very long group name that cannot fit in the card header';
  const renameResearch = to => page.evaluate(async t => {
    const [g] = await chrome.tabGroups.query({ title: t[0] });
    await chrome.tabGroups.update(g.id, { title: t[1] });
  }, to);
  await renameResearch(['Research', longName]);
  await page.mouse.move(0, 0);
  await panel.mouse.move(0, 0);
  const headOk = (p, sel) => p.$eval(sel, head => {
    const name = head.querySelector('.card-name');
    const onTop = b => { const r = b.getBoundingClientRect(); return r.width > 0 && document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)?.closest('button') === b; };
    return {
      truncated: name.scrollWidth > name.clientWidth,
      ai: onTop(head.querySelector('[data-act=ai-group]')),
      more: onTop(head.querySelector('[data-act=card-more]')),
      noSwitch: !head.querySelector('[data-act=focus]'),
    };
  });
  const want = { truncated: true, ai: true, more: true, noSwitch: true };
  for (const p of [panel, page]) {
    await p.waitForSelector(`.card-name:text-is("${longName}")`);
    assert.deepEqual(await headOk(p, `.card:has(.card-name:text-is("${longName}")) .card-head`), want);
  }
  if (SHOTS) await panel.screenshot({ path: join(SHOTS, 'card-head-long-name.png') });
  await renameResearch([longName, 'Research']);
  await page.waitForSelector('.card-name:text-is("Research")');
  await panel.close();
  step('a long group name truncates and leaves Summarize and More clickable, in the panel and the dashboard');

  // Gemini key, consent, and cloud summaries. An older version left a key as plain text.
  await page.evaluate(() => chrome.storage.local.set({ aiGeminiKey: 'legacy-plain-key' }));
  await page.click('#settingsBtn');
  // Remembers the last tab (Summary instructions); arrow keys move between tabs.
  await page.waitForSelector('[role=tab][data-tab=instructions][aria-selected=true]');
  await page.focus('[role=tab][data-tab=instructions]');
  await page.keyboard.press('ArrowUp'); // Stages
  await page.keyboard.press('ArrowUp'); // General
  await page.waitForSelector('#aiKey-gemini', { state: 'visible' });
  assert.equal(await page.isVisible('#aiKey-claude'), false, 'only the chosen cloud’s key is shown');
  await page.fill('#aiKey-gemini', 'bad');
  await page.click('[data-cloud=gemini] [data-keytest]');
  await page.waitForSelector('[data-cloud=gemini] .ai-key-msg .ai-bad');
  assert.match(await page.textContent('#keyStore .ai-warn'), /Your Gemini key is stored as plain text/);
  assert.match(await page.textContent('[data-cloud=gemini] .ai-key-where'), /Saved as plain text/);
  assert.equal(await page.getAttribute('#aiKey-gemini', 'placeholder'), 'Saved. Paste a new key to replace it', 'a saved key is never shown again');
  await page.fill('#aiKey-gemini', 'good-key');
  await page.click('[data-m=ok]');
  await page.waitForFunction(() => /set a passphrase/.test(document.querySelector('.toast')?.textContent || ''));
  assert.ok(await page.isVisible('#vaultPass'), 'no helper and no passphrase: Save asks where keys should go');
  step('a plain-text key from an older version is flagged, and a new key isn’t saved until there’s somewhere safe for it');
  await page.fill('#vaultPass', 'correct horse');
  await page.fill('#vaultPass2', 'correct horsf');
  await page.click('#vaultSet');
  await page.waitForFunction(() => /don’t match/.test(document.querySelector('#vaultMsg')?.textContent || ''));
  await page.fill('#vaultPass2', 'correct horse');
  await page.click('#vaultSet');
  await page.waitForFunction(() => /Passphrase set\..*Moved your Gemini key/.test(document.querySelector('#vaultMsg')?.textContent || ''));
  assert.equal(await page.locator('#keyStore .ai-warn').count(), 0);
  assert.match(await page.textContent('[data-cloud=gemini] .ai-key-where'), /encrypted with your passphrase/);
  assert.doesNotMatch(await storedText(page), /legacy-plain-key/, 'the plain copy is wiped');
  if (SHOTS) { await page.locator('#keyStore').scrollIntoViewIfNeeded(); await page.screenshot({ path: join(SHOTS, 'settings-keys-passphrase.png') }); }
  await page.click('[data-m=ok]');
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('Settings saved'));
  let stored = await page.evaluate(() => chrome.storage.local.get(['aiKeyWhere', 'aiKeyVault', 'aiGeminiKey']));
  assert.deepEqual(stored.aiKeyWhere, { gemini: 'vault' });
  assert.equal(stored.aiGeminiKey, undefined);
  assert.ok(stored.aiKeyVault.items.gemini.ct);
  assert.doesNotMatch(await storedText(page), /good-key|correct horse/, 'neither the key nor the passphrase is stored as text');
  step('with a passphrase, the old key moves into the encrypted vault and the new one is saved there; nothing readable is left');
  await page.click('.card:has-text("Research") [data-act=card-more]');
  await page.click('.menu button:has-text("Summarize group and tabs")');
  await page.waitForSelector('#modal:not([hidden]) :text("Send page content to Google Gemini?")');
  await page.click('[data-m=ok]');
  await page.waitForFunction(() => /^This group is about cloud testing\.$/.test([...document.querySelectorAll('.card')].find(c => c.querySelector('.card-name')?.textContent.trim() === 'Research')?.querySelector('[data-sum^="group:"] .ai-gtext')?.textContent || ''));
  let f = await page.evaluate(() => window.__ai.fetches.at(-1));
  assert.equal(f.headers['x-goog-api-key'], 'good-key');
  assert.doesNotMatch(f.url, /good-key/);
  assert.match(f.body.systemInstruction.parts[0].text, /Focus on the secret phrase\./);
  assert.doesNotMatch(f.body.systemInstruction.parts[0].text, /Vietnamese/);
  step('with a key, the group sentence comes from Gemini after consent, with instructions, key in a header');

  // Gemini for tabs: JSON summary + status.
  await page.click('#settingsBtn');
  await page.check('input[name=aiEngine][value=cloud]');
  await page.click('[data-m=ok]');
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('Settings saved'));
  await page.click('[data-nav=group]:has-text("Research")');
  await page.hover('.tab:has-text("/pr/5")');
  await page.click('.tab:has-text("/pr/5") [data-act=ai-tab]');
  await waitLine(page, '/pr/5', /^A cloud tab sentence from Gemini\.$/);
  f = await page.evaluate(() => window.__ai.fetches.at(-1));
  assert.equal(f.body.generationConfig.responseMimeType, 'application/json');
  assert.match(f.body.systemInstruction.parts[0].text, /^You look at one browser tab[\s\S]*in this order: \{"facts"[\s\S]*Instructions for this page:\nPR rule/);
  assert.deepEqual(Object.keys(f.body.generationConfig.responseSchema.properties), ['facts', 'summary']);
  step('Gemini for tabs returns one sentence as JSON, with the URL rule');

  // Claude Haiku as the cloud: its own key, its own consent, same summaries.
  await page.click('#settingsBtn');
  await page.check('input[name=aiCloud][value=claude]');
  await page.waitForSelector('#aiKey-claude', { state: 'visible' });
  assert.equal(await page.isVisible('#aiKey-gemini'), false);
  assert.equal(await page.inputValue('#aiModel-claude'), 'claude-haiku-5-5');
  await page.fill('#aiKey-claude', 'bad');
  await page.click('[data-cloud=claude] [data-keytest]');
  await page.waitForFunction(() => /Claude API key was rejected/.test(document.querySelector('[data-cloud=claude] .ai-key-msg')?.textContent || ''));
  await page.fill('#aiKey-claude', 'claude-key');
  if (SHOTS) { await page.locator('#aiKey-claude').scrollIntoViewIfNeeded(); await page.screenshot({ path: join(SHOTS, 'ai-settings-claude.png') }); }
  await page.click('[data-m=ok]');
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('Settings saved'));
  stored = await page.evaluate(() => chrome.storage.local.get(['aiKeyWhere', 'aiKeyVault']));
  assert.deepEqual(stored.aiKeyWhere, { gemini: 'vault', claude: 'vault' }, 'each cloud keeps its own key');
  assert.doesNotMatch(await storedText(page), /good-key|claude-key/);
  await page.hover('.tab:has-text("/alpha")');
  await page.click('.tab:has-text("/alpha") [data-act=ai-tab]');
  await page.waitForSelector('#modal:not([hidden]) :text("Send page content to Anthropic Claude?")');
  await page.click('[data-m=ok]');
  await waitLine(page, '/alpha', /^A cloud tab sentence from Claude\.$/);
  assert.match(await page.getAttribute('.tab:has-text("/alpha") .ai-sum', 'title'), /Claude · cloud/);
  f = await page.evaluate(() => window.__ai.fetches.at(-1));
  assert.equal(f.url, 'https://api.anthropic.com/v1/messages');
  assert.equal(f.headers['x-api-key'], 'claude-key');
  assert.equal(f.headers['anthropic-dangerous-direct-browser-access'], 'true');
  assert.ok(f.headers['anthropic-version']);
  assert.equal(f.body.model, 'claude-haiku-5-5');
  assert.equal(f.body.stream, true);
  assert.deepEqual(f.body.output_config.format.schema.required, ['facts', 'summary']);
  assert.match(f.body.messages[0].content, /purple-otter/);
  // Group sentence from Claude too, labeled as Claude.
  await page.click('[data-act=ai-group]');
  await page.waitForFunction(() => /^This group is about Claude testing\.$/.test(document.querySelector('[data-sum^="group:"] .ai-gtext')?.textContent || ''));
  assert.match(await page.textContent('[data-sum^="group:"]'), /Claude · cloud/);
  saved = (await page.evaluate(() => chrome.storage.local.get('aiSettings'))).aiSettings;
  assert.ok(saved.claudeConsentAt > 0 && saved.cloudConsentAt > 0);
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'ai-claude.png') });
  step('Claude Haiku as the cloud: own key and consent, tab summary and group sentence from the Claude API');
  // Locked (as after a browser restart): calls fail plainly until you unlock with the passphrase.
  const lockedErr = await page.evaluate(async () => {
    const KEYS = await import('./lib/keys.js');
    await KEYS.lockVault();
    return KEYS.authFetch('claude', 'https://api.anthropic.com/v1/models').then(() => null, e => ({ code: e.code, message: e.message }));
  });
  assert.equal(lockedErr.code, 'locked');
  assert.match(lockedErr.message, /locked\. Unlock them with your passphrase/);
  await page.click('#settingsBtn');
  await page.waitForSelector('#vaultUnlock', { state: 'visible' });
  assert.match(await page.textContent('[data-cloud=claude] .ai-key-where'), /locked/);
  await page.fill('#vaultPass', 'wrong passphrase');
  await page.click('#vaultUnlock');
  await page.waitForFunction(() => /isn’t right/.test(document.querySelector('#vaultMsg')?.textContent || ''));
  await page.fill('#vaultPass', 'correct horse');
  await page.press('#vaultPass', 'Enter');
  await page.waitForFunction(() => /Unlocked until Chrome closes/.test(document.querySelector('#vaultMsg')?.textContent || ''));
  await page.click('[data-cloud=claude] [data-keytest]');
  await page.waitForFunction(() => /Your saved key works/.test(document.querySelector('[data-cloud=claude] .ai-key-msg')?.textContent || ''));
  await page.click('[data-m=cancel]');
  step('a locked passphrase stops calls with a clear message; the wrong passphrase is refused, the right one unlocks and the saved key tests fine');
  // Claude Code (local): no key, a native messaging helper runs `claude -p`. The real helper, a fake claude.
  await page.click('#settingsBtn');
  await page.check('input[name=aiCloud][value=claudecode]');
  await page.waitForSelector('#ccTest', { state: 'visible' });
  assert.equal(await page.isVisible('#aiKey-claude'), false, 'Claude Code has no key field');
  assert.equal(await page.inputValue('#aiModel-claudecode'), 'haiku');
  assert.equal(await page.inputValue('#ccCmd'), `./native-host/install.sh ${extId}`, 'the install command names this copy of the extension');
  await page.click('[data-os=win]');
  assert.match(await page.inputValue('#ccCmd'), new RegExp(`install\\.ps1 -ExtensionId ${extId}$`));
  assert.equal(await page.textContent('#ccUn'), '-Uninstall');
  await page.click('[data-os=linux]');
  await page.click('#ccTest');
  await page.waitForFunction(() => /helper isn’t installed/.test(document.querySelector('#ccMsg')?.textContent || ''), null, { timeout: 15000 });
  assert.equal(await page.evaluate(() => document.querySelector('.ai-cc-install').open), true, 'install steps open when the helper is missing');
  step('Claude Code: Test connection says plainly when the helper isn’t installed, and shows the install command for each OS');
  const cc = installFakeClaudeCode(userDir, extId);
  await page.click('#ccTest');
  await page.waitForFunction(() => /Connected\./.test(document.querySelector('#ccMsg')?.textContent || ''), null, { timeout: 30000 });
  assert.match(await page.textContent('#ccMsg'), /9\.9\.9 \(Claude Code\) answered with claude-haiku-5-5/);
  if (SHOTS) { await page.locator('[data-cloud=claudecode]').scrollIntoViewIfNeeded(); await page.screenshot({ path: join(SHOTS, 'ai-settings-claude-code.png') }); }
  await page.click('[data-m=ok]');
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('Settings saved'));
  await page.hover('.tab:has-text("/alpha")');
  await page.click('.tab:has-text("/alpha") [data-act=ai-tab]');
  await page.waitForSelector('#modal:not([hidden]) :text("Send page content to Anthropic Claude Code?")');
  assert.match(await page.textContent('#modal'), /passed to Claude Code on this computer/);
  await page.click('[data-m=ok]');
  await waitLine(page, '/alpha', /^A tab sentence from Claude Code\.$/);
  assert.match(await page.getAttribute('.tab:has-text("/alpha") .ai-sum', 'title'), /Claude Code/);
  let ccCall = cc.calls().at(-1);
  assert.equal(ccCall.args[ccCall.args.indexOf('--model') + 1], 'haiku');
  assert.match(ccCall.sys, /^You look at one browser tab/);
  assert.match(ccCall.input, /purple-otter/, 'the page text reaches claude on stdin');
  assert.equal(ccCall.args[ccCall.args.indexOf('--effort') + 1], 'low');
  await page.click('[data-act=ai-group]');
  await page.waitForFunction(() => /^This group is about Claude Code testing\.$/.test(document.querySelector('[data-sum^="group:"] .ai-gtext')?.textContent || ''));
  assert.match(await page.textContent('[data-sum^="group:"]'), /Claude Code/);
  saved = (await page.evaluate(() => chrome.storage.local.get('aiSettings'))).aiSettings;
  assert.ok(saved.claudeCodeConsentAt > 0);
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'ai-claude-code.png') });
  step('Claude Code (local): Test connection, own consent, tab summary and group sentence through the real helper');

  // Settings › Usage: calls, tokens and Claude Code's cost estimate, per provider.
  await page.click('#settingsBtn');
  await page.click('[role=tab][data-tab=usage]');
  await page.waitForSelector('.usage-table tr[data-provider=claudecode]');
  const ccRow = await page.textContent('.usage-table tr[data-provider=claudecode]');
  const n = cc.calls().filter(c => !/Say OK/.test(c.input)).length; // Test connection isn't counted
  const usd = `$${(n * 0.25).toFixed(2)}`;
  // Each fake call: 4 input + 2000 cache-write tokens, 1000 cache reads, 50 output, $0.25.
  assert.ok(ccRow.startsWith(`Claude Code${n}${(n * 2.004).toFixed(1)}k${n}.0k${n * 50}${usd}`) && / s$/.test(ccRow),
    `calls, input + cache writes, cache reads, output, summed cost estimate, time: ${ccRow}`);
  assert.ok(await page.isVisible('.usage-table tr[data-provider=local]'));
  assert.ok(await page.isVisible('.usage-table tr[data-provider=claude]'));
  assert.ok((await page.textContent('.usage-tiles')).includes(`Claude Code at API prices${usd}`));
  assert.equal(await page.locator('.usage-col').count(), 7);
  await page.click('#usageRange [data-days="1"]');
  assert.equal(await page.locator('.usage-col').count(), 0, 'no daily chart for one day');
  if (SHOTS) { await page.click('#usageRange [data-days="7"]'); await page.screenshot({ path: join(SHOTS, 'settings-usage.png') }); }
  await page.click('[role=tab][data-tab=general]');
  await page.click('[data-m=cancel]');
  step('Settings › Usage counts every call per provider, with tokens and Claude Code’s cost estimate');

  // Back to Gemini for the rest of the test.
  await page.click('#settingsBtn');
  await page.check('input[name=aiCloud][value=gemini]');
  await page.click('[data-m=ok]');
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('Settings saved'));

  // Rename keeps the group's instructions.
  await page.click('[data-act=rename]');
  await page.fill('#renameInput', 'Deep research');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('h1')?.textContent === 'Deep research');
  await page.waitForFunction(async () => (await chrome.storage.local.get('aiSettings')).aiSettings.groups['deep research']);
  step('renaming a group keeps its AI instructions');

  await page.keyboard.press('Control+k');
  await page.fill('#palInput', '>summarize');
  await page.waitForSelector('.pal-item:has-text("Summarize")');
  await page.keyboard.press('Escape');
  step('palette lists Summarize');

  // Prompt log: every prompt and answer is kept in the extension, readable from the DevTools console.
  const log = await page.evaluate(() => window.tabDeskAiLog());
  const kinds = new Set(log.map(e => `${e.kind}/${e.engine}`));
  for (const k of ['tab/local', 'group/local', 'draft/local', 'group/cloud', 'tab/cloud']) assert.ok(kinds.has(k), `log has ${k}`);
  assert.ok(log.some(e => e.engine === 'cloud' && e.cloud === 'claude' && e.model === 'claude-haiku-5-5'), 'Claude calls are logged with their model');
  const lt = log.find(e => e.kind === 'tab' && e.engine === 'local' && /\/pr\/5/.test(e.url));
  assert.match(lt.system, /Reply with JSON only, in this order/);
  assert.match(lt.user, /^Instructions for this page:\nPR rule/);
  assert.match(lt.output, /"summary"/);
  const ct = log.findLast(e => e.kind === 'tab' && e.engine === 'cloud' && /\/pr\/5/.test(e.url));
  assert.match(ct.system, /Instructions for this page:\nPR rule/);
  assert.ok(ct.model);
  assert.ok(log.length <= 30);
  assert.ok(!JSON.stringify(log).includes('good-key') && !JSON.stringify(log).includes('claude-key'), 'the API keys are never logged');
  const one = await page.evaluate(n => window.tabDeskAiLog(n), log.indexOf(ct));
  assert.equal(one.at, ct.at);
  await page.evaluate(() => window.tabDeskAiLog.clear());
  assert.equal((await page.evaluate(() => window.tabDeskAiLog())).length, 0);
  step('every prompt and answer is logged in the extension (tabDeskAiLog() in the console), never the API key');

  // Page fields: read specific values from any site by code, and give them to the AI first.
  const p3 = await ctx.newPage();
  await p3.goto(U('/issue/7'));
  await page.bringToFront();
  await page.click('#settingsBtn');
  await page.click('[role=tab][data-tab=instructions]');
  assert.equal(await page.isChecked('#aiPresets'), true, 'built-in GitHub fields are on by default');
  await page.click('#aiAddRule');
  const fr = page.locator('.ai-rule:last-child');
  await fr.locator('.ai-rule-pat').fill(`localhost:${port}/issue/*`);
  await fr.locator('.ai-fields > summary').click();
  assert.equal(await fr.locator('.ai-fields .ai-hint').isVisible(), false, 'help text is hidden until (i) is pressed');
  await fr.locator('.ai-fields .ai-info').click();
  assert.match(await fr.locator('.ai-fields .ai-hint').textContent(), /as facts to trust/);
  assert.equal(await fr.locator('.ai-rule-status').count(), 0, 'no status rules');
  await fr.locator('.ai-rule-fields').fill('viewer: meta[name="user-login"] @content\nstate: .State\nassignee: label: Assignee\nmissing: .nope');
  await fr.locator('[data-m=ftest]').click();
  await page.waitForFunction(() => /assignee/.test(document.querySelector('.ai-rule:last-child .ai-fields-out')?.textContent || ''));
  const out = await fr.locator('.ai-fields-out').textContent();
  assert.match(out, /viewerme-user/);
  assert.match(out, /stateOpen/);
  assert.match(out, /assigneeme-user/, 'label: reads the value next to a label');
  assert.match(out, /missingnot found/);
  if (SHOTS) { await fr.scrollIntoViewIfNeeded(); await page.screenshot({ path: join(SHOTS, 'ai-page-fields.png') }); }
  // A bad line is flagged and blocks saving.
  await fr.locator('.ai-rule-fields').fill('viewer meta');
  await page.waitForSelector('.ai-rule:last-child .ai-fields-out .ai-bad');
  await page.click('[data-m=ok]');
  await page.waitForFunction(() => /Page fields, line 1/.test(document.querySelector('.toast')?.textContent || ''));
  await fr.locator('.ai-rule-fields').fill('viewer: meta[name="user-login"] @content\nstate: .State\nassignee: label: Assignee\nmissing: .nope');
  // Words for watchers and stage checks, and reading only the fields.
  await fr.locator('.ai-watch > summary').click();
  await fr.locator('.ai-rule-watch').fill('Ignore the codecov check.');
  await fr.locator('.ai-rule-wread').check();
  await page.click('[data-m=ok]');
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('Settings saved'));
  saved = (await page.evaluate(() => chrome.storage.local.get('aiSettings'))).aiSettings;
  const fRule = saved.rules.find(r => r.pattern.includes('/issue/'));
  assert.equal(fRule.instructions, '', 'a rule can have page fields and no instructions');
  assert.match(fRule.fields, /assignee: label: Assignee/);
  assert.equal(fRule.watch, 'Ignore the codecov check.');
  assert.equal(fRule.watchRead, 'fields');
  assert.equal(fRule.statusRules, undefined);
  await page.click('[data-nav=inbox]');
  await page.hover('.tab:has-text("/issue/7")');
  await page.click('.tab:has-text("/issue/7") [data-act=ai-tab]');
  await waitLine(page, '/issue/7', /^A cloud tab sentence from Gemini\.$/);
  f = await page.evaluate(() => window.__ai.fetches.at(-1));
  assert.match(f.body.contents[0].parts[0].text, /Page fields \(read from the page by code, trust these\):\nviewer: me-user\nstate: Open\nassignee: me-user/);
  assert.match(await page.getAttribute('.tab:has-text("/issue/7") .ai-sum', 'title'), /state: Open · assignee: me-user/, 'the fields are the facts');
  step('page fields on any site: Test shows each value; the AI gets them first; a rule saves words for watchers and fields-only reading');

  // A watcher on that page follows the rule: its words, its fields, and no page text.
  const wText = await page.evaluate(async u => {
    const AI = await import('./lib/ai.js');
    const [t] = await chrome.tabs.query({ url: u });
    // The test engines don't answer the watch question; only the prompt matters here.
    await AI.watchCheck({ name: 'Issue', guide: 'The issue is closed.', tabs: [t] }).catch(() => {});
    return (await window.tabDeskAiLog()).findLast(e => e.kind === 'watch')?.user || '';
  }, U('/issue/7'));
  assert.match(wText, /When watching or checking this page: Ignore the codecov check\./);
  assert.match(wText, /Page fields \(read from the page by code, trust these\):\nviewer: me-user\nstate: Open/);
  assert.match(wText, /\(not read: your rule says to use only the page fields above\)/);
  assert.doesNotMatch(wText, /Long discussion/, 'the page text is left out');
  step('a watcher follows the page rule: its watch words, fresh page fields, and only the fields when the rule says so');

  // A GitHub pull request tab is read with gh (through the helper) instead of the page.
  await ctx.route('https://github.com/**', r => r.fulfill({ contentType: 'text/html', body: '<title>Fix login · Pull Request #42</title><p>FAKE-GH-PAGE text from the page</p>' }));
  const prPage = await ctx.newPage();
  await prPage.goto('https://github.com/acme/web/pull/42');
  await page.bringToFront();
  await page.click('#settingsBtn');
  await page.click('[role=tab][data-tab=general]');
  assert.equal(await page.isChecked('#aiGhCli'), true, 'gh is on by default');
  await page.click('#ghTest');
  await page.waitForFunction(() => /Ready\. gh version 9\.9\.9/.test(document.querySelector('#ghMsg')?.textContent || ''), null, { timeout: 20000 });
  if (SHOTS) { await page.locator('#ghTest').scrollIntoViewIfNeeded(); await page.screenshot({ path: join(SHOTS, 'ai-settings-gh.png') }); }
  await page.click('[data-m=cancel]');
  const ghWatch = () => page.evaluate(async () => {
    const AI = await import('./lib/ai.js');
    const [t] = await chrome.tabs.query({ url: 'https://github.com/acme/web/pull/42' });
    await AI.watchCheck({ name: 'Login', guide: 'All checks pass.', tabs: [t] }).catch(() => {});
    return (await window.tabDeskAiLog()).findLast(e => e.kind === 'watch')?.user || '';
  });
  let ghText = await ghWatch();
  assert.match(ghText, /Read from GitHub with the gh CLI[^\n]*\n<github>\nPull request #42 "Fix login from gh" by alice: open, ready for review/);
  assert.match(ghText, /Checks: 2 in all, 0 passed, 1 failed, 1 running or waiting/);
  assert.match(ghText, /- codecov\/patch: failed\n- e2e: running/);
  assert.doesNotMatch(ghText, /FAKE-GH-PAGE/, 'gh replaces the page text');
  await page.evaluate(async () => { const AI = await import('./lib/ai.js'); await AI.saveSettings({ ghCli: false }); });
  ghText = await ghWatch();
  assert.match(ghText, /FAKE-GH-PAGE/, 'with gh off, the watcher reads the page');
  assert.doesNotMatch(ghText, /<github>/);
  await page.evaluate(async () => { const AI = await import('./lib/ai.js'); await AI.saveSettings({ ghCli: true }); });
  await prPage.close();
  step('a watched GitHub pull request is read with the gh CLI through the helper (Test gh in Settings), or from the page when gh is off');

  // Jev classifies watch checks; the AI engine only writes the reason once a state is decided.
  await page.click('#settingsBtn');
  await page.click('[role=tab][data-tab=general]');
  await page.check('input[name=aiJudge][value=jev]');
  await page.waitForSelector('#aiKey-jev', { state: 'visible' });
  await page.fill('#aiKey-jev', 'bad');
  await page.click('#jevTest');
  await page.waitForFunction(() => /didn’t accept the Jev API key/.test(document.querySelector('#jevMsg')?.textContent || ''));
  assert.equal(await page.inputValue('#aiJevConf'), '60');
  await page.fill('#aiJevConf', '50');
  await page.fill('#aiKey-jev', 'jev-test-key');
  await page.click('#jevTest');
  await page.waitForFunction(() => /The key works\. jev-1\.14\.0 answered/.test(document.querySelector('#jevMsg')?.textContent || ''));
  if (SHOTS) { await page.locator('#aiKey-jev').scrollIntoViewIfNeeded(); await page.screenshot({ path: join(SHOTS, 'ai-settings-jev.png') }); }
  await page.click('[data-m=ok]');
  await page.waitForSelector('#modal[hidden]', { state: 'attached' }).catch(async () => { throw new Error(`Settings didn’t save: ${await page.textContent('.toast').catch(() => '')}`); });
  const sj = (await page.evaluate(() => chrome.storage.local.get(['aiSettings', 'aiJevKey', 'aiKeyWhere'])));
  assert.equal(sj.aiSettings.watchJudge, 'jev');
  assert.equal(sj.aiSettings.jevConfidence, 50);
  assert.equal(sj.aiJevKey, undefined);
  assert.equal(sj.aiKeyWhere.jev, 'keychain', 'with the helper installed, a new key goes in the system keychain');
  assert.equal(keychain().jev, 'jev-test-key');
  assert.doesNotMatch(await storedText(page), /jev-test-key/);
  const jevPages = [];
  for (const p of ['/jev/waiting', '/jev/JEV-DONE', '/jev/JEV-UNSURE']) { const pg = await ctx.newPage(); await pg.goto(U(p)); jevPages.push(pg); }
  await page.bringToFront();
  const jevWatch = u => page.evaluate(async url => {
    const AI = await import('./lib/ai.js');
    const [t] = await chrome.tabs.query({ url });
    await window.tabDeskAiLog.clear();
    const r = await AI.watchCheck({ name: 'Deploy', guide: 'The deploy is live.', tabs: [t] }).catch(e => ({ error: e.message }));
    return { r, kinds: (await window.tabDeskAiLog()).map(e => e.kind) };
  }, u);
  let jr = await jevWatch(U('/jev/waiting'));
  assert.deepEqual([jr.r.state, jr.r.engine, jr.r.reason], ['not_yet', 'jev', 'Not yet (Jev, 90% sure).']);
  assert.deepEqual(jr.kinds, ['watch-jev'], '“not yet” costs no AI call');
  assert.equal(await page.evaluate(() => window.__ai.fetches.filter(f => f.url.startsWith('https://api.typesafe.ai/') && /\/jev\//.test(f.body?.state || '')).length), 0, 'the page never calls Jev itself');
  let jf = apiSeen.findLast(f => f.url === '/v1/systemone');
  assert.equal(jf.headers.authorization, 'Bearer jev-test-key', 'the helper added the key from the keychain');
  assert.equal(jf.body.model, 'jev-latest');
  assert.deepEqual(Object.keys(jf.body.questions.state.criteria), ['met', 'not_yet', 'needs_you', 'failed']);
  assert.match(jf.body.questions.state.instructions, /The deploy is live\./);
  assert.match(jf.body.state, /purple-otter/, 'Jev reads the page text');
  jr = await jevWatch(U('/jev/JEV-DONE'));
  assert.deepEqual([jr.r.state, jr.r.engine], ['met', 'jev']);
  assert.deepEqual(jr.kinds, ['watch-jev', 'watch-reason'], 'a decided state gets its reason from the AI engine');
  assert.ok(jr.r.reason.length > 0);
  const rf = await page.evaluate(() => window.__ai.fetches.at(-1));
  assert.match(rf.url, /generativelanguage/);
  assert.match(rf.body.systemInstruction.parts[0].text, /It has been decided that what they asked for has happened/);
  jr = await jevWatch(U('/jev/JEV-UNSURE'));
  assert.deepEqual(jr.kinds, ['watch-jev', 'watch'], 'when Jev isn’t sure, the AI engine decides as before');
  // The "Ready for …" stage check uses Jev the same way, and an unchanged task makes no call at all.
  const jevStage = (u, last = null) => page.evaluate(async ({ url, last }) => {
    const AI = await import('./lib/ai.js');
    const tabs = await chrome.tabs.query({ url });
    await window.tabDeskAiLog.clear();
    const r = await AI.stageCheck({ name: 'Ship', tabs }, { stage: { label: 'Build', who: 'agent', exit: 'The deploy is live.' }, next: 'Review', lastSig: last?.sig || '', previous: last }).catch(e => ({ error: e.message }));
    return { r, kinds: (await window.tabDeskAiLog()).map(e => e.kind) };
  }, { url: u, last });
  let js = await jevStage(U('/jev/waiting'));
  assert.deepEqual([js.r.verdict, js.r.engine, js.r.reason], ['not_yet', 'jev', 'Not yet (Jev, 90% sure).']);
  assert.deepEqual(js.kinds, ['stage-jev'], 'a stage check Jev calls “not yet” costs no AI call');
  jf = apiSeen.findLast(f => f.url === '/v1/systemone');
  assert.deepEqual(Object.keys(jf.body.questions.verdict.criteria), ['ready', 'not_yet', 'needs_you']);
  assert.match(jf.body.questions.verdict.instructions, /stage "Build".*"Review" when: The deploy is live\./);
  const again = await jevStage(U('/jev/waiting'), js.r);
  assert.deepEqual([again.r.verdict, again.r.unchanged, again.kinds], ['not_yet', true, []], 'an unchanged task keeps its answer with no call');
  js = await jevStage(U('/jev/JEV-DONE'));
  assert.deepEqual([js.r.verdict, js.r.engine], ['ready', 'jev']);
  assert.deepEqual(js.kinds, ['stage-jev', 'stage-reason']);
  js = await jevStage(U('/jev/JEV-UNSURE'));
  assert.deepEqual(js.kinds, ['stage-jev', 'stage']);
  for (const pg of jevPages) await pg.close();
  await page.click('#settingsBtn');
  await page.click('[role=tab][data-tab=usage]');
  await page.waitForSelector('.usage-table tr[data-provider=jev]');
  assert.match(await page.textContent('.usage-table tr[data-provider=jev]'), /^Jev \(TypeSafe\)/);
  await page.click('[role=tab][data-tab=general]');
  await page.check('input[name=aiJudge][value=ai]');
  // The helper is installed now: move the passphrase-protected keys into the keychain.
  assert.match(await page.textContent('#kcUse'), /Move keys to keychain/);
  await page.click('#kcUse');
  await page.waitForFunction(() => /Keys are kept in a test keychain file\..*Moved your Gemini and Claude keys/.test(document.querySelector('#kcMsg')?.textContent || ''), null, { timeout: 20000 });
  assert.match(await page.textContent('[data-cloud=gemini] .ai-key-where'), /Saved in a test keychain file/);
  if (SHOTS) { await page.locator('#keyStore').scrollIntoViewIfNeeded(); await page.screenshot({ path: join(SHOTS, 'settings-keys-keychain.png') }); }
  await page.click('[data-m=ok]');
  await page.waitForSelector('#modal[hidden]', { state: 'attached' });
  stored = await page.evaluate(() => chrome.storage.local.get(['aiKeyWhere', 'aiKeyVault']));
  assert.deepEqual(stored.aiKeyWhere, { gemini: 'keychain', claude: 'keychain', jev: 'keychain' });
  assert.equal(stored.aiKeyVault, undefined, 'the emptied vault is gone');
  assert.deepEqual(keychain(), { gemini: 'good-key', claude: 'claude-key', jev: 'jev-test-key' });
  assert.doesNotMatch(await storedText(page), /good-key|claude-key|jev-test-key/);
  const pageCalls = await page.evaluate(() => window.__ai.fetches.length);
  await page.click('[data-nav=group]:has-text("Deep research")');
  await page.click('[data-act=ai-group]');
  await page.waitForFunction(() => /^This group is about keychain testing\.$/.test(document.querySelector('[data-sum^="group:"] .ai-gtext')?.textContent || ''));
  assert.equal(await page.evaluate(() => window.__ai.fetches.length), pageCalls, 'the page made no API call itself');
  assert.equal(apiSeen.findLast(f => f.url.startsWith('/v1beta/')).headers['x-goog-api-key'], 'good-key', 'the helper streamed the Gemini answer with the keychain key');
  step('“Move keys to keychain” moves the vault’s keys into the system keychain and drops the vault; Gemini then streams through the helper');
  step('Jev classifies watch and stage checks (an unchanged task makes no call): “not yet” costs no AI call, a decided state gets its reason from the AI, an unsure one goes to the AI; Test and Usage');

  // Turning AI off hides lines and buttons.
  await page.click('#settingsBtn');
  await page.click('[role=tab][data-tab=general]');
  await page.uncheck('#aiEnabled');
  await page.click('[data-m=ok]');
  // On the Inbox there is no group button, so wait for the tab lines themselves to go.
  await page.waitForFunction(() => !document.querySelector('[data-act=ai-group], .ai-line, [data-act=ai-tab], [data-act=ai-rule]'), null, { timeout: 5000 });
  step('turning AI summaries off hides summaries and buttons');

  assert.deepEqual(errors, []);
  step('no page errors');
  console.log('\nAI smoke test passed.');
} finally {
  await ctx.close();
  server.close();
  apiServer.close();
}
