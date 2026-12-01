import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  laneOfStatus, groupLane, leadTab, actionLabel, trackLane, sortRows, changesSince, changesLine,
  needsNote, awayFor, forgetOld, ageLabel, awayLabel, AWAY_MS, NOTE_ASK_MS, FORGET_MS, TRAIL_MAX, ackLane, recordMove, historyContext,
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

test('a lane you set holds until a tab status written after it asks more of you', () => {
  const tabs = [tab('a'), tab('b')];
  const st = { a: 'action', b: 'working' };
  const at = { a: 100, b: 100 };
  const written = t => at[t.url] || 0;
  const entry = { override: { lane: 'working', at: 200 } };
  // You handled the request and handed it back: the old Need action (written before) doesn't pull it back.
  let r = groupLane(tabs, statusFrom(st), entry, 300, written);
  assert.deepEqual([r.lane, r.manual, r.expired], ['working', true, false]);
  // Triage re-read the page and wrote Working again: still yours.
  r = groupLane(tabs, statusFrom({ ...st, a: 'working' }), entry, 300, t => (t.url === 'a' ? 250 : 100));
  assert.equal(r.lane, 'working');
  // The agent asks something new after your move: back to Need action.
  r = groupLane(tabs, statusFrom(st), entry, 300, t => (t.url === 'a' ? 250 : 100));
  assert.deepEqual([r.lane, r.manual, r.expired, r.reason], ['action', false, true, 'action']);
  // Done comes back for new work, not for a newer "finished".
  const done = { override: { lane: 'done', at: 200 } };
  assert.equal(groupLane([tab('a')], statusFrom({ a: 'idle' }), done, 300, () => 250).lane, 'done');
  assert.equal(groupLane([tab('a')], statusFrom({ a: 'review' }), done, 300, () => 250).lane, 'review');
  // A lane more urgent than the tabs (you said "Needs me now") stays until you move it.
  assert.equal(groupLane([tab('a')], statusFrom({ a: 'working' }), { override: { lane: 'action', at: 200 } }, 300, () => 250).lane, 'action');
});

test('Acknowledge parks a group in Agent working while a tab runs, else Idle; moves go on the trail', () => {
  assert.equal(ackLane([tab('a'), tab('b')], statusFrom({ a: 'review', b: 'working' })), 'working');
  assert.equal(ackLane([tab('a')], statusFrom({ a: 'review' })), 'idle');
  const e = recordMove({ lane: 'review', since: 1, trail: [] }, 'idle', 'Acknowledged: nothing to do', 500, { kind: 'ack' });
  assert.deepEqual(e.override, { lane: 'idle', at: 500, kind: 'ack' });
  assert.deepEqual(e.trail, [{ at: 500, lane: 'idle', text: 'Acknowledged: nothing to do', by: 'you' }]);
  assert.equal(trackLane(e, 'idle', 'x', 600).changed, false, 'the move is not logged twice');
});

test('the AI gets your recent moves and note as context', () => {
  const now = 10 * 60000;
  assert.equal(historyContext({}, now), '');
  const ctx = historyContext({ note: 'Answered the migration question', noteAt: now - 5 * 60000,
    trail: [{ at: now - 60000, lane: 'action', text: 'agent asked' }, { at: now - 2 * 60000, lane: 'working', text: 'Handed back to agent', by: 'you' }] }, now);
  assert.match(ctx, /2 min ago: Handed back to agent \(now Agent working\)/);
  assert.match(ctx, /Their note \(5 min ago\): Answered the migration question/);
  assert.match(ctx, /only for something new since then/);
  assert.doesNotMatch(ctx, /agent asked/);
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
