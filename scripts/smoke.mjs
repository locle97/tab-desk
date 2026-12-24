// End-to-end smoke test: loads the unpacked extension into Chromium with
// Playwright, opens real tabs and groups, and drives the Tab Desk page.
// Run with: npm run smoke   (needs the `playwright` package and a Chromium build)

import { createServer } from 'node:http';
import { mkdtempSync, cpSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

// A test copy of the extension with page access granted up front: headless Chromium can't answer the
// permission prompt, and the Watch button's picker runs a script on the page.
const EXT = mkdtempSync(join(tmpdir(), 'tabdesk-ext-'));
cpSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'src'), EXT, { recursive: true });
{
  const mf = JSON.parse(readFileSync(join(EXT, 'manifest.json'), 'utf8'));
  mf.host_permissions = ['<all_urls>'];
  writeFileSync(join(EXT, 'manifest.json'), JSON.stringify(mf, null, 2));
}
const SHOTS = process.env.SHOTS_DIR;

const server = createServer((req, res) => {
  res.setHeader('content-type', 'text/html');
  res.end(`<!doctype html><title>Page ${req.url}</title><h1>${req.url}</h1>`);
}).listen(0);
const port = server.address().port;
const A = p => `http://localhost:${port}${p}`;
const B = p => `http://127.0.0.1:${port}${p}`;

const ctx = await chromium.launchPersistentContext(mkdtempSync(join(tmpdir(), 'tabdesk-')), {
  headless: true,
  channel: 'chromium',
  args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`],
  viewport: { width: 1280, height: 940 },
});
const errors = [];
let sw = ctx.serviceWorkers()[0] || await ctx.waitForEvent('serviceworker');
const extId = new URL(sw.url()).host;
const step = msg => console.log('✓', msg);

try {
  // Open some tabs: two groups worth plus Inbox tabs and a duplicate.
  const urls = [A('/checkout'), A('/pr/1284'), A('/docs'), B('/incident'), B('/logs'), A('/news/1'), A('/news/2'), A('/pr/1284')];
  for (const u of urls) { const p = await ctx.newPage(); await p.goto(u); }

  const page = await ctx.newPage();
  page.on('pageerror', e => errors.push(e.message));
  page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });
  await page.goto(`chrome-extension://${extId}/dashboard.html`);

  // Make two groups through the real API.
  await page.evaluate(async ({ a, b }) => {
    const tabs = await chrome.tabs.query({});
    const id = u => tabs.find(t => t.url === u).id;
    const g1 = await chrome.tabs.group({ tabIds: [id(a + '/checkout'), tabs.find(t => t.url === a + '/pr/1284').id, id(a + '/docs')] });
    await chrome.tabGroups.update(g1, { title: 'Checkout redesign', color: 'blue' });
    const g2 = await chrome.tabs.group({ tabIds: [id(b + '/incident'), id(b + '/logs')] });
    await chrome.tabGroups.update(g2, { title: 'Incident 4821', color: 'red' });
  }, { a: `http://localhost:${port}`, b: `http://127.0.0.1:${port}` });

  // The sidebar starts folded to icons; unfold it (remembered) to work with the group list.
  const railW = () => page.$eval('.side', n => Math.round(n.getBoundingClientRect().width));
  assert.equal(await railW(), 58, 'folded to icons at first');
  assert.equal(await page.isVisible('[data-nav=group]'), false);
  assert.equal(await page.isVisible('.nav-item[data-nav=workspaces]'), true, 'every page is one click away in the rail');
  await page.click('#foldBtn');
  assert.equal(await railW(), 272);
  await page.reload();
  await page.waitForSelector('[data-nav=group]');
  assert.equal(await railW(), 272, 'unfolded is remembered');
  step('the sidebar folds to icons, and remembers it');

  // Wait for both groups and their titles (a group shows as Untitled for a moment after it's made).
  await page.waitForFunction(() => [...document.querySelectorAll('[data-nav=group] .name')].map(n => n.textContent).join('|') === 'Checkout redesign|Incident 4821');
  const names = await page.$$eval('[data-nav=group] .name', ns => ns.map(n => n.textContent));
  assert.deepEqual(names, ['Checkout redesign', 'Incident 4821']);
  step('sidebar lists live groups');

  assert.match(await page.textContent('#dupBtn'), /1 duplicate tab/);
  step('duplicate counter');

  // Board: the default view. Every group is a task on the line of stages, new ones in the first stage.
  assert.equal(await page.getAttribute('[data-nav=dashboard]', 'aria-current'), 'true');
  await page.waitForFunction(() => document.querySelectorAll('.b-row').length === 2);
  assert.deepEqual(await page.$$eval('.b-lane', ls => ls.map(l => l.dataset.lane)), ['plan', 'build', 'review', 'test', 'ship']);
  assert.deepEqual((await page.$$eval('.b-lane[data-lane=plan] .b-row .nm', ns => ns.map(n => n.textContent))).sort(), ['Checkout redesign', 'Incident 4821']);
  assert.equal((await page.textContent('.b-row:has-text("Incident 4821") .b-act.watch')).trim(), 'Watch');
  assert.equal(await page.$$eval('.b-act', bs => bs.filter(b => /Move to/.test(b.textContent)).length), 0, 'no Move to buttons');
  assert.equal(await page.locator('.b-exit').count(), 0, 'no “Next when” line under the stage header');
  assert.doesNotMatch(await page.textContent('#board'), /Next when/);
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'board.png') });
  step('board shows every group as a task in the first stage, without the stage rule text');

  // A closed row lists its tabs in tab-strip order; one click switches to a tab and the order stays.
  const brow = n => `.b-row:has-text("${n}")`;
  assert.equal(await page.locator(`${brow('Checkout redesign')} .b-tablist.mini .b-tabrow`).count(), 3, 'every tab of a 3-tab group shows');
  assert.equal(await page.locator('.b-v, .b-desc, .b-ack, [data-act=b-triage], [data-act=b-check]').count(), 0, 'no AI summary or stage check anywhere');
  assert.doesNotMatch(await page.textContent('.dash-bar'), /Check all stages|Summarize|needs you/i);
  const docsUrl = A('/docs');
  const rowOrder = () => page.$$eval(`${brow('Checkout redesign')} .b-tabrow.mini .b-tab`, bs => bs.map(b => b.title.split('\n').pop()));
  const orderBefore = await rowOrder();
  await page.click(`${brow('Checkout redesign')} .b-tabrow.mini .b-tab[title*="${docsUrl}"]`);
  await page.waitForFunction(async u => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.url === u, docsUrl);
  await page.bringToFront();
  assert.equal(await page.isVisible('.b-detail'), false, 'a tab click doesn’t open the card');
  await page.waitForFunction(u => [...document.querySelectorAll('.b-row')].find(r => r.textContent.includes('Checkout redesign'))?.querySelector(`.b-tabrow.mini.active .b-tab[title*="${u}"]`), docsUrl);
  assert.deepEqual(await rowOrder(), orderBefore, 'switching to a tab does not reorder the row');
  step('a closed row lists its tabs in tab-strip order; a click switches to the tab without reordering; no summaries or stage checks');

  // The card: its stage, no note field and no stage rule. Any stage can be picked.
  await page.click(`${brow('Incident 4821')} .b-name`);
  await page.waitForSelector('.b-detail [data-bplace]');
  assert.equal(await page.locator(`${brow('Incident 4821')} .b-tablist.mini`).count(), 1, 'the card on the board stays as it was');
  assert.equal(await page.locator('.b-detail textarea:not(.ch-field textarea)').count(), 0, 'no note field');
  assert.equal(await page.getAttribute('.b-views [data-view=chat]', 'aria-selected'), 'true', 'a card opens on its chat');
  assert.doesNotMatch(await page.textContent('.b-detail'), /Your note|Next when|Check now|Ready for/i);
  assert.equal(await page.inputValue('.b-detail [data-bplace]'), 'plan');
  await page.selectOption('.b-detail [data-bplace]', 'review');
  await page.waitForSelector(`.b-lane[data-lane=review] ${brow('Incident 4821')}`);
  await page.waitForTimeout(700);
  await page.reload();
  await page.waitForSelector(`.b-lane[data-lane=review] ${brow('Incident 4821')}`);
  step('a row opens its card, with its stage and no note field or stage rule; the Stage select moves it');

  // Any stage in one drag: skip ahead, straight to Done, back from Done, and undo.
  // Right after the reload the board may still redraw once; drag again if the first drop landed on the old row.
  await page.waitForTimeout(400);
  await page.dragAndDrop(brow('Incident 4821'), '.b-lane[data-lane=ship]');
  if (!(await page.waitForSelector(`.b-lane[data-lane=ship] ${brow('Incident 4821')}`, { timeout: 3000 }).catch(() => null))) await page.dragAndDrop(brow('Incident 4821'), '.b-lane[data-lane=ship]');
  await page.waitForSelector(`.b-lane[data-lane=ship] ${brow('Incident 4821')}`);
  // Drop on the strip's left end: the undo toast sits over its middle.
  await page.dragAndDrop(`.b-lane[data-lane=plan] ${brow('Checkout redesign')} .b-name`, '.b-done', { targetPosition: { x: 30, y: 12 } });
  await page.waitForSelector('.b-done-row:has-text("Checkout redesign")');
  await page.dragAndDrop('.b-done-row:has-text("Checkout redesign")', '.b-lane[data-lane=build]');
  await page.waitForSelector(`.b-lane[data-lane=build] ${brow('Checkout redesign')}`);
  await page.dragAndDrop(brow('Incident 4821'), '.b-lane[data-lane=test]');
  await page.waitForSelector(`.b-lane[data-lane=test] ${brow('Incident 4821')}`);
  await page.click('.toast button');
  await page.waitForSelector(`.b-lane[data-lane=ship] ${brow('Incident 4821')}`);
  await page.dragAndDrop(brow('Incident 4821'), '.b-lane[data-lane=test]');
  await page.waitForSelector(`.b-lane[data-lane=test] ${brow('Incident 4821')}`);
  assert.equal((await page.evaluate(async () => (await chrome.storage.local.get('watchers')).watchers || [])).length, 0, 'moving a task to a stage starts no watcher');
  step('drag to any stage: skip ahead, to Done and back out of it, back, and undo; no watcher starts by itself');

  // The opened card: its stage, the tabs to jump to, no history or move buttons.
  await page.click(`${brow('Incident 4821')} .b-name`);
  await page.click('.b-views [data-view=tabs]');
  await page.waitForSelector('.b-detail .b-tablist');
  assert.ok(await page.$$eval('.b-detail .b-tab', ns => ns.length) >= 1);
  assert.equal(await page.$$eval('.b-detail [data-act=b-move], .b-detail .b-trail', ns => ns.length), 0);
  const cardOrder = () => page.$$eval('.b-detail .b-tabrow', ns => ns.map(n => +n.dataset.tid));
  const order0 = await cardOrder();
  const stripIds = await page.evaluate(async ids => (await Promise.all(ids.map(id => chrome.tabs.get(id)))).sort((a, b) => a.index - b.index).map(t => t.id), order0);
  assert.deepEqual(order0, stripIds, 'the card lists tabs in tab strip order');
  const logsUrl = await page.$eval('.b-detail .b-tabrow:last-child .b-tab', b => b.title.split('\n')[1]);
  await page.click('.b-detail .b-tabrow:last-child .b-tab');
  await page.waitForFunction(async u => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.url === u, logsUrl);
  await page.bringToFront();
  await page.waitForSelector('.b-detail .b-tabrow:last-child.active');
  assert.deepEqual(await cardOrder(), order0, 'switching to a tab doesn’t move it in the list');
  assert.equal(await page.locator('.b-detail .b-tabrow.active').count(), 1, 'the tab you’re on is highlighted');
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'board-card.png') });
  step('the opened card lists its tabs in tab strip order; a tab click switches to it and highlights it, without moving it');

  // Watch is a quick action: the picker opens on the tab, you click the part, and it's watched.
  if (!(await page.isVisible('.b-detail'))) await page.click(`${brow('Incident 4821')} .b-name`);
  await page.click('.b-views [data-view=tabs]');
  assert.equal(await page.locator('.b-detail .b-label:text-is("Watching")').count(), 0, 'no separate Watching section');
  // Headless Chromium can't answer the page access prompt: say yes for it.
  await page.evaluate(() => { window.__realReq = chrome.permissions.request; chrome.permissions.request = async () => true; });
  const pageOf = path => ctx.pages().find(p => p.url() === B(path));
  const quickWatch = async (path, pickIt) => {
    const tid = await page.evaluate(async u => (await chrome.tabs.query({ url: u }))[0].id, B(path));
    await page.hover(`.b-detail .b-tabrow[data-tid="${tid}"]`);
    await page.click(`.b-detail .b-tabrow[data-tid="${tid}"] [data-act=b-watch]`);
    const tp = pageOf(path);
    await tp.waitForSelector('tab-desk-picker');
    await pickIt(tp);
    await page.bringToFront();
    return tid;
  };
  // Point at the heading (the picker's own layer takes the clicks, so move the mouse there).
  const pointAt = async (tp, sel) => { const b = await tp.locator(sel).boundingBox(); await tp.mouse.move(b.x + 10, b.y + b.height / 2); };
  const incTid = await quickWatch('/incident', async tp => {
    await pointAt(tp, 'h1');
    if (SHOTS) await tp.screenshot({ path: join(SHOTS, 'watch-picker.png') });
    await tp.mouse.down(); await tp.mouse.up();
  });
  await page.waitForSelector('.toast:has-text("Watching")');
  assert.match(await page.textContent('.toast'), /Watching h1: “\/incident” on “Page \/incident”\. You’ll get a notification when it changes\./);
  assert.deepEqual(await page.$$eval('.toast button', ns => ns.map(n => n.textContent)), ['Options', 'Undo']);
  await page.waitForFunction(() => document.querySelectorAll('.b-detail .b-wlist li').length === 1);
  if (SHOTS) { await page.waitForSelector('.b-wlist li'); await page.waitForTimeout(400); await page.screenshot({ path: join(SHOTS, 'board-quick-watch.png') }); }
  let qw = await page.evaluate(async () => (await chrome.storage.local.get('watchers')).watchers.at(-1));
  assert.deepEqual([qw.mode, qw.tabId, qw.pick.label, qw.guide, qw.every, qw.giveUp, qw.notify], ['change', incTid, 'h1: “/incident”', 'Any change in h1: “/incident”', 60, 4 * 3600, true]);
  assert.ok((await sw.evaluate(async () => (await chrome.alarms.getAll()).map(a => a.name))).some(n => n === `watch:${qw.id}`), 'its alarm runs');
  assert.match(await page.textContent(`${brow('Incident 4821')} .b-act.watch`), /Watch\s*1/);
  step('Watch on a tab opens the picker on it; one click on a part starts a no-AI watcher with its alarm, and the toast offers Options and Undo');

  // Esc cancels; Whole page from the picker watches all of it; a second watcher shows on the same tab.
  await quickWatch('/incident', tp => tp.keyboard.press('Escape'));
  await page.waitForTimeout(300);
  assert.equal(await page.evaluate(async () => (await chrome.storage.local.get('watchers')).watchers.length), 1, 'Esc starts nothing');
  await quickWatch('/incident', tp => tp.click('tab-desk-picker >> button:has-text("Whole page")'));
  await page.waitForSelector('.toast:has-text("Watching the page")');
  await page.waitForFunction(() => document.querySelectorAll('.b-detail .b-wlist li').length === 2);
  qw = await page.evaluate(async () => (await chrome.storage.local.get('watchers')).watchers.at(-1));
  assert.deepEqual([qw.pick, qw.guide], [undefined, 'Any change on the page']);
  await page.waitForFunction(id => document.querySelectorAll(`.b-detail .b-tabrow[data-tid="${id}"] .b-wlist li`).length === 2, incTid);
  assert.deepEqual(await page.$$eval('.b-detail .b-wlist li .b-dim', ns => ns.map(n => n.title === n.textContent && n.title.length > 0)), [true, true], 'hover shows a watcher’s whole line');
  assert.equal(await page.$$eval('.b-detail .b-wlist li', ns => ns.every(n => getComputedStyle(n.querySelector('.b-dim')).whiteSpace === 'nowrap')), true, 'the line stays one line');
  assert.match(await page.getAttribute(`.b-detail .b-tabrow[data-tid="${incTid}"] .b-tabwatch`, 'title'), /2 running/);
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'board-watchers.png') });
  // Undo removes the one just started.
  await page.click('.toast button:has-text("Undo")');
  await page.waitForFunction(() => document.querySelectorAll('.b-detail .b-wlist li').length === 1);
  // Closed, the row shows the watcher as a mark on its tab.
  await page.keyboard.press('Escape');
  await page.waitForFunction(id => document.querySelectorAll(`.b-row .b-tabrow.mini[data-tid="${id}"] .b-wmark.st-on`).length === 1, incTid);
  assert.equal(await page.locator(`${brow('Incident 4821')}.cs-watch`).count(), 1, 'a watched card has a blue border');
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'board-tab-marks.png') });
  step('Esc in the picker starts nothing; Whole page watches all of it; two watchers show on that tab’s row; Undo removes the new one');

  // Options (or a watcher's mark on its tab): the Watch sheet for that watcher. No AI anywhere in it.
  await page.click(`${brow('Incident 4821')} .b-wmark`);
  await page.waitForSelector('.w-sheet');
  assert.match(await page.textContent('.dialog-head h2'), /Change a watcher on “Page \/incident”/);
  assert.equal(await page.locator('#wMode, #wGuide, #wPresets, #wAsk, #wMove').count(), 0, 'no AI options');
  assert.match(await page.textContent('#wRead'), /Only the part you picked: h1: “\/incident”\./);
  assert.equal(await page.$$eval('.w-tabs input', ns => ns.every(n => n.type === 'radio')), true, 'one tab per watcher');
  const everyPressed = () => page.textContent('#wEvery [aria-pressed=true]').then(t => t.trim());
  assert.equal(await everyPressed(), '1 min', 'nothing picked yet: 1 minute');
  await page.fill('#wMatch', 'ready');
  await page.check('#wIgnoreNum');
  await page.click('#wEvery button:has-text("5 min")');
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'watch-sheet.png') });
  await page.click('[data-m=ok]');
  await page.waitForFunction(() => [...document.querySelectorAll('.b-row .b-wmark')].some(n => n.title.includes('It says “ready” in h1')));
  const chW = await page.evaluate(async () => (await chrome.storage.local.get('watchers')).watchers);
  assert.equal(chW.length, 1, 'Update replaces the watcher');
  assert.deepEqual([chW[0].mode, chW[0].match, chW[0].ignoreNumbers, chW[0].repeat, chW[0].every, chW[0].pick.label], ['change', 'ready', true, false, 300, 'h1: “/incident”']);
  assert.equal(await page.evaluate(async () => (await chrome.storage.local.get('watchEvery')).watchEvery), 300);
  // The next quick watch checks as often as you last picked.
  await page.click(`${brow('Incident 4821')} .b-name`);
  await page.waitForSelector('.b-detail');
  await page.click('.b-views [data-view=tabs]');
  await quickWatch('/logs', async tp => { await pointAt(tp, 'h1'); await tp.mouse.down(); await tp.mouse.up(); });
  await page.waitForFunction(() => document.querySelectorAll('.b-detail .b-wlist li').length === 2);
  assert.equal(await page.evaluate(async () => (await chrome.storage.local.get('watchers')).watchers.at(-1).every), 300, 'a new watcher starts from the 5 minutes you picked last');
  await page.evaluate(async () => { const W = await import('./lib/watch.js'); for (const w of await W.listWatchers()) await W.removeWatcher(w.id); });
  await page.waitForFunction(() => document.querySelectorAll('.b-detail .b-wlist li').length === 0);
  await page.keyboard.press('Escape');
  await page.waitForSelector('.b-detail', { state: 'detached' });
  assert.equal((await sw.evaluate(async () => (await chrome.alarms.getAll()).filter(a => a.name.startsWith('watch:')).length)), 0);
  step('Options and the chip open the Watch sheet (no AI): words to wait for, what counts, check interval, which the next Watch remembers');

  // A watcher that changed stops checking and shows green; Watch again starts it again.
  await page.evaluate(async () => {
    const W = await import('./lib/watch.js');
    const [t] = await chrome.tabs.query({ url: '*://127.0.0.1/incident' });
    const quiet = { notifyFn: async () => {} };
    const a = await W.startWatcher({ group: 'Incident 4821', tabId: t.id, url: t.url, pick: { sels: ['h1'], label: 'h1: “Status”' }, every: 60 });
    await W.startWatcher({ group: 'Incident 4821', tabId: t.id, url: t.url, match: 'rolled back', every: 60 });
    let text = 'Building';
    const read = async () => ({ text, read: 'picked' });
    await W.runCheck(a.id, { ...quiet, read });
    text = 'Ready';
    await W.runCheck(a.id, { ...quiet, read });
  });
  await page.waitForSelector(`${brow('Incident 4821')} .b-wmark.st-met`);
  assert.equal(await page.locator(`${brow('Incident 4821')}.cs-done`).count(), 1, 'a changed watch turns the border green');
  assert.match(await page.textContent(`${brow('Incident 4821')} .b-act.watch`), /Watch\s*1/, 'only the running one counts');
  assert.equal((await sw.evaluate(async () => (await chrome.alarms.getAll()).filter(a => a.name.startsWith('watch:')).length)), 1, 'settled watchers have no alarm');
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'board-settled.png') });
  await page.click(`${brow('Incident 4821')} .b-wmark.st-met`);
  await page.waitForSelector('.w-result.st-met');
  assert.match(await page.textContent('.w-result'), /Now “Ready” \(was “Building”\)/);
  await page.click('[data-m=cancel]');
  await page.click(`${brow('Incident 4821')} .b-name`);
  await page.click('.b-wlist li.st-met [data-act=b-wresume]');
  await page.waitForFunction(() => !document.querySelector('.b-wlist li.st-met') && document.querySelectorAll('.b-wlist li.st-on').length === 2);
  await page.evaluate(async () => { const W = await import('./lib/watch.js'); const [w] = await W.listWatchers(); await W.stopWatcher(w.id); await W.updateWatcher(w.id, { seen: false }); });
  await page.waitForSelector('.b-wlist li.st-stopped');
  await page.click('.b-wlist li.st-stopped [data-act=b-wseen]');
  await page.waitForFunction(() => !document.querySelector('.b-wlist li.st-stopped'));
  step('a watcher that changed stops and shows green with what changed; Watch again resumes, Dismiss hides');

  // Looking at the tab clears its mark: from the board, and from Chrome's own tab strip.
  await page.keyboard.press('Escape');
  await page.waitForSelector('.b-detail', { state: 'detached' });
  const unsee = () => page.evaluate(async () => { const W = await import('./lib/watch.js'); const [w] = await W.listWatchers(); await W.updateWatcher(w.id, { state: 'met', seen: false }); });
  const cleared = () => page.waitForFunction(async () => !document.querySelector('.b-wmark.st-met, .b-row.cs-done') && (await chrome.storage.local.get('watchers')).watchers[0].seen);
  for (const how of ['board', 'strip']) {
    await page.bringToFront();
    await unsee();
    await page.waitForSelector(`${brow('Incident 4821')}.cs-done .b-wmark.st-met`);
    if (how === 'board') await page.click(`${brow('Incident 4821')} .b-tabrow:has(.b-wmark.st-met) .b-tab`);
    else await sw.evaluate(async () => { const [t] = await chrome.tabs.query({ url: '*://127.0.0.1/incident' }); await chrome.tabs.update(t.id, { active: true }); });
    await cleared();
  }
  await page.bringToFront();
  await page.evaluate(async () => { const W = await import('./lib/watch.js'); for (const w of await W.listWatchers()) await W.removeWatcher(w.id); chrome.permissions.request = window.__realReq; });
  step('looking at a tab that changed clears its mark and the green border, from the board or the tab strip');

  // Settings has no Watch quick prompts any more (they were words for the AI).
  await page.click('#settingsBtn');
  await page.click('#setTab-board');
  assert.equal(await page.locator('#wpList, #wpAdd').count(), 0);
  await page.click('[data-m=cancel]');
  await page.waitForSelector('#modal', { state: 'hidden' });
  step('Settings › Stages has no Watch quick prompts');

  // Right-click › Watch part of this page: no submenu, one click opens the picker on that tab. (The menu itself needs a real click.)
  const menuHas = id => sw.evaluate(id => new Promise(done => chrome.contextMenus.update(id, {}, () => done(!chrome.runtime.lastError))), id);
  assert.equal(await menuHas('watch'), true);
  for (const id of ['watch:pick', 'watch:page', 'watch:sel', 'watch:sep', 'watch:more']) assert.equal(await menuHas(id), false, `no ${id} under Watch`);
  for (const id of ['delegate', 'delegate:more', 'delegate:agent:ci-fixer']) assert.equal(await menuHas(id), false, 'agents are not in the page menu: Chat and Watch only');
  const rightClickWatch = async pickIt => {
    await sw.evaluate(async u => {
      // Headless Chromium can't answer the page access prompt: say yes for it.
      self.__realReq ??= chrome.permissions.request;
      chrome.permissions.request = async () => true;
      const [tab] = await chrome.tabs.query({ url: u });
      chrome.contextMenus.onClicked.dispatch({ menuItemId: 'watch', pageUrl: tab.url }, tab);
    }, B('/logs'));
    const tp = pageOf('/logs');
    await tp.waitForSelector('tab-desk-picker', { timeout: 5000 });
    await pickIt(tp);
    await tp.waitForSelector('tab-desk-picker', { state: 'detached' });
  };
  const watching = () => page.evaluate(async () => (await chrome.storage.local.get('watchers')).watchers || []);
  await rightClickWatch(tp => tp.keyboard.press('Escape'));
  await page.waitForTimeout(300);
  assert.equal((await watching()).length, 0, 'Esc starts nothing');
  await rightClickWatch(async tp => { await pointAt(tp, 'h1'); await tp.mouse.down(); await tp.mouse.up(); });
  await page.waitForFunction(async () => (await chrome.storage.local.get('watchers')).watchers?.length === 1);
  const [rw] = await watching();
  assert.deepEqual([rw.group, rw.pick.label, rw.url, rw.state], ['Incident 4821', 'h1: “/logs”', B('/logs'), 'on']);
  await sw.evaluate(() => { chrome.permissions.request = self.__realReq; });
  await page.evaluate(async id => { const W = await import('./lib/watch.js'); await W.removeWatcher(id); }, rw.id);
  await page.bringToFront();
  step('right-click › Watch opens the picker at once, with no submenu, and Delegate is gone; a click on a part starts its watcher, Esc starts nothing');

  // Closing a watched tab stops its watcher at once.
  const gone = await ctx.newPage();
  await gone.goto(`http://127.0.0.1:${port}/news/9`);
  const goneW = await page.evaluate(async () => {
    const W = await import('./lib/watch.js');
    const [t] = await chrome.tabs.query({ url: '*://127.0.0.1/news/9' });
    return (await W.startWatcher({ group: 'Incident 4821', tabId: t.id, url: t.url, every: 300, giveUp: 3600 })).id;
  });
  await gone.close();
  await page.waitForFunction(async id => {
    const w = ((await chrome.storage.local.get('watchers')).watchers || []).find(x => x.id === id);
    return w?.state === 'stopped' && w.reason === 'Its tab was closed.';
  }, goneW);
  assert.equal((await sw.evaluate(async id => !!(await chrome.alarms.get(`watch:${id}`)), goneW)), false);
  await page.evaluate(async id => { const W = await import('./lib/watch.js'); await W.removeWatcher(id); }, goneW);
  step('closing a watched tab stops its watcher at once');

  // Columns: the five stages side by side.
  await page.waitForFunction(() => { const n = document.querySelector('.board.cols .b-lanes'); return n && getComputedStyle(n).gridTemplateColumns.split(' ').length === 5; });
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'board-columns.png') });
  // Keyboard: J selects the first row, Enter or Space opens its card, Esc closes it.
  await page.click('.dash-count');
  if (await page.isVisible('.b-detail')) await page.keyboard.press('Escape');
  for (const key of ['Enter', ' ']) {
    await page.keyboard.press('j');
    await page.keyboard.press(key);
    await page.waitForSelector('.b-detail');
    assert.equal(await page.locator('tab-desk-picker').count(), 0);
    await page.keyboard.press('Escape');
    await page.waitForSelector('.b-detail', { state: 'detached' });
  }
  step('columns layout and keyboard (J, Enter or Space, Esc)');

  // With a card open, the board keeps its columns readable and scrolls to the card's own; it follows the card to another stage.
  const inView = lane => page.$eval(`.b-lane[data-lane=${lane}]`, n => { const r = n.getBoundingClientRect(), b = n.closest('.b-lanes').getBoundingClientRect(); return r.left >= b.left - 1 && r.right <= b.right + 1; });
  await page.click('[data-nav=group]:has-text("Incident 4821")');
  await page.waitForSelector('.b-detail');
  const beside = await page.evaluate(() => ({ pane: document.querySelector('.pane').getBoundingClientRect().right, card: document.querySelector('.b-detail').getBoundingClientRect().left, lane: document.querySelector('.b-lane').getBoundingClientRect().width }));
  assert.ok(beside.pane <= beside.card + 1, 'the card sits beside the board, not over it');
  assert.ok(beside.lane >= 236, `columns stay readable (${beside.lane}px)`);
  for (const lane of ['plan', 'ship', 'test']) {
    await page.selectOption('.b-detail [data-bplace]', lane);
    await page.waitForSelector(`.b-lane[data-lane=${lane}] ${brow('Incident 4821')}`);
    assert.equal(await inView(lane), true, `${lane} is in view`);
  }
  assert.equal(await page.getAttribute('[data-nav=group]:has-text("Incident 4821")', 'aria-current'), 'true', 'the sidebar marks the open card');
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'board-beside.png') });
  await page.keyboard.press('Escape');
  await page.waitForSelector('.b-detail', { state: 'detached' });
  step('a card opens beside the board, which scrolls to its stage and follows it');

  // New task: N, a name, Enter. It's a group with one new tab, and its chat is ready to type in.
  await page.keyboard.press('n');
  assert.equal(await page.evaluate(() => document.activeElement.id), 'bNewTask');
  const field = await page.evaluate(() => { const b = document.querySelector('.b-newtask').getBoundingClientRect(), i = document.getElementById('bNewTask').getBoundingClientRect(); return { inside: i.left >= b.left && i.right <= b.right && i.bottom <= b.bottom, w: i.width }; });
  assert.ok(field.inside && field.w > 120, `the name field fits its box (${field.w}px)`);
  await page.keyboard.press('Escape');
  await page.waitForSelector('#bNewTask', { state: 'detached' });
  await page.click('.b-lane[data-lane=build] [data-act=b-new]');
  await page.keyboard.type('Incident 4821');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.toast:has-text("already have a task")');
  await page.fill('#bNewTask', 'Write the changelog');
  await page.keyboard.press('Enter');
  await page.waitForSelector(`.b-lane[data-lane=build] ${brow('Write the changelog')}`);
  await page.waitForFunction(() => /^chMsg-/.test(document.activeElement?.id));
  assert.equal(await page.evaluate(async () => (await chrome.tabs.query({ groupId: (await chrome.tabGroups.query({ title: 'Write the changelog' }))[0].id })).length), 1);
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'new-task.png') });
  // Its tabs come from the Inbox, from the card itself.
  await page.click('.b-views [data-view=tabs]');
  await page.click('.b-detail [data-act=b-inbox]');
  await page.click('.b-inbox li:has-text("/news/1") [data-act=b-addtab]');
  await page.waitForSelector('.b-detail .b-tabrow:has-text("/news/1")');
  await page.click('.toast:has-text("Moved 1 tab") button:has-text("Undo")');
  await page.waitForSelector('.b-inbox li:has-text("/news/1")');
  step('New task: a name and Enter make it, with its chat ready; the card adds tabs from the Inbox');

  // Search: a task's name and a stage move it; Enter on a task opens its card; a new name makes a task.
  await page.keyboard.press('Control+k');
  await page.fill('#palInput', 'changelog rev');
  assert.equal(await page.textContent('.pal-item[aria-selected=true] .l'), 'Move Write the changelog to Review');
  await page.keyboard.press('Enter');
  await page.waitForSelector(`.b-lane[data-lane=review] ${brow('Write the changelog')}`);
  await page.keyboard.press('Control+k');
  await page.fill('#palInput', 'checkout re');
  assert.match(await page.textContent('.pal-item[aria-selected=true]'), /Checkout redesign.*Build/s);
  await page.keyboard.press('Enter');
  await page.waitForSelector('.b-detail:has-text("Checkout redesign")');
  await page.click('[data-nav=group]:has-text("Write the changelog")');
  await page.click('.b-detail [data-act=b-menu]');
  await page.click('.menu button:has-text("Close its 1 tab")');
  await page.waitForFunction(() => document.querySelectorAll('.b-row').length === 2);
  assert.equal(await page.isVisible('.b-detail'), false, 'its card goes with it');
  step('search opens cards and moves tasks to a stage; the card’s menu closes the task');

  // Stacked: the stages one under another, for a vertical screen. Its own icon, remembered.
  await page.setViewportSize({ width: 1080, height: 1920 });
  await page.click('[data-act=view][data-v=stack]');
  await page.waitForSelector('.board:not(.cols)');
  const pressed = () => page.$$eval('.dash-tools [data-act=view]', bs => bs.filter(b => b.getAttribute('aria-pressed') === 'true').map(b => b.dataset.v));
  assert.deepEqual(await pressed(), ['stack']);
  const stacked = () => page.$$eval('.b-lane', ls => ls.map(l => l.getBoundingClientRect()).every((r, i, a) => !i || (r.left === a[0].left && r.top >= a[i - 1].bottom)));
  assert.equal(await stacked(), true, 'each stage sits under the one before it');
  assert.equal(await page.evaluate(() => document.querySelector('#main').scrollWidth <= document.querySelector('#main').clientWidth), true, 'no sideways scroll when stacked');
  await page.reload();
  await page.waitForSelector('.board:not(.cols) .b-row');
  assert.deepEqual(await pressed(), ['stack'], 'the stacked layout is remembered');
  const [from, moved] = await page.$eval('.b-row', n => [n.closest('.b-lane').dataset.lane, n.dataset.bgid]);
  const to = from === 'ship' ? 'plan' : 'ship';
  await page.waitForTimeout(400);
  await page.dragAndDrop(`.b-row[data-bgid="${moved}"] .b-name`, `.b-lane[data-lane=${to}]`);
  await page.waitForSelector(`.b-lane[data-lane=${to}] .b-row[data-bgid="${moved}"]`);
  await page.click('.toast button');
  await page.waitForSelector(`.b-lane[data-lane=${from}] .b-row[data-bgid="${moved}"]`);
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'board-stacked.png') });
  await page.locator('.b-row .b-name').first().click();
  await page.waitForSelector('.b-detail');
  await page.click('.b-views [data-view=tabs]');
  await page.waitForTimeout(300);
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'board-stacked-card.png') });
  await page.keyboard.press('Escape');
  await page.click('[data-act=view][data-v=board]');
  await page.waitForSelector('.board.cols');
  assert.deepEqual(await pressed(), ['board']);
  await page.setViewportSize({ width: 1280, height: 940 });
  step('stacked layout: its own icon, stages one under another, drag between them, remembered');

  // Settings › Stages: load a preset, add a stage, save.
  await page.click('[data-act=view][data-v=board]');
  await page.click('#settingsBtn');
  await page.click('#setTab-board');
  await page.selectOption('#lnPreset', 'simple');
  await page.waitForFunction(() => document.querySelectorAll('.ln-item[data-i]').length === 2);
  await page.click('#lnAdd');
  await page.fill('#lnName', 'Ship it');
  assert.equal(await page.locator('#lnExit, #lnAuto').count(), 0, 'no “ready when” rule or auto move');
  assert.equal(await page.$$eval('.ln-pv-lane', n => n.length), 3);
  await page.evaluate(() => { document.querySelector('.settings-panels').scrollTop = 0; });
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'settings-stages.png') });
  await page.click('[data-m=ok]');
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('Settings saved'));
  await page.waitForFunction(() => document.querySelectorAll('.b-lane').length === 3);
  assert.deepEqual(await page.$$eval('.b-lane', ns => ns.map(n => n.dataset.lane)), ['doing', 'check', 'ship-it']);
  // Test is gone, so the task in it goes back to the first stage.
  assert.deepEqual((await page.$$eval('.b-lane[data-lane=doing] .b-row .nm', ns => ns.map(n => n.textContent))).sort(), ['Checkout redesign', 'Incident 4821']);
  await page.evaluate(() => chrome.storage.local.remove(['boardLanes', 'boardGroups', 'watchers']));
  await page.waitForSelector('.b-lane[data-lane=plan]');
  await page.click('.toast button').catch(() => {});
  step('Settings › Stages: a preset plus your own stage drives the board');

  // Cards: the previous dashboard, one card per open group plus the Inbox.
  await page.click('[data-act=view][data-v=grid]');
  await page.waitForFunction(() => document.querySelectorAll('.card[data-card]:not(.inbox)').length === 2);
  assert.deepEqual(await page.$$eval('.card:not(.inbox) .card-name', ns => ns.map(n => n.textContent)), ['Checkout redesign', 'Incident 4821']);
  assert.equal(await page.$$eval('.card:has-text("Checkout redesign") .card-tab', r => r.length), 3);
  assert.match(await page.textContent('.card:has-text("Checkout redesign") .card-meta'), /^3 tabs · 1 site/);
  assert.ok(await page.isVisible('.inbox-row'));
  assert.ok(await page.$$eval('.inbox-row .inbox-tab', r => r.length) >= 3);
  assert.match(await page.textContent('.dash-bar .dash-count'), /^2 groups · \d+ tabs/);
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'dashboard.png') });
  step('dashboard shows a card per group with its tabs, and the Inbox as a slim row');

  // Header tools: list view, search, Inbox row.
  await page.click('[data-act=view][data-v=list]');
  assert.equal(await page.$eval('.cards', n => getComputedStyle(n).gridTemplateColumns.split(' ').length), 1);
  await page.reload();
  await page.waitForSelector('.dash.is-list');
  await page.click('[data-act=view][data-v=grid]');
  await page.waitForSelector('.dash:not(.is-list)');
  await page.click('[data-act=search]');
  await page.waitForSelector('#pal:not([hidden])');
  await page.keyboard.press('Escape');
  await page.click('.inbox-open');
  await page.waitForFunction(() => document.querySelector('h1')?.textContent === 'Inbox');
  await page.click('[data-nav=dashboard]');
  await page.waitForSelector('.dash-bar');
  step('header switches grid/list (remembered) and opens search; the Inbox row opens the Inbox');

  await page.click('.card:has-text("Incident 4821") .card-tab-btn:has-text("/logs")');
  await page.waitForFunction(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.url.endsWith('/logs'));
  await page.bringToFront();
  step('click a tab on a card to switch to it');

  await page.click('.card:has-text("Incident 4821") [data-act=card-more]');
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'dashboard-menu.png') });
  await page.keyboard.press('Escape');
  await page.click('.card:has-text("Incident 4821") .card-name');
  await page.waitForSelector('.b-detail:has-text("Incident 4821")');
  assert.equal(await page.isVisible('.card[data-card]'), true, 'the cards stay beside it');
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'dashboard-card.png') });
  await page.keyboard.press('Alt+1');
  await page.waitForSelector('.b-detail:has-text("Checkout redesign")');
  await page.click('[data-nav=dashboard]');
  await page.waitForSelector('.b-detail', { state: 'detached' });
  step('a name in the cards view and Alt+1–9 open the same card; Dashboard closes it');

  // Expand a group in the sidebar to list its tabs, then switch to one.
  await page.click('[data-gid]:has-text("Checkout redesign") .chev');
  await page.waitForFunction(() => document.querySelectorAll('.nav-tabs .nav-tab').length === 3);
  assert.equal(await page.getAttribute('[data-gid]:has-text("Checkout redesign") .chev', 'aria-expanded'), 'true');
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'sidebar-expanded.png') });
  await page.click('.nav-tab:has-text("/pr/1284")');
  await page.waitForFunction(async () => (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.url.endsWith('/pr/1284'));
  await page.bringToFront();
  step('expand a group in the sidebar and switch to one of its tabs');

  // Drag a group to reorder it; the real tab strip follows.
  const sideOrder = () => page.$$eval('[data-nav=group] .name', ns => ns.map(n => n.textContent));
  const stripOrder = () => page.evaluate(async () => {
    const [tabs, groups] = await Promise.all([chrome.tabs.query({ currentWindow: true }), chrome.tabGroups.query({})]);
    const ids = [...new Set(tabs.sort((a, b) => a.index - b.index).map(t => t.groupId).filter(id => id !== -1))];
    return ids.map(id => groups.find(g => g.id === id).title);
  });
  const waitSide = names => page.waitForFunction(n => JSON.stringify([...document.querySelectorAll('[data-nav=group] .name')].map(x => x.textContent)) === n, JSON.stringify(names));
  assert.deepEqual(await stripOrder(), ['Checkout redesign', 'Incident 4821']);
  await page.locator('[data-gid]:has-text("Incident 4821") .nav-row').dragTo(page.locator('[data-gid]:has-text("Checkout redesign") .nav-row'), { targetPosition: { x: 40, y: 3 } });
  await waitSide(['Incident 4821', 'Checkout redesign']);
  assert.deepEqual(await stripOrder(), ['Incident 4821', 'Checkout redesign']);
  step('drag a group up in the sidebar moves it in the tab strip');

  await page.click('.toast button');
  await waitSide(['Checkout redesign', 'Incident 4821']);
  assert.deepEqual(await stripOrder(), ['Checkout redesign', 'Incident 4821']);
  step('undo the group move');

  // Drag down (past an expanded group) and back with the keyboard.
  await page.locator('[data-gid]:has-text("Checkout redesign") .nav-row').dragTo(page.locator('[data-gid]:has-text("Incident 4821") .nav-row'), { targetPosition: { x: 40, y: 26 } });
  await waitSide(['Incident 4821', 'Checkout redesign']);
  assert.deepEqual(await stripOrder(), ['Incident 4821', 'Checkout redesign']);
  await page.focus('[data-nav=group]:has-text("Checkout redesign")');
  await page.keyboard.press('Alt+ArrowUp');
  await waitSide(['Checkout redesign', 'Incident 4821']);
  assert.deepEqual(await stripOrder(), ['Checkout redesign', 'Incident 4821']);
  step('drag a group down, and Alt+Up moves it back');

  // Dashboard: drag tabs within a card, between cards and to and from the Inbox row; drag cards.
  await page.click('[data-nav=dashboard]');
  await page.waitForSelector('.card[data-card]');
  const groupPaths = title => page.evaluate(async t => {
    const g = (await chrome.tabGroups.query({ title: t }))[0];
    const tabs = await chrome.tabs.query({ groupId: g.id });
    return tabs.sort((a, b) => a.index - b.index).map(x => new URL(x.url).pathname);
  }, title);
  const waitPaths = async (title, paths) => {
    for (let k = 0; k < 40; k++) { if (JSON.stringify(await groupPaths(title)) === JSON.stringify(paths)) return; await page.waitForTimeout(50); }
    assert.deepEqual(await groupPaths(title), paths);
  };
  const cardTab = (group, path) => page.locator(`.card:has-text("${group}") .card-tab:has-text("Page ${path}")`);
  const edge = async (loc, place) => { const b = await loc.boundingBox(); return { x: 40, y: place === 'before' ? 2 : b.height - 2 }; };
  const undoToast = async () => { await page.click('.toast button'); await page.waitForSelector('.toast:has-text("Undone")'); };

  await cardTab('Checkout redesign', '/docs').dragTo(cardTab('Checkout redesign', '/checkout'), { targetPosition: await edge(cardTab('Checkout redesign', '/checkout'), 'before') });
  await waitPaths('Checkout redesign', ['/docs', '/checkout', '/pr/1284']);
  await page.waitForFunction(() => document.querySelector('.card .card-tab .t')?.textContent === 'Page /docs');
  step('drag a tab up inside a card reorders it in the tab strip');
  await undoToast();
  await waitPaths('Checkout redesign', ['/checkout', '/pr/1284', '/docs']);
  step('undo the tab reorder');

  await cardTab('Incident 4821', '/logs').dragTo(cardTab('Checkout redesign', '/pr/1284'), { targetPosition: await edge(cardTab('Checkout redesign', '/pr/1284'), 'after') });
  await waitPaths('Checkout redesign', ['/checkout', '/pr/1284', '/logs', '/docs']);
  await waitPaths('Incident 4821', ['/incident']);
  step('drag a tab into another card, between two of its tabs');
  await undoToast();
  await waitPaths('Incident 4821', ['/incident', '/logs']);
  await waitPaths('Checkout redesign', ['/checkout', '/pr/1284', '/docs']);

  await page.waitForFunction(() => document.querySelectorAll('.card:has(.card-name[title*="Incident"]) .card-tab').length === 2);
  await page.locator('.inbox-tab:has-text("Page /news/1")').dragTo(page.locator('.card:has-text("Incident 4821") .card-meta'));
  await waitPaths('Incident 4821', ['/incident', '/logs', '/news/1']);
  await page.waitForFunction(() => document.querySelectorAll('.card:has(.card-name[title*="Incident"]) .card-tab').length === 3);
  step('drag an Inbox tab onto a card adds it to that group');
  await cardTab('Incident 4821', '/news/1').dragTo(page.locator('.inbox-open'));
  await waitPaths('Incident 4821', ['/incident', '/logs']);
  await page.waitForSelector('.inbox-tab:has-text("Page /news/1")');
  step('drag a tab onto the Inbox row ungroups it');

  // Cards sit side by side: dropping on the left half of a card puts the group before it.
  await page.locator('.card:has-text("Incident 4821") .card-head').dragTo(page.locator('.card:has-text("Checkout redesign") .card-meta'), { targetPosition: { x: 4, y: 4 } });
  await waitSide(['Incident 4821', 'Checkout redesign']);
  assert.deepEqual(await stripOrder(), ['Incident 4821', 'Checkout redesign']);
  assert.deepEqual(await page.$$eval('.card .card-name', ns => ns.map(n => n.textContent)), ['Incident 4821', 'Checkout redesign']);
  assert.match(await page.textContent('[data-act=sort]'), /Tab strip order/);
  step('drag a card by its header reorders the group in the tab strip');
  await undoToast();
  await waitSide(['Checkout redesign', 'Incident 4821']);

  // On the card: drag tabs, and Alt+Up moves the focused one.
  await page.click('[data-nav=group]:has-text("Checkout redesign")');
  await page.click('.b-views [data-view=tabs]');
  const row = path => page.locator(`.b-detail .b-tabrow:has-text("Page ${path}")`);
  await row('/checkout').dragTo(row('/docs'), { targetPosition: await edge(row('/docs'), 'after') });
  await waitPaths('Checkout redesign', ['/pr/1284', '/docs', '/checkout']);
  await page.waitForFunction(() => document.querySelector('.b-detail .b-tabrow:last-child .t')?.textContent === 'Page /checkout');
  await page.focus('.b-detail .b-tabrow:has-text("Page /checkout") .b-tab');
  await page.keyboard.press('Alt+ArrowUp');
  await waitPaths('Checkout redesign', ['/pr/1284', '/checkout', '/docs']);
  await page.waitForFunction(() => document.activeElement?.closest('.b-tabrow')?.textContent.includes('Page /checkout'));
  await page.keyboard.press('Alt+ArrowUp');
  await waitPaths('Checkout redesign', ['/checkout', '/pr/1284', '/docs']);
  step('drag a tab on the card, and Alt+Up moves it back');

  // Rename in place (Esc and an empty name keep the old one), and the color from the menu.
  const nameNow = () => page.textContent('.b-detail .b-dhead .nm');
  await page.click('.b-detail [data-act=b-rename]');
  await page.fill('#bName', 'Nope');
  await page.keyboard.press('Escape');
  assert.equal(await nameNow(), 'Checkout redesign');
  await page.click('.b-detail [data-act=b-rename]');
  await page.fill('#bName', 'Checkout v3');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('.b-detail .b-dhead .nm')?.textContent === 'Checkout v3');
  await page.click('.b-detail [data-act=b-menu]');
  await page.click('.menu .swatches [aria-label=Purple]');
  await page.waitForFunction(async () => (await chrome.tabGroups.query({ title: 'Checkout v3' }))[0]?.color === 'purple');
  step('rename a task on its card, and pick its color');

  // Palette: find a news tab and move it into a new group.
  await page.keyboard.press('Control+k');
  await page.fill('#palInput', 'news/2');
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'palette.png') });
  await page.keyboard.press('Control+m');
  await page.fill('#palInput', 'Reading');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => [...document.querySelectorAll('[data-nav=group] .name')].some(n => n.textContent === 'Reading'));
  step('palette moves a tab into a new group');

  // Duplicates.
  await page.click('#dupBtn');
  await page.click('[data-m=ok]');
  await page.waitForFunction(() => /No duplicate/.test(document.querySelector('#dupBtn').textContent));
  step('close duplicates');

  // Save & close, then restore.
  await page.click('[data-nav=group]:has-text("Incident 4821")');
  await page.click('.b-detail [data-act=b-menu]');
  await page.click('.menu button:has-text("Save and close")');
  await page.waitForFunction(() => [...document.querySelectorAll('[data-nav=ws] .name')].some(n => n.textContent === 'Incident 4821'));
  const saved = await page.evaluate(() => chrome.storage.local.get('workspaces'));
  assert.equal(saved.workspaces[0].tabs.length, 2);
  step('save & close stores the workspace and closes its tabs');

  await page.click('[data-nav=workspaces]:visible');
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'workspaces.png') });
  await page.click('[data-act=restore]');
  await page.waitForFunction(() => [...document.querySelectorAll('[data-nav=group] .name')].some(n => n.textContent === 'Incident 4821'));
  await page.waitForSelector('.b-detail:has-text("Incident 4821")');
  const left = await page.evaluate(() => chrome.storage.local.get('workspaces'));
  assert.equal(left.workspaces.length, 0);
  step('restore reopens the group, on its card');

  // Undo from the toast (restore → back to saved).
  await page.click('.toast button');
  await page.waitForFunction(() => [...document.querySelectorAll('[data-nav=ws] .name')].some(n => n.textContent === 'Incident 4821'));
  step('undo');

  // Inbox: group by site.
  await page.click('[data-nav=inbox]');
  const inboxCount = await page.$$eval('.tab', r => r.length);
  assert.ok(inboxCount >= 1);
  step(`inbox shows ${inboxCount} ungrouped tab(s)`);

  // Move a grouped tab via the row menu to the Inbox.
  await page.click('[data-nav=group]:has-text("Checkout v3")');
  await page.click('.b-views [data-view=tabs]');
  const rows = await page.$$eval('.b-detail .b-tabrow', r => r.length);
  await page.hover('.b-detail .b-tabrow >> nth=0');
  await page.click('.b-detail .b-tabrow >> nth=0 >> [data-act=b-tabmove]');
  await page.click('.menu button:has-text("Inbox")');
  await page.waitForFunction(n => document.querySelectorAll('.b-detail .b-tabrow').length === n - 1, rows);
  await page.click('.b-detail .b-tabrow >> nth=0 >> [data-act=b-tabclose]');
  await page.waitForFunction(n => document.querySelectorAll('.b-detail .b-tabrow').length === n - 2, rows);
  await page.click('.toast:has-text("Closed") button:has-text("Undo")');
  await page.waitForFunction(n => document.querySelectorAll('.b-detail .b-tabrow').length === n - 1, rows);
  step('move a tab to the Inbox and close one from the card, with Undo');

  await page.click('[data-nav=inbox]');
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'inbox.png') });
  if (await page.isEnabled('[data-act=by-domain]')) {
    await page.click('[data-act=by-domain]');
    await page.click('[data-m=ok]');
    await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('Created'));
    step('group Inbox by site');
  }

  // Resize the sidebar by dragging its edge; the width is remembered.
  const sideW = () => page.$eval('.side', n => Math.round(n.getBoundingClientRect().width));
  assert.equal(await sideW(), 272);
  const h = await page.locator('#sideResizer').boundingBox();
  await page.mouse.move(h.x + h.width / 2, h.y + 200);
  await page.mouse.down();
  await page.mouse.move(h.x + h.width / 2 + 100, h.y + 200, { steps: 5 });
  await page.mouse.up();
  assert.ok(Math.abs(await sideW() - 372) <= 2, `sidebar is ${await sideW()}px`);
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'sidebar-wide.png') });
  await page.reload();
  await page.waitForSelector('[data-nav=group]');
  assert.ok(Math.abs(await sideW() - 372) <= 2);
  await page.focus('#sideResizer');
  await page.keyboard.press('Home');
  assert.equal(await sideW(), 200);
  await page.dblclick('#sideResizer');
  assert.equal(await sideW(), 272);
  step('resize the sidebar by dragging, keyboard and double-click reset');

  // Tab Desk always opens on the dashboard, even if you left it on a group.
  await page.click('[data-nav=group] >> nth=0');
  await page.reload();
  await page.waitForSelector('.card[data-card]');
  assert.equal(await page.getAttribute('[data-nav=dashboard]', 'aria-current'), 'true');
  step('always opens on the dashboard');

  // Dashboard columns: 3 on a large main area, 2 on medium, 1 on small.
  const cols = () => page.evaluate(() => getComputedStyle(document.querySelector('.cards')).gridTemplateColumns.split(' ').length);
  for (const [w, n] of [[1600, 3], [1100, 2], [600, 1]]) {
    await page.setViewportSize({ width: w, height: 940 });
    let got = 0;
    for (let k = 0; k < 30 && got !== n; k++) { got = await cols(); if (got !== n) await page.waitForTimeout(100); }
    assert.equal(got, n, `${w}px wide should show ${n} columns`);
    await page.waitForTimeout(100);
    // Masonry: each card sits one gap under the card above it in its column (no hole, no overlap).
    const holes = await page.$$eval('.card[data-card]', cs => {
      const gap = parseFloat(getComputedStyle(cs[0].parentElement).getPropertyValue('--card-gap'));
      const boxes = cs.map(c => c.getBoundingClientRect());
      return boxes.flatMap((b, i) => {
        const above = boxes.filter(o => Math.abs(o.left - b.left) < 2 && o.bottom <= b.top + 1).sort((p, q) => q.bottom - p.bottom)[0];
        const d = above ? b.top - above.bottom : 0;
        return above && (d < gap - 1 || d > gap + 3) ? [`card ${i}: ${Math.round(d)}px`] : [];
      });
    });
    assert.deepEqual(holes, [], `${w}px: cards pack under the card above`);
  }
  await page.setViewportSize({ width: 1280, height: 940 });
  step('dashboard shows 3, 2 or 1 columns depending on width');

  // Side panel: the toolbar icon opens it; it shows the dashboard alone and opens the full page.
  assert.deepEqual(await sw.evaluate(() => chrome.sidePanel.getPanelBehavior()), { openPanelOnActionClick: true });
  assert.equal((await sw.evaluate(() => chrome.runtime.getManifest())).side_panel.default_path, 'panel.html');
  const panel = await ctx.newPage();
  panel.on('pageerror', e => errors.push(`panel: ${e.message}`));
  panel.on('console', m => { if (m.type() === 'error') errors.push(`panel: ${m.text()}`); });
  await panel.setViewportSize({ width: 380, height: 760 });
  await panel.goto(`chrome-extension://${extId}/panel.html`);
  await panel.waitForSelector('.card[data-card]');
  assert.equal(await panel.isVisible('.side'), false, 'the panel has no group sidebar');
  assert.equal(await panel.locator('.dash-tools [data-act=view]').count(), 2, 'only board and cards: no switch between columns and stacked');
  assert.equal(await panel.isVisible('[data-act=view][data-v=list]'), false, 'no grid/list toggle in the panel');
  assert.equal(await panel.evaluate(() => getComputedStyle(document.querySelector('.cards')).gridTemplateColumns.split(' ').length), 1);
  assert.equal(await panel.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'no sideways scroll');
  assert.equal(await panel.$$eval('.card', c => c.length), await page.$$eval('.card', c => c.length));
  if (SHOTS) await panel.screenshot({ path: join(SHOTS, 'side-panel.png') });
  step('side panel shows the groups as one column of cards');
  await panel.click('[data-act=view][data-v=board]');
  await panel.waitForSelector('.b-row');
  assert.equal(await panel.$$eval('.b-row', r => r.length), await page.$$eval('.card[data-card]:not(.inbox)', c => c.length));
  assert.equal(await panel.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'no sideways scroll on the board');
  if (SHOTS) await panel.screenshot({ path: join(SHOTS, 'side-panel-board.png') });
  await panel.locator('.b-row .b-name').first().click();
  await panel.waitForSelector('.b-detail');
  await panel.click('.b-views [data-view=tabs]');
  await panel.waitForTimeout(300);
  assert.deepEqual(await panel.$eval('.b-detail', n => [Math.round(n.getBoundingClientRect().left), n.scrollWidth <= n.clientWidth]), [0, true], 'an open card fills the side panel');
  if (SHOTS) await panel.screenshot({ path: join(SHOTS, 'side-panel-card.png') });
  await panel.click('.b-detail [data-act=b-close]');
  await panel.waitForSelector('.b-detail', { state: 'detached' });
  // The full page's stacked layout, chosen while the panel is open, survives a save from the panel.
  const stackSaved = () => panel.evaluate(() => JSON.parse(localStorage.getItem('tabdesk.dashboard')).stack);
  await panel.evaluate(() => { const k = 'tabdesk.dashboard'; localStorage.setItem(k, JSON.stringify({ ...JSON.parse(localStorage.getItem(k)), stack: true })); });
  await panel.click('[data-act=view][data-v=grid]');
  await panel.waitForSelector('.card[data-card]');
  assert.equal(await stackSaved(), true);
  step('side panel switches between the board and cards');

  // Drag a tab in the panel: the full page follows from Chrome's tab events.
  await page.click('[data-nav=dashboard]');
  const cid = await panel.$$eval('.card[data-card]', cs => cs.find(c => c.querySelectorAll('.card-tab').length >= 2).dataset.card);
  const pTabs = panel.locator(`.card[data-card="${cid}"] .card-tab`);
  const second = await pTabs.nth(1).locator('.t').textContent();
  await pTabs.nth(1).dragTo(pTabs.nth(0), { targetPosition: { x: 40, y: 2 } });
  await panel.waitForFunction(([c, t]) => document.querySelector(`.card[data-card="${c}"] .card-tab .t`)?.textContent === t, [cid, second]);
  await page.waitForFunction(([c, t]) => document.querySelector(`.card[data-card="${c}"] .card-tab .t`)?.textContent === t, [cid, second]);
  step('drag a tab in the side panel; the full page shows the new order');

  // "Full dashboard" focuses the existing Tab Desk tab; a group name opens its card in the panel.
  const dashTabs = () => sw.evaluate(async url => (await chrome.tabs.query({})).filter(t => t.url.startsWith(url)).length, `chrome-extension://${extId}/dashboard.html`);
  await panel.click('[data-act=open-full]');
  assert.equal(await dashTabs(), 1, 'reuses the open Tab Desk tab');
  const gName = await panel.textContent('.card-name >> nth=0');
  await panel.click('.card-name >> nth=0');
  await panel.waitForSelector(`.b-detail:has-text("${gName}")`);
  await panel.click('.b-detail [data-act=b-close]');
  await panel.waitForSelector('.b-detail', { state: 'detached' });
  step('side panel opens the full dashboard; a name opens its card in the panel');

  // Settings → Tab strip: collapse the other groups when you switch to a grouped tab.
  const stripState = () => sw.evaluate(async () => (await chrome.tabGroups.query({})).map(g => ({ id: g.id, collapsed: g.collapsed })));
  const expandAll = () => sw.evaluate(async () => { for (const g of await chrome.tabGroups.query({})) await chrome.tabGroups.update(g.id, { collapsed: false }); });
  const activateIn = gi => sw.evaluate(async i => {
    const gs = (await chrome.tabGroups.query({})).sort((a, b) => a.id - b.id);
    const t = (await chrome.tabs.query({ groupId: gs[i].id }))[0];
    await chrome.tabs.update(t.id, { active: true });
    return gs[i].id;
  }, gi);
  await expandAll();
  await activateIn(1);
  await page.waitForTimeout(300);
  assert.ok((await stripState()).every(g => !g.collapsed), 'off by default: switching leaves groups open');
  await page.bringToFront();
  await page.click('#settingsBtn');
  await page.click('#setTab-general');
  assert.equal(await page.isChecked('#stripCollapseOthers'), false);
  await page.check('#stripCollapseOthers');
  await page.click('[data-m=ok]');
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('Settings saved'));
  await expandAll();
  const activeG = await activateIn(0);
  let st = [];
  // Each group collapses with its own call: wait until every other group has.
  for (let k = 0; k < 30; k++) { st = await stripState(); if (st.every(g => g.collapsed === (g.id !== activeG))) break; await page.waitForTimeout(100); }
  for (const g of st) assert.equal(g.collapsed, g.id !== activeG, `group ${g.id} collapsed only if it isn't the active tab's group`);
  await sw.evaluate(() => chrome.storage.local.set({ tabStripSettings: { collapseOthers: false } }));
  await expandAll();
  step('tab strip setting collapses the other groups when switching to a grouped tab');

  // With no Tab Desk tab open, the button opens one.
  await page.close();
  await panel.click('[data-act=open-full]');
  let opened = 0;
  for (let k = 0; k < 30 && !opened; k++) { opened = await dashTabs(); if (!opened) await panel.waitForTimeout(100); }
  assert.equal(opened, 1, 'opens a new Tab Desk tab');
  step('side panel opens a new full dashboard tab when none is open');

  // With no task yet, the panel offers to make them from the open tabs, by site.
  await sw.evaluate(async () => { const ts = (await chrome.tabs.query({})).filter(t => t.groupId !== -1); await chrome.tabs.ungroup(ts.map(t => t.id)); });
  await panel.waitForSelector('.start [data-act=group-sites]');
  assert.match(await panel.textContent('.start h2'), /^Turn your \d+ open tabs into tasks$/);
  if (SHOTS) await panel.screenshot({ path: join(SHOTS, 'side-panel-start.png') });
  const siteCount = await panel.locator('.start li').count();
  await panel.click('[data-act=group-sites]');
  await panel.waitForFunction(n => document.querySelectorAll('.card[data-card]:not(.inbox)').length === n, siteCount);
  step('an empty side panel groups the open tabs by site in one click');

  assert.deepEqual(errors, []);
  step('no page errors');
  console.log('\nSmoke test passed.');
} catch (e) {
  if (SHOTS) await Promise.all(ctx.pages().filter(p => p.url().includes('dashboard.html')).map((p, i) => p.screenshot({ path: join(SHOTS, `failed${i || ''}.png`) }).catch(() => {})));
  throw e;
} finally {
  await ctx.close();
  server.close();
}
