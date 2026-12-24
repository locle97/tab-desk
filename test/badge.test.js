import test from 'node:test';
import assert from 'node:assert/strict';
import { updateBadge, countFromStorage, ciFailingGroups, badgeState, nextNeedsYou, nextTarget, openNextNeedsYou } from '../src/lib/badge.js';

test('badgeState: none -> blue, Tab Desk, 0', () => {
  assert.deepEqual(badgeState([]), { count: 0, color: '#1a73e8', title: 'Tab Desk' });
  assert.equal(badgeState([{ group: 'A', watchers: [], runs: [{ status: 'running' }] }]).title, 'Tab Desk');
});
test('badgeState: orange for needs_you, blue for changed', () => {
  assert.equal(badgeState([{ group: 'A', runs: [{ status: 'needs_you' }] }]).color, '#e8710a');
  const s = badgeState([{ group: 'B', watchers: [{ state: 'met', seen: false }] }]);
  assert.equal(s.color, '#1a73e8');
  assert.equal(s.title, 'B: watcher changed');
});
test('badgeState: failing CI counts alone and wins red; one line per card', () => {
  const s = badgeState([
    { group: 'A', runs: [{ status: 'needs_you' }] },
    { group: 'B', ci: { state: 'fail' } },
    { group: 'C', ci: 'pass' },
  ]);
  assert.equal(s.count, 2);
  assert.equal(s.color, '#d93025');
  assert.equal(s.title, 'A: agent needs you\nB: CI failed');
});

function fakeChrome(store, tabs = [], groups = []) {
  const badge = { text: null, color: null, title: null };
  globalThis.chrome = {
    storage: { local: { get: async () => ({ ...store }) } },
    tabs: { query: async () => tabs },
    tabGroups: { query: async () => groups },
    action: { setTitle: async ({ title }) => { badge.title = title; }, setBadgeText: async ({ text }) => { badge.text = text; }, setBadgeBackgroundColor: async ({ color }) => { badge.color = color; } },
  };
  return badge;
}

test('countFromStorage groups by card', () => {
  assert.equal(countFromStorage([{ group: 'A', state: 'met' }], [{ group: 'A', status: 'needs_you' }, { group: 'B', status: 'done' }]), 2);
});

test('badge goes 0 -> 1 -> 0', async () => {
  const store = { watchers: [], agentRuns: [] };
  const badge = fakeChrome(store);
  assert.equal(await updateBadge(), 0);
  assert.equal(badge.text, '');
  assert.equal(badge.color, '#1a73e8');
  assert.equal(badge.title, 'Tab Desk');
  store.agentRuns = [{ id: 'r1', group: 'A', status: 'needs_you' }];
  assert.equal(await updateBadge(), 1);
  assert.equal(badge.text, '1');
  store.agentRuns = [{ id: 'r1', group: 'A', status: 'running' }];
  assert.equal(await updateBadge(), 0);
  assert.equal(badge.text, '');
  store.watchers = [{ id: 'w', group: 'A', state: 'met', seen: false }];
  assert.equal(await updateBadge(), 1);
  store.watchers = [{ id: 'w', group: 'A', state: 'met', seen: true }];
  assert.equal(await updateBadge(), 0);
});

const pr = (id, groupId, n, favIconUrl = '') => ({ id, groupId, url: `https://github.com/o/r/pull/${n}`, favIconUrl });
const FAIL = 'https://github.githubassets.com/favicon-failure.svg';

test('ciFailingGroups: data beats favicon, favicon only without data, ungrouped ignored, once per card', () => {
  const groups = [{ id: 1, title: 'A' }, { id: 2, title: 'B' }, { id: 3, title: 'C' }];
  const tabs = [pr(1, 1, 1, FAIL), pr(2, 1, 2), pr(3, 2, 3, FAIL), pr(4, -1, 4, FAIL), pr(5, 3, 5)];
  const prBadges = { 'o/r#2': { data: { ci: { state: 'fail' } } }, 'o/r#3': { data: { ci: { state: 'pass' } } } };
  assert.deepEqual([...ciFailingGroups(tabs, groups, prBadges)], ['A']);
});

test('updateBadge: failing CI paints red and titles the card; orange without it', async () => {
  const store = { watchers: [], agentRuns: [{ id: 'r', group: 'B', status: 'needs_you' }] };
  const groups = [{ id: 1, title: 'A' }, { id: 2, title: 'B' }];
  const badge = fakeChrome(store, [pr(1, 1, 1, FAIL), pr(2, 1, 2, FAIL)], groups);
  assert.equal(await updateBadge(), 2);
  assert.equal(badge.color, '#d93025');
  assert.equal(badge.title, 'B: agent needs you\nA: CI failed');
  store.prBadges = { 'o/r#1': { data: { ci: { state: 'pass' } } }, 'o/r#2': { data: { ci: { state: 'pass' } } } };
  assert.equal(await updateBadge(), 1);
  assert.equal(badge.color, '#e8710a');
  assert.equal(badge.title, 'B: agent needs you');
});

test('nextNeedsYou: empty and nothing counted -> null', () => {
  assert.equal(nextNeedsYou([]), null);
  assert.equal(nextNeedsYou(undefined), null);
  assert.equal(nextNeedsYou([{ group: 'A', runs: [{ status: 'running', updatedAt: 1 }] }, { group: 'B', watchers: [{ state: 'met', seen: true, lastChange: 1 }] }]), null);
});
test('nextNeedsYou: oldest counted card wins, uncounted older ones ignored', () => {
  const a = { group: 'A', runs: [{ status: 'needs_you', updatedAt: 300 }] };
  const b = { group: 'B', watchers: [{ state: 'met', seen: false, lastChange: 200 }] };
  const c = { group: 'C', runs: [{ status: 'done', seen: false, endedAt: 250 }] };
  const d = { group: 'D', runs: [{ status: 'done', seen: true, endedAt: 1 }] };
  assert.equal(nextNeedsYou([a, d, c, b]), b);
  assert.equal(nextNeedsYou([a, c]), c);
  assert.equal(nextNeedsYou([{ group: 'E', ci: 'fail', ciAt: 100 }, a, b]).group, 'E');
});
test('nextNeedsYou: ties keep list order; missing timestamps come last', () => {
  const a = { group: 'A', runs: [{ status: 'needs_you', updatedAt: 5 }] };
  const b = { group: 'B', runs: [{ status: 'needs_you', updatedAt: 5 }] };
  assert.equal(nextNeedsYou([a, b]), a);
  assert.equal(nextNeedsYou([b, a]), b);
  const none = { group: 'N', runs: [{ status: 'needs_you' }] };
  assert.equal(nextNeedsYou([none, a]), a);
  assert.equal(nextNeedsYou([none, { group: 'M', ci: 'fail' }]), none);
});

test('nextTarget: agent run, group, group not open, none', () => {
  const groups = [{ id: 7, title: 'Ship' }];
  assert.equal(nextTarget({ group: 'Ship', runs: [{ id: 'ab1', status: 'needs_you' }], watchers: [] }, groups), 'agent=ab1');
  assert.equal(nextTarget({ group: 'Ship', runs: [{ id: 'ab1', status: 'done', seen: false }], watchers: [] }, groups), 'agent=ab1');
  assert.equal(nextTarget({ group: 'Ship', runs: [], watchers: [{ state: 'met' }] }, groups), 'group=7');
  assert.equal(nextTarget({ group: 'Gone', runs: [], watchers: [{ state: 'met' }] }, groups), '');
  assert.equal(nextTarget(null, groups), null);
});

test('openNextNeedsYou: opens the older card, or says nothing waits', async () => {
  const mk = (watchers, runs) => { globalThis.chrome = {
    storage: { local: { get: async () => ({ watchers, agentRuns: runs }) } },
    tabs: { query: async () => [] },
    tabGroups: { query: async () => [{ id: 3, title: 'Old' }, { id: 4, title: 'New' }] } }; };
  const opened = [], said = [];
  const io = { open: v => opened.push(v), say: t => said.push(t) };
  mk([{ group: 'New', state: 'met', seen: false, lastChange: 2000 }, { group: 'Old', state: 'met', seen: false, lastChange: 1000 }], []);
  assert.equal(await openNextNeedsYou(io), 'group=3');
  mk([], []);
  assert.equal(await openNextNeedsYou(io), null);
  assert.deepEqual(opened, ['group=3']);
  assert.deepEqual(said, ['Nothing needs you']);
});

test('a resolved run doesn’t count, until its agent has worked again', () => {
  const r = { group: 'A', status: 'needs_you', endedAt: 5, resolvedAt: 9 };
  assert.equal(countFromStorage([], [r]), 0);
  assert.equal(countFromStorage([], [{ ...r, endedAt: 12 }]), 1);
});
