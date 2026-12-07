import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readerFor, readerSpec, cleanPick, pagesLikePattern, lineDiff, changesText, snapOf, SNAP_MAX, readNote } from '../src/lib/reading.js';
import { headTail, normalizeSettings, watchRuleFor } from '../src/lib/ai-core.js';
import { pageBlocks, watchPrompt } from '../src/lib/stage-ai.js';

test('built-in readers: agent chats, GitHub pull requests and Actions, deploy dashboards', () => {
  assert.equal(readerFor('https://claude.ai/code/session_01Abc').id, 'agent-chat');
  assert.equal(readerFor('https://chatgpt.com/c/123').id, 'agent-chat');
  assert.equal(readerFor('https://github.com/a/b/pull/12').id, 'github-pr');
  assert.equal(readerFor('https://github.com/a/b/pull/12/files'), null, 'the diff tab is not the conversation');
  assert.equal(readerFor('https://github.com/a/b/actions/runs/99/job/7').id, 'github-actions');
  assert.equal(readerFor('https://vercel.com/acme/web/deployments/abc').id, 'deploy');
  assert.equal(readerFor('https://example.com/'), null);
  const spec = readerSpec(readerFor('https://claude.ai/chat/1'));
  assert.equal(spec.match, undefined, 'no RegExp goes to the page');
  assert.deepEqual(JSON.parse(JSON.stringify(spec)), spec, 'the page gets plain data');
  assert.ok(new RegExp(spec.busy.label, 'i').test('Stop response'));
  assert.ok(!new RegExp(spec.busy.label, 'i').test('Stopwatch settings'));
});

test('a picked part: cleaned selectors and label; pages like this one', () => {
  assert.equal(cleanPick(null), null);
  assert.equal(cleanPick({ sels: [' ', ''] }), null);
  assert.deepEqual(cleanPick({ sels: ['#a', '#a', 'main > div', '1', '2', '3', '4'], label: '  section:   “Status”  ' }), { sels: ['#a', 'main > div', '1', '2', '3'], label: 'section: “Status”' });
  assert.equal(cleanPick({ sels: ['#a'] }).label, 'the part you picked');
  assert.equal(pagesLikePattern('https://github.com/acme/web/pull/1234'), 'github.com/acme/web/pull/*');
  assert.equal(pagesLikePattern('https://claude.ai/code/session_01VtsPSqTGFKDm7Z6i3LAiWR'), 'claude.ai/code/*');
  assert.equal(pagesLikePattern('https://www.vercel.com/acme/web/deployments/9f8e7d6c5b'), 'vercel.com/acme/web/deployments/*');
  assert.equal(pagesLikePattern('http://localhost:3000/deploy'), 'localhost:3000/deploy');
  assert.equal(pagesLikePattern('chrome://settings'), '');
});

test('a picked part saved on a page rule reaches watchers on pages like it', () => {
  const s = normalizeSettings({ rules: [{ pattern: 'claude.ai/code/*', pick: { sels: ['main'], label: 'main' } }, { pattern: 'x.com', pick: { sels: [] } }] });
  assert.equal(s.rules.length, 1, 'a rule with only a picked part is kept; one with nothing usable is not');
  const r = watchRuleFor(s, 'https://claude.ai/code/abc');
  assert.deepEqual([r.pick, r.pickPattern], [{ sels: ['main'], label: 'main' }, 'claude.ai/code/*']);
});

test('what changed: lines added and gone, without counting numbers, times or spacing', () => {
  const a = 'Deploy web\nStatus: Building\nUpdated 3 min ago\n✓ lint\n✓ lint';
  const b = 'Deploy web\nStatus: Ready\nUpdated 4 min ago\n✓ lint\n✓ lint\n✓ lint\nVisit';
  const d = lineDiff(a, b);
  assert.deepEqual(d, { added: ['Status: Ready', '✓ lint', 'Visit'], removed: ['Status: Building'] });
  assert.equal(changesText(d), 'New or changed lines:\n+ Status: Ready\n+ ✓ lint\n+ Visit\nLines that are gone:\n- Status: Building');
  assert.equal(changesText(lineDiff(a, a.replace('3 min', '9 min'))), '', 'a ticking clock is no change');
  const many = Array.from({ length: 200 }, (_, i) => `line ${'abcdefghij'[i % 10]}${i % 7}${'x'.repeat(i % 13)} new`).join('\n');
  const big = lineDiff('', many, { max: 300 });
  assert.ok(big.added.join('\n').length <= 300);
  assert.equal(big.added.at(-1), many.split('\n').at(-1), 'the newest lines are kept');
  assert.equal(snapOf('x'.repeat(SNAP_MAX + 5)).length, SNAP_MAX);
});

test('long text keeps more of its end; a share of 1 keeps only the start', () => {
  const t = `START ${'a'.repeat(1000)} END`;
  const out = headTail(t, 200, 0.1);
  assert.ok(out.startsWith('START'));
  assert.ok(out.endsWith('END'));
  assert.ok(out.split('…')[1].length > out.split('…')[0].length * 5);
  assert.equal(headTail(t, 100, 1), t.slice(0, 100));
});

test('the watch prompt says how the page was read, what changed, and leaves an old summary out', () => {
  const pages = [{
    title: 'Claude', url: 'https://claude.ai/code/1', summary: 'Old summary', text: `${'early '.repeat(3000)}LAST: Done.`,
    reader: { id: 'agent-chat', name: 'Agent chat', what: 'the end of the conversation, and whether a Stop button shows' }, head: 0.1, busy: false,
    changes: 'New or changed lines:\n+ LAST: Done.',
  }];
  const { system, user } = watchPrompt({ name: 'Pay', guide: 'Claude finished', pages, budget: 6000 });
  assert.match(system, /between <page> and <changes> tags/);
  assert.doesNotMatch(user, /Old summary/);
  assert.match(user, /Read with the Agent chat reader: the end of the conversation/);
  assert.match(user, /Read by code: no Stop button is showing\./);
  assert.match(user, /<changes>\nNew or changed lines:\n\+ LAST: Done\.\n<\/changes>/);
  assert.match(user, /LAST: Done\.\n<\/page>/, 'the end of the page is kept');
  assert.ok(user.length < 6600);
  const picked = pageBlocks([{ title: 't', url: 'u', text: 'Ready', picked: 'section: “Status”' }], 6000);
  assert.match(picked, /Only the part of the page the person picked to watch \(section: “Status”\) was read\./);
  assert.match(pageBlocks([{ title: 't', url: 'u', text: 'all', pickLost: 'div' }], 6000), /The part the person picked \(div\) isn’t on the page now/);
  assert.equal(readNote({}), '');
});

import { changeCheck, changeSummary, changeGuide, changeText } from '../src/lib/reading.js';

test('change check: the first read is the baseline; any change after it notifies, spacing never counts', () => {
  assert.deepEqual(changeCheck({ prev: null, next: 'Building' }), { changed: false, met: false, reason: 'Watching for a change.' });
  assert.equal(changeCheck({ prev: 'Building', next: '  Building \n' }).met, false);
  const c = changeCheck({ prev: 'Building', next: 'Ready' });
  assert.equal(c.met, true);
  assert.equal(c.reason, 'Now “Ready” (was “Building”).');
  assert.equal(changeCheck({ prev: '3 unread', next: '4 unread' }).met, true, 'a badge count is a change');
  assert.equal(changeCheck({ prev: 'Updated 3 min ago', next: 'Updated 4 min ago', ignoreNumbers: true }).met, false, 'unless numbers are ignored');
  assert.equal(changeText('A  b\n1', { ignoreNumbers: true }), 'a b #');
});

test('change check with words: notifies once it says them; a repeating watcher only when it starts saying them', () => {
  assert.equal(changeCheck({ prev: null, next: 'Status: open', match: 'merged' }).met, false);
  assert.match(changeCheck({ prev: null, next: 'x', match: 'merged' }).reason, /Waiting for it to say “merged”/);
  const m = changeCheck({ prev: 'Status: open', next: 'Status: Merged\nby bot', match: 'merged' });
  assert.equal(m.met, true);
  assert.equal(m.reason, 'It says “merged” now: “Status: Merged”.');
  assert.equal(changeCheck({ prev: null, next: 'Merged', match: 'merged' }).met, true, 'already says it: notify at once');
  assert.equal(changeCheck({ prev: 'Merged 1', next: 'Merged 2', match: 'merged', repeat: true }).met, false, 'repeat: still says it is no news');
  assert.match(changeCheck({ prev: 'open', next: 'draft', match: 'merged' }).reason, /doesn’t say “merged” yet/);
});

test('change summary: short text whole, long text as new and gone lines', () => {
  assert.equal(changeSummary('2', ''), 'It’s empty now (was “2”).');
  const long = n => Array.from({ length: 8 }, (_, i) => `Line number ${i} of a long timeline with plenty of words`).concat(n).join('\n');
  assert.equal(changeSummary(long([]), long(['Alice approved these changes'])), 'New: “Alice approved these changes”.');
  assert.match(changeSummary(long(['Check running']), long([])), /^Gone: “Check running”\.$/);
  assert.equal(changeGuide({}), 'Any change on the page');
  assert.equal(changeGuide({ match: 'Ready', pick: { label: 'span: “Status”' } }), 'It says “Ready” in span: “Status”');
});
