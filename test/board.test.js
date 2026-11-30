import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  laneOfStatus, groupLane, leadTab, actionLabel, trackLane, sortRows, changesSince, changesLine,
  needsNote, awayFor, forgetOld, ageLabel, awayLabel, AWAY_MS, NOTE_ASK_MS, FORGET_MS, TRAIL_MAX,
} from '../src/lib/board.js';

const tab = (url, lastAccessed = 0) => ({ url, lastAccessed });
const statusFrom = map => t => map[t.url] ?? null;

test('statuses map to lanes; reference and unknown count as Idle', () => {
  assert.equal(laneOfStatus('action'), 'action');
  assert.equal(laneOfStatus('review'), 'review');
  assert.equal(laneOfStatus('test'), 'test');
  assert.equal(laneOfStatus('working'), 'working');
  assert.equal(laneOfStatus('idle'), 'idle');
  assert.equal(laneOfStatus('info'), 'idle');
  assert.equal(laneOfStatus(null), 'idle');
});

test('a group sits in the lane of its most urgent tab', () => {
  const tabs = [tab('a'), tab('b'), tab('c')];
  assert.equal(groupLane(tabs, statusFrom({ a: 'working', b: 'review', c: 'idle' })).lane, 'review');
  assert.equal(groupLane(tabs, statusFrom({ a: 'working', b: 'test' })).lane, 'test');
  assert.equal(groupLane(tabs, statusFrom({ a: 'info' })).lane, 'idle');
  assert.equal(groupLane([], statusFrom({})).lane, 'idle');
});

test('a lane you set stays until the tabs change, then the tabs decide again', () => {
  const tabs = [tab('a'), tab('b')];
  const st = { a: 'working', b: 'review' };
  const { sig } = groupLane(tabs, statusFrom(st));
  const entry = { override: { lane: 'idle', sig } };
  let r = groupLane(tabs, statusFrom(st), entry);
  assert.deepEqual([r.lane, r.manual, r.expired], ['idle', true, false]);
  r = groupLane(tabs, statusFrom({ ...st, a: 'action' }), entry);
  assert.deepEqual([r.lane, r.manual, r.expired], ['action', false, true]);
  r = groupLane([...tabs, tab('new')], statusFrom(st), entry);
  assert.equal(r.expired, true);
});

test('a snoozed group waits in Idle until the snooze ends', () => {
  const tabs = [tab('a')];
  const st = statusFrom({ a: 'action' });
  assert.deepEqual(
    (({ lane, snoozed }) => ({ lane, snoozed }))(groupLane(tabs, st, { snoozeUntil: 2000 }, 1000)),
    { lane: 'idle', snoozed: true },
  );
  assert.equal(groupLane(tabs, st, { snoozeUntil: 2000 }, 3000).lane, 'action');
});

test('the lead tab is the most recent tab with the lane status, else the most recent tab', () => {
  const tabs = [tab('a', 5), tab('b', 9), tab('c', 7), tab('d', 1)];
  const st = statusFrom({ a: 'review', c: 'review', b: 'working' });
  assert.equal(leadTab(tabs, st, 'review').url, 'c');
  assert.equal(leadTab(tabs, st, 'test').url, 'b');
  assert.equal(leadTab([], st, 'idle'), null);
});

test('the row button for Need action reads the summary', () => {
  assert.equal(actionLabel('action', 'Claude Code asks: run the migration on staging?'), 'Answer');
  assert.equal(actionLabel('action', 'Needs your permission to edit files'), 'Answer');
  assert.equal(actionLabel('action', 'CI failed: 2 tests time out'), 'Fix');
  assert.equal(actionLabel('action', 'Merge conflict in README'), 'Fix');
  assert.equal(actionLabel('action', 'Needs you to create the D1 database'), 'Open');
  assert.equal(actionLabel('review'), 'Review');
  assert.equal(actionLabel('test'), 'Test');
  assert.equal(actionLabel('working'), 'Peek');
  assert.equal(actionLabel('idle'), 'Next task');
});

test('lane changes go on the trail; the first sighting only starts the clock', () => {
  let { entry, changed } = trackLane({}, 'working', 'Agent started', 100);
  assert.equal(changed, true);
  assert.deepEqual([entry.lane, entry.since, entry.trail], ['working', 100, undefined]);
  ({ entry, changed } = trackLane(entry, 'working', 'still', 200));
  assert.equal(changed, false);
  ({ entry, changed } = trackLane(entry, 'review', 'PR #4 ready', 300));
  assert.deepEqual(entry.trail, [{ at: 300, lane: 'review', text: 'PR #4 ready' }]);
  assert.equal(entry.since, 300);
  for (let i = 0; i < 20; i++) ({ entry } = trackLane(entry, i % 2 ? 'review' : 'working', `x${i}`, 400 + i));
  assert.equal(entry.trail.length, TRAIL_MAX);
});

test('rows sort oldest waiting first', () => {
  assert.deepEqual(sortRows([{ name: 'b', since: 5 }, { name: 'a', since: 1 }, { name: 'c', since: 5 }]).map(r => r.name), ['a', 'b', 'c']);
});

test('what changed while you were away, one line per group where it ended up', () => {
  const entries = {
    Docs: { trail: [{ at: 50, lane: 'working', text: '' }, { at: 150, lane: 'review', text: 'draft ready' }] },
    Pay: { trail: [{ at: 120, lane: 'action', text: 'asks' }] },
  };
  const c = changesSince(entries, 100);
  assert.deepEqual(c.map(x => x.name), ['Pay', 'Docs']);
  assert.equal(changesLine(c), 'Pay needs you and Docs is ready for review.');
  assert.equal(changesLine([]), 'Nothing changed while you were away.');
});

test('leaving a group asks for a note only after a while, and only once per visit', () => {
  const now = 1_000_000;
  assert.equal(needsNote({}, now - 10, now), false);
  assert.equal(needsNote({}, now - NOTE_ASK_MS, now), true);
  assert.equal(needsNote({ note: 'x', noteAt: now - 5 }, now - NOTE_ASK_MS, now), false);
  assert.equal(needsNote({ note: 'x', noteAt: now - NOTE_ASK_MS - 1 }, now - NOTE_ASK_MS, now), true);
});

test('away time, forgetting old groups and labels', () => {
  assert.equal(awayFor(0, 5), 0);
  assert.equal(awayFor(1000, 1000 + AWAY_MS - 1), 0);
  assert.equal(awayFor(1000, 1000 + AWAY_MS), AWAY_MS);
  const now = FORGET_MS * 2;
  assert.deepEqual(Object.keys(forgetOld({ a: { seen: now - 10 }, b: { seen: 1 } }, now)), ['a']);
  assert.equal(ageLabel(4 * 60000), '4m');
  assert.equal(ageLabel(65 * 60000), '1h 5m');
  assert.equal(ageLabel(15 * 3600000), '15h');
  assert.equal(ageLabel(72 * 3600000), '3d');
  assert.equal(awayLabel(130 * 60000), '2 h 10 m');
  assert.equal(awayLabel(45 * 60000), '45 m');
});
