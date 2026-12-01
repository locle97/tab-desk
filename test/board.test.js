import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  setLanes, LANES, LANE_LABEL, stageOf, nextOf, isPlaced, canMove, moveKind, recordMove, verdictFor, trackVerdict, leadTab, autoLabel,
  rowButtons, sortRows, changesSince, changesLine, needsNote, awayFor, forgetOld, ageLabel, awayLabel, AWAY_MS, NOTE_ASK_MS, FORGET_MS, TRAIL_MAX, historyContext,
} from '../src/lib/board.js';
import { DEFAULT_STAGES, PRESETS } from '../src/lib/lanes.js';

const tab = (url, lastAccessed = 0) => ({ url, lastAccessed });
afterEach(() => setLanes(null));

test('the default stages are a software task, ending in Done', () => {
  assert.deepEqual(LANES, ['plan', 'build', 'review', 'test', 'ship']);
  assert.equal(nextOf('plan'), 'build');
  assert.equal(nextOf('ship'), 'done');
  assert.equal(nextOf('done'), null);
  assert.equal(LANE_LABEL.done, 'Done');
});

test('a new task starts in the first stage; a saved stage that no longer exists falls back to it', () => {
  assert.equal(stageOf({}), 'plan');
  assert.equal(stageOf({ stage: 'review' }), 'review');
  assert.equal(stageOf({ stage: 'gone' }), 'plan');
  assert.equal(stageOf({ stage: 'done' }), 'done');
  assert.equal(isPlaced({}), false);
  assert.equal(isPlaced({ stage: 'gone', placed: true }), false);
});

test('a task moves one stage forward, or back to any earlier stage, never jumping ahead', () => {
  assert.equal(canMove('build', 'review'), true);
  assert.equal(canMove('build', 'test'), false, 'no skipping Review');
  assert.equal(canMove('build', 'done'), false);
  assert.equal(canMove('ship', 'done'), true);
  assert.equal(canMove('test', 'plan'), true, 'back to any earlier stage');
  assert.equal(canMove('done', 'ship'), true);
  assert.equal(canMove('done', 'plan'), false);
  assert.equal(canMove('build', 'build'), false);
  assert.equal(canMove('plan', 'test', false), true, 'a task nobody placed yet can go anywhere');
  assert.deepEqual([moveKind('build', 'review'), moveKind('test', 'build'), moveKind('plan', 'test', false), moveKind('plan', 'test')], ['next', 'back', 'place', null]);
});

test('moves go on the trail as yours; verdicts only count for the stage they were given in', () => {
  const e = recordMove({ trail: [] }, 'review', 'Ready: PR opened', 500);
  assert.deepEqual([e.stage, e.placed, e.since], ['review', true, 500]);
  assert.deepEqual(e.trail, [{ at: 500, lane: 'review', text: 'Ready: PR opened', by: 'you' }]);
  assert.equal(recordMove({}, 'test', 'x', 1, { by: 'auto' }).trail[0].by, 'auto');
  assert.equal(verdictFor(e, { stage: 'build', verdict: 'ready' }), null);
  assert.equal(verdictFor(e, { stage: 'review', verdict: 'ready' }).verdict, 'ready');
  let t = trackVerdict(e, { stage: 'review', verdict: 'needs_you', reason: 'Asks to rebase' }, 600);
  assert.equal(t.changed, true);
  assert.deepEqual(t.entry.trail.at(-1), { at: 600, lane: 'review', v: 'needs_you', text: 'Asks to rebase' });
  t = trackVerdict(t.entry, { stage: 'review', verdict: 'needs_you', reason: 'still' }, 700);
  assert.equal(t.changed, false, 'the same verdict is noted once');
  const nt = trackVerdict(e, { stage: 'review', verdict: 'not_yet', reason: 'running' }, 800);
  assert.equal(nt.entry.trail.length, 1, 'not yet is not news');
});

test('the row button moves to the next stage, or opens the tab when it needs you', () => {
  assert.deepEqual(rowButtons('build'), [{ label: 'Watch', action: 'watch', on: false }]);
  assert.deepEqual(rowButtons('build', null, '', { watching: true })[0], { label: 'Watch', action: 'watch', on: true });
  assert.deepEqual(rowButtons('build', null, '', { canWatch: false }), [{ label: 'Open', action: 'open' }], 'without AI: switch to the tab');
  assert.deepEqual(rowButtons('build', { verdict: 'needs_you', reason: 'Claude asks: keep the old email?' })[1], { label: 'Answer', action: 'open' });
  assert.equal(rowButtons('build', { verdict: 'needs_you', reason: 'x', ack: true }).length, 1, 'acknowledged: only Watch');
  assert.ok(!rowButtons('build', { verdict: 'ready' }).some(b => b.action === 'next'), 'no move button: drag to move');
  assert.deepEqual(rowButtons('ship').map(b => [b.label, b.action, b.to]), [['Watch', 'watch', undefined], ['Merge', 'openNext', 'done']]);
  assert.deepEqual(rowButtons('done'), [{ label: 'Save & close', action: 'saveClose' }]);
  assert.equal(autoLabel('CI failed on 2 tests'), 'Fix');
});

test('custom stages drive the board', () => {
  setLanes(PRESETS.pr.lanes);
  assert.deepEqual(LANES, ['draft', 'checks', 'review', 'merge']);
  assert.equal(canMove('draft', 'review'), false);
  assert.equal(nextOf('checks'), 'review');
  assert.equal(stageOf({ stage: 'build' }), 'draft', 'a stage from the old setup falls back to the first');
});

test('the lead tab is the most recent tab that needs action, else the most recent tab', () => {
  const tabs = [tab('a', 5), tab('b', 9), tab('c', 7)];
  assert.equal(leadTab(tabs, t => ({ a: 'action', c: 'action' })[t.url] || null).url, 'c');
  assert.equal(leadTab(tabs, () => 'working').url, 'b');
  assert.equal(leadTab([], () => null), null);
});

test('the AI gets your recent moves and note as context', () => {
  const now = 10 * 60000;
  assert.equal(historyContext({}, now), '');
  const ctx = historyContext({ note: 'Asked for retries', noteAt: now - 5 * 60000,
    trail: [{ at: now - 60000, lane: 'build', v: 'needs_you', text: 'asks' }, { at: now - 2 * 60000, lane: 'build', text: 'Sent back to Build', by: 'you' }] }, now);
  assert.match(ctx, /2 min ago: Sent back to Build \(now in Build\)/);
  assert.match(ctx, /Their note \(5 min ago\): Asked for retries/);
  assert.doesNotMatch(ctx, /asks/);
});

test('what changed while you were away, one line per task', () => {
  const entries = {
    Docs: { trail: [{ at: 50, lane: 'build', text: '' }, { at: 150, lane: 'test', v: 'ready', text: 'preview live' }] },
    Pay: { trail: [{ at: 120, lane: 'build', v: 'needs_you', text: 'asks' }] },
    Notes: { trail: [{ at: 130, lane: 'done', text: 'Moved', by: 'you' }] },
  };
  const c = changesSince(entries, 100);
  assert.deepEqual(c.map(x => x.name), ['Pay', 'Notes', 'Docs']);
  assert.equal(changesLine(c), 'Pay needs you, Notes is done and Docs is ready for Ship.');
  assert.equal(changesLine([]), 'Nothing changed while you were away.');
});

test('rows sort oldest waiting first', () => {
  assert.deepEqual(sortRows([{ name: 'b', since: 5 }, { name: 'a', since: 1 }, { name: 'c', since: 5 }]).map(r => r.name), ['a', 'b', 'c']);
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
