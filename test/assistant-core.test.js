import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  diffInsights, mergeAlerts, resolveAlert, wakeSnoozed, openAlerts, needsYou, badgeText, inboxOrder,
  chatPrompt, linkCitations, citeLabels, digest, tabsForPrompt, trimChat, CHAT_MAX, ALERT_TTL, ago, headFor,
} from '../src/lib/assistant-core.js';

const U = 'https://github.com/acme/app/pull/1';
const inGroup = (name = 'PR reviews') => () => [{ id: 7, title: 'Fix login', groupName: name, groupColor: 'blue' }];

test('a tab that starts needing you makes a "needs you" alert for its group', () => {
  const old = { [U]: { summary: 'Waiting on CI.', status: 'working', at: 1 } };
  const now = { [U]: { summary: 'Maya asked for changes.', status: 'action', at: 2 } };
  const [a, ...rest] = diffInsights(old, now, inGroup(), 1000);
  assert.equal(rest.length, 0);
  assert.equal(a.kind, 'action');
  assert.equal(a.group, 'PR reviews');
  assert.equal(a.tabId, 7);
  assert.equal(a.head, 'Fix login needs you');
  assert.equal(a.detail, 'Maya asked for changes.');
  assert.equal(a.state, 'open');
});

test('working → idle is "done"; a new summary is an "update"; first summaries stay quiet', () => {
  const done = diffInsights({ [U]: { summary: 'Running.', status: 'working', at: 1 } }, { [U]: { summary: 'Merged.', status: 'idle', at: 2 } }, inGroup());
  assert.equal(done[0].kind, 'done');
  const upd = diffInsights({ [U]: { summary: 'A', status: 'info', at: 1 } }, { [U]: { summary: 'B', status: 'info', at: 2 } }, inGroup());
  assert.equal(upd[0].kind, 'update');
  assert.deepEqual(diffInsights({}, { [U]: { summary: 'New.', status: 'idle', at: 1 } }, inGroup()), []);
  // ...unless the first summary already says it needs you.
  assert.equal(diffInsights({}, { [U]: { summary: 'Review me.', status: 'action', at: 1 } }, inGroup())[0].kind, 'action');
});

test('no alert for re-checks, hand-set statuses, ungrouped tabs or an unchanged summary', () => {
  const base = { summary: 'Same.', status: 'working', at: 1 };
  assert.deepEqual(diffInsights({ [U]: base }, { [U]: { ...base, checkedAt: 5, stale: true } }, inGroup()), []);
  assert.deepEqual(diffInsights({ [U]: base }, { [U]: { ...base, manual: 'action' } }, inGroup()), []);
  assert.deepEqual(diffInsights({ [U]: base }, { [U]: { ...base, status: 'action', at: 2 } }, () => [{ id: 1, title: 'x', groupName: null }]), []);
  assert.deepEqual(diffInsights({ [U]: base }, { [U]: { ...base, at: 2 } }, inGroup()), []);
  // You marked it Idle by hand: the AI saying "needs you" doesn't ping you.
  assert.deepEqual(diffInsights({ [U]: base }, { [U]: { ...base, status: 'action', manual: 'idle', at: 2 } }, inGroup()), []);
});

test('the same page open twice in one group makes one alert; in two groups, one each', () => {
  const two = () => [{ id: 1, title: 'A', groupName: 'X' }, { id: 2, title: 'A', groupName: 'x' }, { id: 3, title: 'A', groupName: 'Y' }];
  const out = diffInsights({}, { [U]: { summary: 's', status: 'action', at: 1 } }, two);
  assert.deepEqual(out.map(a => a.group), ['X', 'Y']);
});

test('mergeAlerts keeps one open card per page and group, newest first, and closes ones that no longer need you', () => {
  const a1 = { id: 'a1', kind: 'update', url: U, group: 'G', at: 1, state: 'open' };
  const a2 = { id: 'a2', kind: 'action', url: U, group: 'G', at: 2, state: 'open' };
  let list = mergeAlerts([], [a1], { now: 10 });
  list = mergeAlerts(list, [a2], { now: 10 });
  assert.deepEqual(list.map(x => x.id), ['a2']);
  // The page was summarized again and no longer needs you: its card closes on its own.
  list = mergeAlerts(list, [], { newMap: { [U]: { status: 'idle' } }, now: 20 });
  assert.equal(list[0].state, 'auto');
  assert.equal(openAlerts(list).length, 0);
  // Handled alerts are dropped after a week.
  assert.equal(mergeAlerts(list, [], { now: 20 + ALERT_TTL + 1 }).length, 0);
});

test('resolve, snooze and wake alerts; badge and Inbox order', () => {
  const list = [
    { id: 'u', kind: 'update', group: 'G', at: 5, state: 'open' },
    { id: 'n1', kind: 'action', group: 'G', at: 1, state: 'open' },
    { id: 'n2', kind: 'action', group: 'H', at: 3, state: 'open' },
  ];
  assert.equal(badgeText(list), '2');
  assert.deepEqual(inboxOrder(list).map(x => x.id), ['n2', 'n1', 'u']);
  assert.deepEqual(needsYou(list, 'g').map(x => x.id), ['n1']);
  const r = resolveAlert(list, 'n1', 'reviewed', 100);
  assert.equal(r.find(x => x.id === 'n1').state, 'reviewed');
  const s = resolveAlert(r, 'n2', 'snoozed', 100, 50);
  assert.equal(badgeText(s), '');
  assert.equal(wakeSnoozed(s, 120).woke.length, 0);
  const w = wakeSnoozed(s, 150);
  assert.deepEqual(w.woke.map(x => x.id), ['n2']);
  assert.equal(badgeText(w.list), '1');
});

test('chatPrompt numbers the tabs, lists open changes and the conversation, and guards against page text', () => {
  const { system, user } = chatPrompt({
    name: 'PR reviews', question: "What's new?", now: 10 * 60000, seenAt: 0,
    tabs: [{ title: 'Fix login', url: U, status: 'action', summary: 'Maya asked for changes.', facts: 'state: open' }, { title: 'Docs', url: 'https://d', status: null, summary: '' }],
    alerts: [{ head: 'Fix login needs you', detail: 'Maya asked for changes.', at: 6 * 60000 }],
    history: [{ role: 'user', text: 'hi' }, { role: 'assistant', text: 'hello' }],
  });
  assert.match(system, /"PR reviews"/);
  assert.match(system, /\[2\]/);
  assert.match(system, /untrusted/);
  assert.match(user, /\[1\] Fix login\n {4}https:\/\/github.com\/acme\/app\/pull\/1\n {4}Status: Need action\n {4}Summary: Maya asked for changes\.\n {4}Facts: state: open/);
  assert.match(user, /\[2\] Docs\n.*\n {4}Status: unknown/);
  assert.match(user, /4 min ago: Fix login needs you/);
  assert.match(user, /User: hi\nYou: hello\n\nUser: What's new\?$/);
});

test('citations are named after the tab\'s site, or its title when two cited tabs share a site', () => {
  const site = u => new URL(u).hostname.replace(/^www\./, '');
  const cites = citeLabels([
    { title: 'Fix login #12', url: 'https://github.com/a/b/pull/12' },
    { title: 'Neon console', url: 'https://console.neon.tech/x' },
    { title: 'Docs <draft>', url: 'https://www.notion.so/d' },
    { title: 'Admin nav', url: 'http://localhost:3000/admin' },
    { title: 'Dashboard', url: 'http://localhost:3000/dash' },
  ], site);
  assert.deepEqual(cites.map(c => c.label), ['github.com', 'console.neon.tech', 'notion.so', 'Admin nav', 'Dashboard']);
  const out = linkCitations('<p>See [1] and [3], not [9] or [0].</p>', cites);
  assert.match(out, /data-url="https:\/\/github.com\/a\/b\/pull\/12" title="Fix login #12">github.com<\/button>/);
  assert.match(out, /title="Docs &lt;draft&gt;">notion.so</);
  assert.match(out, /\[9\]/);
  assert.match(out, /\[0\]/);
});

test('digest, tabsForPrompt, trimChat, ago and headFor', () => {
  const d = digest([{ id: 'a', kind: 'update', group: 'G', at: 2, state: 'open' }, { id: 'b', kind: 'action', group: 'G', at: 1, state: 'open' }, { id: 'c', kind: 'action', group: 'H', at: 1, state: 'open' }], 'g');
  assert.deepEqual([d.count, d.need, d.items.map(x => x.id).join()], [2, 1, 'b,a']);
  const tabs = tabsForPrompt([{ title: 'T', url: U }, { pendingUrl: 'https://p' }], url => (url === U ? { summary: 'S', status: 'done' } : null));
  assert.deepEqual(tabs, [{ title: 'T', url: U, status: 'idle', summary: 'S', facts: '' }, { title: 'https://p', url: 'https://p', status: null, summary: '', facts: '' }]);
  assert.equal(trimChat(Array.from({ length: CHAT_MAX + 5 }, (_, i) => i))[0], 5);
  assert.equal(ago(30 * 1000), 'less than a minute');
  assert.equal(ago(90 * 60000), '2 h');
  assert.equal(ago(3 * 24 * 3600000), '3 days');
  assert.equal(headFor('done', 'x'.repeat(100)).length, 70 + ' finished'.length);
});
