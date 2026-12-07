// End-to-end smoke test: loads the unpacked extension into Chromium with
// Playwright, opens real tabs and groups, and drives the Tab Desk page.
// Run with: npm run smoke   (needs the `playwright` package and a Chromium build)

import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const EXT = join(dirname(fileURLToPath(import.meta.url)), '..', 'src');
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
  viewport: { width: 1280, height: 820 },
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

  // The card: no note field and no stage rule; a new task can be placed in any stage once.
  const brow = n => `.b-row:has-text("${n}")`;
  await page.click(`${brow('Incident 4821')} .b-main`);
  await page.waitForSelector('.b-detail .b-now');
  assert.equal(await page.locator('.b-detail textarea').count(), 0, 'no note field');
  assert.doesNotMatch(await page.textContent('.b-detail'), /Your note|Next when/i);
  assert.match(await page.textContent('.b-detail .b-now-stage'), /^In Plan for .+\.$/);
  await page.selectOption('.b-detail [data-bplace]', 'review');
  await page.waitForSelector(`.b-lane[data-lane=review] ${brow('Incident 4821')}`);
  await page.waitForTimeout(700);
  await page.reload();
  await page.waitForSelector(`.b-lane[data-lane=review] ${brow('Incident 4821')}`);
  step('a row opens its card, with no note field or stage rule; a new task is placed in a stage');

  // One stage at a time: a drag moves to the next stage, can't skip ahead, and can go back.
  // Right after the reload the board may still redraw once; drag again if the first drop landed on the old row.
  await page.waitForTimeout(400);
  await page.dragAndDrop(brow('Incident 4821'), '.b-lane[data-lane=test]');
  if (!(await page.waitForSelector(`.b-lane[data-lane=test] ${brow('Incident 4821')}`, { timeout: 3000 }).catch(() => null))) await page.dragAndDrop(brow('Incident 4821'), '.b-lane[data-lane=test]');
  await page.waitForSelector(`.b-lane[data-lane=test] ${brow('Incident 4821')}`);
  await page.dragAndDrop(brow('Incident 4821'), '.b-done');
  await page.waitForTimeout(300);
  assert.ok(await page.isVisible(`.b-lane[data-lane=test] ${brow('Incident 4821')}`), 'Test can’t jump to Done');
  await page.dragAndDrop(brow('Incident 4821'), '.b-lane[data-lane=build]');
  await page.waitForSelector(`.b-lane[data-lane=build] ${brow('Incident 4821')}`);
  await page.click('.toast button');
  await page.waitForSelector(`.b-lane[data-lane=test] ${brow('Incident 4821')}`);
  assert.equal((await page.evaluate(async () => (await chrome.storage.local.get('watchers')).watchers || [])).length, 0, 'moving a task to a stage starts no watcher');
  step('drag one stage forward; a drag can’t skip ahead, sends back, and undoes; no watcher starts by itself');

  // The AI's answer shows on the row: Ready lights the move button, Needs you flags it until acknowledged.
  const verdict = v => page.evaluate(v => chrome.storage.local.set({ stageVerdicts: { 'Incident 4821': v } }), v);
  await verdict({ stage: 'test', verdict: 'ready', reason: 'The preview is live and works.', at: Date.now(), by: 'ai' });
  await page.waitForSelector(`${brow('Incident 4821')}.ready`);
  assert.match(await page.textContent(`${brow('Incident 4821')} .b-v.ready`), /Ready for Ship/);
  assert.match(await page.textContent('.dash-count'), /1 ready to move on/);
  await verdict({ stage: 'test', verdict: 'needs_you', reason: 'Vercel asks you to approve the deploy?', at: Date.now(), by: 'ai' });
  await page.waitForSelector(`${brow('Incident 4821')}.needs`);
  assert.equal(await page.textContent(`${brow('Incident 4821')} .b-act2`), 'Answer');
  assert.match(await page.textContent('.dash-count'), /1 needs you/);
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'board-verdicts.png') });
  await page.click(`${brow('Incident 4821')} .b-ack`);
  await page.waitForSelector(`${brow('Incident 4821')}:not(.needs)`);
  assert.equal(await page.$$eval(`${brow('Incident 4821')} .b-act:not(.ag-deleg)`, bs => bs.map(b => b.textContent.trim())).then(x => x.join()), 'Watch');
  step('verdicts: Ready marks the row, Needs you flags it until acknowledged');

  // The opened card: what's going on, the tabs to jump to, no history or move buttons.
  await page.click(`${brow('Incident 4821')} .b-main`);
  await page.waitForSelector('.b-detail .b-now');
  assert.equal(await page.isVisible(`${brow('Incident 4821')} .b-desc`), false, 'the open card says it; the row doesn’t repeat it');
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
  step('the opened card says what’s going on and lists its tabs in tab strip order; a tab click switches to it and highlights it, without moving it');

  // Watch a task: the sheet, then a running watcher on the row with its alarm.
  if (!(await page.isVisible('.b-detail'))) await page.click(`${brow('Incident 4821')} .b-main`);
  assert.equal(await page.locator('.b-detail .b-label:text-is("Watching")').count(), 0, 'no separate Watching section');
  const firstTid = +(await page.getAttribute('.b-detail .b-tabrow:first-child', 'data-tid'));
  const firstTitle = (await page.textContent('.b-detail .b-tabrow:first-child .b-tab-line .t')).trim();
  await page.hover('.b-detail .b-tabrow:first-child');
  await page.click('.b-detail .b-tabrow:first-child [data-act=b-watch]');
  await page.waitForSelector('.w-sheet');
  assert.ok((await page.textContent('.dialog-head h2')).includes(firstTitle), 'the sheet is for that one tab');
  assert.deepEqual(await page.$$eval('.w-tabs [data-tid]:checked', ns => ns.map(n => +n.dataset.tid)), [firstTid]);
  assert.equal(await page.$$eval('.w-tabs input', ns => ns.every(n => n.type === 'radio')), true, 'one tab per watcher');
  // A new watcher compares the text (no AI) until you pick the AI once.
  assert.equal(await page.getAttribute('#wMode [data-v=change]', 'aria-pressed'), 'true', 'text changes (no AI) first');
  assert.equal(await page.isVisible('#wMatch'), true);
  assert.equal(await page.isVisible('#wGuide'), false, 'no AI words in the text compare');
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'watch-sheet-change.png') });
  await page.click('#wMode [data-v=ai]');
  assert.equal(await page.isVisible('#wMatch'), false);
  await page.click('.w-chip:has-text("CI passes or fails")');
  assert.match(await page.inputValue('#wGuide'), /Every check or pipeline run has finished/);
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'watch-sheet.png') });
  await page.click('[data-m=cancel]');
  const wTab = await page.evaluate(async () => {
    const W = await import('./lib/watch.js');
    const [t] = await chrome.tabs.query({ url: '*://127.0.0.1/*' });
    await W.startWatcher({ group: 'Incident 4821', tabId: t.id, url: t.url, guide: 'CI is green', stage: 'test', every: 60, giveUp: 3600 });
    await W.startWatcher({ group: 'Incident 4821', tabId: t.id, url: t.url, guide: W.DEFAULT_PRESETS[2].guide, stage: 'test', every: 300, giveUp: 3600 });
    return t.id;
  });
  await page.waitForFunction(() => document.querySelectorAll('.b-row .b-watch').length === 2);
  assert.match(await page.textContent(`${brow('Incident 4821')} .b-act.watch`), /Watch\s*2/);
  if (!(await page.isVisible('.b-detail'))) await page.click(`${brow('Incident 4821')} .b-main`);
  await page.waitForFunction(id => document.querySelectorAll(`.b-detail .b-tabrow[data-tid="${id}"] .b-wlist li`).length === 2, wTab);
  assert.equal(await page.locator('.b-detail .b-wlist li').count(), 2, 'watchers show only on the tab they watch');
  assert.deepEqual(await page.$$eval('.b-detail .b-wlist li .b-dim', ns => ns.map(n => n.title === n.textContent && n.title.length > 0)), [true, true], 'hover shows a watcher’s whole line');
  assert.equal(await page.$$eval('.b-detail .b-wlist li', ns => ns.every(n => getComputedStyle(n.querySelector('.b-dim')).whiteSpace === 'nowrap')), true, 'the line stays one line');
  assert.match(await page.getAttribute(`.b-detail .b-tabrow[data-tid="${wTab}"] .b-tabwatch`, 'title'), /2 running/);
  if (SHOTS) { if (!(await page.isVisible('.b-detail'))) await page.click(`${brow('Incident 4821')} .b-main`); await page.waitForSelector('.b-wlist li'); await page.screenshot({ path: join(SHOTS, 'board-watchers.png') }); }
  assert.ok((await sw.evaluate(async () => (await chrome.alarms.getAll()).map(a => a.name))).some(n => n.startsWith('watch:')));
  for (let k = 0; k < 2; k++) {
    await page.click(`${brow('Incident 4821')} .b-watch`);
    await page.click('[data-m=wstop]');
    await page.waitForFunction(n => document.querySelectorAll('.b-row .b-watch').length === n, 1 - k);
  }
  assert.equal((await sw.evaluate(async () => (await chrome.alarms.getAll()).filter(a => a.name.startsWith('watch:')).length)), 0);
  step('watch a tab from its row in the card: the sheet for that tab, two watchers shown on that tab’s row with their alarms, and Stop');

  // The Watch sheet remembers the "Check every" you last picked (1 minute until you pick one).
  const everyPressed = () => page.textContent('#wEvery [aria-pressed=true]').then(t => t.trim());
  await page.hover('.b-detail .b-tabrow:first-child');
  await page.click('.b-detail .b-tabrow:first-child [data-act=b-watch]');
  await page.waitForSelector('.w-sheet');
  assert.equal(await everyPressed(), '1 min', 'nothing picked yet: 1 minute');
  await page.click('#wEvery button:has-text("5 min")');
  // Headless Chromium can't answer the page access prompt: say yes for it.
  const realRequest = await page.evaluateHandle(() => { const r = chrome.permissions.request; chrome.permissions.request = async () => true; return r; });
  await page.click('[data-m=ok]');
  await page.waitForFunction(() => document.querySelectorAll('.b-row .b-watch').length === 1);
  assert.equal(await page.evaluate(async () => (await chrome.storage.local.get('watchEvery')).watchEvery), 300);
  assert.equal(await page.evaluate(async () => (await chrome.storage.local.get('watchers')).watchers.at(-1).every), 300);
  await page.hover('.b-detail .b-tabrow:nth-child(2)');
  await page.click('.b-detail .b-tabrow:nth-child(2) [data-act=b-watch]');
  await page.waitForSelector('.w-sheet');
  assert.equal(await everyPressed(), '5 min', 'a new watcher starts from the 5 minutes you picked last');
  await page.click('[data-m=cancel]');
  await page.evaluate(r => { chrome.permissions.request = r; }, realRequest);
  await page.click(`${brow('Incident 4821')} .b-watch`);
  await page.click('[data-m=wstop]');
  await page.waitForFunction(() => document.querySelectorAll('.b-row .b-watch').length === 0);
  step('the Watch sheet remembers the check interval you picked last');

  // A change watcher (no AI): compares the text of the tab at each check, and notifies when it changes.
  await page.evaluate(() => { window.__realReq = chrome.permissions.request; chrome.permissions.request = async () => true; });
  const logsTid = await page.evaluate(async () => (await chrome.tabs.query({ url: '*://127.0.0.1/logs' }))[0].id);
  await page.hover(`.b-detail .b-tabrow[data-tid="${logsTid}"]`);
  await page.click(`.b-detail .b-tabrow[data-tid="${logsTid}"] [data-act=b-watch]`);
  await page.waitForSelector('.w-sheet');
  assert.equal(await page.getAttribute('#wMode [data-v=change]', 'aria-pressed'), 'true');
  await page.fill('#wMatch', 'ready');
  await page.check('#wIgnoreNum');
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'watch-sheet-change-words.png') });
  await page.click('[data-m=ok]');
  await page.waitForFunction(() => [...document.querySelectorAll('.b-row .b-watch')].some(n => n.textContent.includes('It says “ready”')));
  const chW = await page.evaluate(async () => (await chrome.storage.local.get('watchers')).watchers.at(-1));
  assert.deepEqual([chW.mode, chW.match, chW.ignoreNumbers, chW.repeat, chW.guide], ['change', 'ready', true, false, 'It says “ready”']);
  const chId = chW.id;
  if (SHOTS) { if (!(await page.isVisible('.b-detail'))) await page.click(`${brow('Incident 4821')} .b-main`); await page.waitForSelector('.b-wlist li'); await page.screenshot({ path: join(SHOTS, 'board-change-watcher.png') }); }
  await page.evaluate(async id => { const W = await import('./lib/watch.js'); await W.removeWatcher(id); chrome.permissions.request = window.__realReq; }, chId);
  await page.waitForFunction(() => document.querySelectorAll('.b-row .b-watch').length === 0);
  step('the Watch sheet starts a change watcher (no AI) with words to wait for; it shows on the row');

  // A watcher whose goal settles stops checking and shows its color; Watch again starts it again.
  await page.evaluate(async () => {
    const W = await import('./lib/watch.js');
    const [t] = await chrome.tabs.query({ url: '*://127.0.0.1/*' });
    const quiet = { notifyFn: async () => {} };
    const a = await W.startWatcher({ group: 'Incident 4821', tabId: t.id, url: t.url, guide: W.DEFAULT_PRESETS[0].guide, every: 60, giveUp: 3600 });
    const b = await W.startWatcher({ group: 'Incident 4821', tabId: t.id, url: t.url, guide: W.DEFAULT_PRESETS[1].guide, every: 60, giveUp: 3600 });
    await W.startWatcher({ group: 'Incident 4821', tabId: t.id, url: t.url, guide: 'The rollback finished.', every: 60, giveUp: 3600 });
    await W.runCheck(a.id, { ...quiet, check: async () => ({ state: 'needs_you', reason: 'Claude asks whether to run the migration.', sig: 'n' }) });
    await W.runCheck(b.id, { ...quiet, check: async () => ({ state: 'met', reason: 'All 14 checks passed.', sig: 'm' }) });
  });
  await page.waitForSelector(`${brow('Incident 4821')} .b-watch.st-needs_you`);
  await page.waitForSelector(`${brow('Incident 4821')} .b-watch.st-met`);
  assert.match(await page.textContent(`${brow('Incident 4821')} .b-act.watch`), /Watch\s*1/, 'only the running one counts');
  assert.equal((await sw.evaluate(async () => (await chrome.alarms.getAll()).filter(a => a.name.startsWith('watch:')).length)), 1, 'settled watchers have no alarm');
  if (SHOTS) { if (!(await page.isVisible('.b-detail'))) await page.click(`${brow('Incident 4821')} .b-main`); await page.waitForSelector('.b-wlist li.st-met'); await page.screenshot({ path: join(SHOTS, 'board-settled.png') }); }
  await page.click(`${brow('Incident 4821')} .b-watch.st-needs_you`);
  await page.waitForSelector('.w-result.st-needs_you');
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'watch-again-sheet.png') });
  await page.click('[data-m=cancel]');
  await page.click('.b-wlist li.st-needs_you [data-act=b-wresume]');
  await page.waitForFunction(() => !document.querySelector('.b-watch.st-needs_you') && document.querySelectorAll('.b-wlist li.st-on').length === 2);
  await page.click('.b-wlist li.st-met [data-act=b-wseen]');
  await page.waitForFunction(() => !document.querySelector('.b-watch.st-met'));
  await page.evaluate(async () => { const W = await import('./lib/watch.js'); for (const w of await W.listWatchers()) await W.removeWatcher(w.id); });
  step('settled watchers stop and show green/orange; Watch again resumes, Dismiss hides');

  // Your own quick prompts (Settings › Stages) become the Watch sheet's Start from buttons.
  await page.click('#settingsBtn');
  await page.click('#setTab-board');
  await page.click('#wpAdd');
  await page.fill('.wp-row:last-child input', 'PR approved');
  await page.fill('.wp-row:last-child textarea', 'The pull request is approved, or a reviewer asks for changes.');
  await page.click('.wp-row:first-child [data-del]');
  if (SHOTS) { await page.locator('#wpList').scrollIntoViewIfNeeded(); await page.screenshot({ path: join(SHOTS, 'settings-quick-prompts.png') }); }
  await page.click('[data-m=ok]');
  await page.waitForSelector('#modal', { state: 'hidden' });
  if (!(await page.isVisible('.b-detail'))) await page.click(`${brow('Incident 4821')} .b-main`);
  await page.click(`${brow('Incident 4821')} .b-act.watch`);
  await page.waitForSelector('.w-sheet');
  await page.click('#wMode [data-v=ai]');
  const chipNames = await page.$$eval('#wPresets .w-chip', ns => ns.map(n => n.textContent));
  assert.ok(chipNames.includes('PR approved') && !chipNames.includes('Agent finishes'), chipNames.join(', '));
  await page.click('.w-chip:has-text("PR approved")');
  assert.match(await page.inputValue('#wGuide'), /reviewer asks for changes/);
  await page.click('.w-chip[data-p=custom]');
  await page.fill('#wGuide', 'The staging smoke tests pass. Stop if they fail.');
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'watch-sheet-custom.png') });
  await page.click('#wSavePreset');
  await page.waitForFunction(async () => (await chrome.storage.local.get('watchPresets')).watchPresets.some(p => p.label === 'The staging smoke tests'));
  await page.click('[data-m=cancel]');
  await page.evaluate(() => chrome.storage.local.remove('watchPresets'));
  step('quick prompts: edit them in Settings, use them in the Watch sheet, save your own words as one');

  // Right-click › Watch this tab › More options… opens Tab Desk on #watch=<tab id>: the sheet for that tab.
  const logsId = await page.evaluate(async () => (await chrome.tabs.query({ url: '*://127.0.0.1/logs' }))[0].id);
  const wp = await ctx.newPage(); // a new Tab Desk tab opens on this address
  await wp.goto(`chrome-extension://${extId}/dashboard.html#watch=${logsId}`);
  await wp.waitForSelector('.w-sheet');
  assert.match(await wp.textContent('.dialog-head h2'), /Page \/logs/);
  assert.match(await wp.textContent('.dialog-head p'), /A tab in Incident 4821/);
  assert.deepEqual(await wp.$$eval('.w-tabs [data-tid]:checked', ns => ns.map(n => +n.dataset.tid)), [logsId], 'only the right-clicked tab is picked');
  await wp.close();
  await page.bringToFront();
  step('right-click › More options… opens the Watch sheet for that tab');

  // Closing a watched tab stops its watcher at once.
  const gone = await ctx.newPage();
  await gone.goto(`http://127.0.0.1:${port}/news/9`);
  const goneW = await page.evaluate(async () => {
    const W = await import('./lib/watch.js');
    const [t] = await chrome.tabs.query({ url: '*://127.0.0.1/news/9' });
    return (await W.startWatcher({ group: 'Incident 4821', tabId: t.id, url: t.url, guide: 'Something happens', every: 300, giveUp: 3600 })).id;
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
  await page.click('[data-act=view][data-v=columns]');
  await page.waitForFunction(() => { const n = document.querySelector('.board.cols'); return n && getComputedStyle(n).gridTemplateColumns.split(' ').length === 5; });
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'board-columns.png') });
  // Keyboard: J selects the first row, Space opens it.
  await page.click('.dash-count');
  if (await page.isVisible('.b-detail')) await page.keyboard.press('Escape');
  await page.keyboard.press('j');
  await page.keyboard.press(' ');
  await page.waitForSelector('.b-detail');
  await page.keyboard.press('Escape');
  step('columns layout and keyboard (J, Space, Esc)');

  // Settings › Stages: load a preset, add a stage, save.
  await page.click('[data-act=view][data-v=board]');
  await page.click('#settingsBtn');
  await page.click('#setTab-board');
  await page.selectOption('#lnPreset', 'simple');
  await page.waitForFunction(() => document.querySelectorAll('.ln-item[data-i]').length === 2);
  await page.click('#lnAdd');
  await page.fill('#lnName', 'Ship it');
  await page.fill('#lnExit', 'It is deployed to production.');
  await page.check('#lnAuto');
  assert.equal(await page.$$eval('.ln-pv-lane', n => n.length), 3);
  await page.evaluate(() => { document.querySelector('.settings-panels').scrollTop = 0; });
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'settings-stages.png') });
  await page.click('[data-m=ok]');
  await page.waitForFunction(() => document.querySelector('.toast')?.textContent.includes('new stages'));
  await page.waitForFunction(() => document.querySelectorAll('.b-lane').length === 3);
  assert.deepEqual(await page.$$eval('.b-lane', ns => ns.map(n => n.dataset.lane)), ['doing', 'check', 'ship-it']);
  // Test is gone, so the task in it goes back to the first stage.
  assert.deepEqual((await page.$$eval('.b-lane[data-lane=doing] .b-row .nm', ns => ns.map(n => n.textContent))).sort(), ['Checkout redesign', 'Incident 4821']);
  await page.evaluate(() => chrome.storage.local.remove(['boardLanes', 'boardGroups', 'stageVerdicts', 'watchers']));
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
  await page.click('.menu button:has-text("Open details")');
  await page.waitForFunction(() => document.querySelector('h1')?.textContent === 'Incident 4821');
  await page.click('[data-nav=dashboard]');
  await page.waitForSelector('.card');
  step('card menu opens the group detail, sidebar returns to the dashboard');

  await page.click('[data-nav=group]:has-text("Checkout redesign")');
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'group.png') });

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

  // Group page: drag rows, and Alt+Down moves the focused tab.
  await page.click('[data-nav=group]:has-text("Checkout redesign")');
  const row = path => page.locator(`.tabs .tab:has-text("Page ${path}")`);
  await row('/checkout').dragTo(row('/docs'), { targetPosition: await edge(row('/docs'), 'after') });
  await waitPaths('Checkout redesign', ['/pr/1284', '/docs', '/checkout']);
  await page.waitForFunction(() => document.querySelector('.tabs .tab:last-child .t')?.textContent === 'Page /checkout');
  await page.focus('.tabs .tab:has-text("Page /checkout") input');
  await page.keyboard.press('Alt+ArrowUp');
  await waitPaths('Checkout redesign', ['/pr/1284', '/checkout', '/docs']);
  await page.waitForFunction(() => document.activeElement?.closest('.tab')?.textContent.includes('Page /checkout'));
  await page.keyboard.press('Alt+ArrowUp');
  await waitPaths('Checkout redesign', ['/checkout', '/pr/1284', '/docs']);
  step('drag a row on the group page, and Alt+Up moves it back');

  // Rename + color.
  await page.click('[data-nav=group]:has-text("Checkout redesign")');
  await page.click('[data-act=rename]');
  await page.fill('#renameInput', 'Checkout v3');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => document.querySelector('h1')?.textContent === 'Checkout v3');
  step('rename group');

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
  await page.click('[data-act=save-close]');
  await page.waitForFunction(() => [...document.querySelectorAll('[data-nav=ws] .name')].some(n => n.textContent === 'Incident 4821'));
  const saved = await page.evaluate(() => chrome.storage.local.get('workspaces'));
  assert.equal(saved.workspaces[0].tabs.length, 2);
  step('save & close stores the workspace and closes its tabs');

  await page.click('[data-nav=workspaces]');
  if (SHOTS) await page.screenshot({ path: join(SHOTS, 'workspaces.png') });
  await page.click('[data-act=restore]');
  await page.waitForFunction(() => [...document.querySelectorAll('[data-nav=group] .name')].some(n => n.textContent === 'Incident 4821'));
  const left = await page.evaluate(() => chrome.storage.local.get('workspaces'));
  assert.equal(left.workspaces.length, 0);
  step('restore reopens the group');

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
  const rows = await page.$$eval('.tab', r => r.length);
  await page.hover('.tab >> nth=0');
  await page.click('.tab >> nth=0 >> [data-act=move]');
  await page.click('.menu button:has-text("Inbox")');
  await page.waitForFunction(n => document.querySelectorAll('.tab').length === n - 1, rows);
  step('move tab to Inbox from the row menu');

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
    await page.setViewportSize({ width: w, height: 820 });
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
  await page.setViewportSize({ width: 1280, height: 820 });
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
  assert.equal(await panel.isVisible('[data-act=view][data-v=columns]'), false, 'no columns layout in the panel');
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
  await panel.click('[data-act=view][data-v=grid]');
  await panel.waitForSelector('.card[data-card]');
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

  // "Full dashboard" focuses the existing Tab Desk tab; a group name opens that group there.
  const dashTabs = () => sw.evaluate(async url => (await chrome.tabs.query({})).filter(t => t.url.startsWith(url)).length, `chrome-extension://${extId}/dashboard.html`);
  await panel.click('[data-act=open-full]');
  assert.equal(await dashTabs(), 1, 'reuses the open Tab Desk tab');
  const gName = await panel.textContent('.card-name >> nth=0');
  await panel.click('.card-name >> nth=0');
  await page.waitForFunction(n => document.querySelector('.pane-head h1')?.textContent === n, gName);
  assert.equal(await panel.isVisible('.card[data-card]'), true, 'the panel stays on its dashboard');
  step('side panel opens the full dashboard, on a group when you click its name');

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

  assert.deepEqual(errors, []);
  step('no page errors');
  console.log('\nSmoke test passed.');
} finally {
  await ctx.close();
  server.close();
}
