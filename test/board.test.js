import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  setLanes, LANES, LANE_LABEL, stageOf, nextOf, isPlaced, canMove, moveKind, recordMove, leadTab,
  rowButtons, sortRows, cardState, searchMoves, needsYouCount, changesSince, changesLine, awayFor, forgetOld, ageLabel, awayLabel, AWAY_MS, FORGET_MS, TRAIL_MAX,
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

test('a task moves to any stage, forward or back, in one step', () => {
  assert.equal(canMove('build', 'review'), true);
  assert.equal(canMove('build', 'ship'), true, 'skipping stages is fine');
  assert.equal(canMove('plan', 'done'), true, 'straight to Done');
  assert.equal(canMove('test', 'plan'), true, 'back to any earlier stage');
  assert.equal(canMove('done', 'plan'), true, 'from Done to any stage');
  assert.equal(canMove('build', 'build'), false, 'not to where it is');
  assert.equal(canMove('build', 'gone'), false, 'not to a stage that doesn’t exist');
  assert.deepEqual([moveKind('build', 'ship'), moveKind('test', 'build'), moveKind('plan', 'done'), moveKind('done', 'ship'), moveKind('plan', 'plan')], ['next', 'back', 'next', 'back', null]);
});

test('moves go on the trail as yours', () => {
  const e = recordMove({ trail: [] }, 'review', 'Moved to Review', 500);
  assert.deepEqual([e.stage, e.placed, e.since], ['review', true, 500]);
  assert.deepEqual(e.trail, [{ at: 500, lane: 'review', text: 'Moved to Review', by: 'you' }]);
});

test('the row’s main button is Watch; the stage’s own buttons follow', () => {
  assert.deepEqual(rowButtons('build'), [{ label: 'Watch', action: 'watch', on: false }]);
  assert.deepEqual(rowButtons('build', { watching: true })[0], { label: 'Watch', action: 'watch', on: true });
  assert.deepEqual(rowButtons('ship').map(b => [b.label, b.action, b.to]), [['Watch', 'watch', undefined], ['Merge', 'openNext', 'done']]);
  assert.deepEqual(rowButtons('done'), [{ label: 'Save & close', action: 'saveClose' }]);
});

test('custom stages drive the board', () => {
  setLanes(PRESETS.pr.lanes);
  assert.deepEqual(LANES, ['draft', 'checks', 'review', 'merge']);
  assert.equal(canMove('draft', 'merge'), true);
  assert.equal(nextOf('checks'), 'review');
  assert.equal(stageOf({ stage: 'build' }), 'draft', 'a stage from the old setup falls back to the first');
});

test('the lead tab is the most recently used tab', () => {
  const tabs = [tab('a', 5), tab('b', 9), tab('c', 7)];
  assert.equal(leadTab(tabs).url, 'b');
  assert.equal(leadTab([]), null);
});

test('what changed while you were away, one line per task', () => {
  const entries = {
    Docs: { trail: [{ at: 50, lane: 'build', text: '' }, { at: 150, lane: 'test', v: 'ready', text: 'preview live' }] },
    Pay: { trail: [{ at: 120, lane: 'build', v: 'needs_you', text: 'asks' }] },
    Notes: { trail: [{ at: 130, lane: 'done', text: 'Moved', by: 'you' }] },
  };
  const c = changesSince(entries, 100);
  assert.deepEqual(c.map(x => x.name), ['Pay', 'Notes', 'Docs']);
  assert.equal(changesLine(c), 'Notes is done.', 'old AI verdicts on the trail are not news');
  assert.equal(changesLine(changesSince({ Docs: { trail: [{ at: 150, lane: 'test', text: 'Moved', by: 'you' }] }, Notes: { trail: [{ at: 130, lane: 'done', text: 'Moved', by: 'you' }] } }, 100)), 'Notes is done and Docs moved to Test.');
  assert.equal(changesLine([]), 'Nothing changed while you were away.');
});

test('rows sort oldest waiting first', () => {
  assert.deepEqual(sortRows([{ name: 'b', since: 5 }, { name: 'a', since: 1 }, { name: 'c', since: 5 }]).map(r => r.name), ['a', 'b', 'c']);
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

test('cardState: green for unseen results, then purple for working agents, then blue for watching', () => {
  assert.equal(cardState([], []), '');
  assert.equal(cardState([{ state: 'on' }], []), 'watch');
  assert.equal(cardState([{ state: 'on' }], [{ status: 'running' }]), 'agent');
  assert.equal(cardState([], [{ status: 'starting' }]), 'agent');
  assert.equal(cardState([{ state: 'on' }], [{ status: 'running' }, { status: 'done', seen: false }]), 'done');
  assert.equal(cardState([{ state: 'met' }], [{ status: 'running' }]), 'done');
  assert.equal(cardState([{ state: 'met', seen: true }], [{ status: 'done', seen: true }]), '');
  assert.equal(cardState([{ state: 'failed' }], [{ status: 'failed' }]), '');
  assert.equal(cardState([{ state: 'met' }], [{ status: 'needs_you' }, { status: 'done' }]), 'ask', 'a question comes first');
});

test('needsYouCount: 0 for no cards or nothing pending', () => {
  assert.equal(needsYouCount([]), 0);
  assert.equal(needsYouCount(), 0);
  assert.equal(needsYouCount([{ watchers: [{ state: 'on' }], runs: [{ status: 'running' }] }, { watchers: [], runs: [] }, {}]), 0);
});

test('needsYouCount: each case counts a card', () => {
  assert.equal(needsYouCount([{ watchers: [], runs: [{ status: 'needs_you' }] }]), 1);
  assert.equal(needsYouCount([{ watchers: [{ state: 'met' }], runs: [] }]), 1);
  assert.equal(needsYouCount([{ watchers: [], runs: [{ status: 'done', seen: false }] }]), 1);
  assert.equal(needsYouCount([{ runs: [{ status: 'needs_you' }] }, { watchers: [{ state: 'met' }] }, { runs: [{ status: 'done' }] }]), 3);
});

test('needsYouCount: a card with several items counts once', () => {
  assert.equal(needsYouCount([{
    watchers: [{ state: 'met' }, { state: 'met' }],
    runs: [{ status: 'needs_you' }, { status: 'needs_you' }, { status: 'done' }],
  }]), 1);
});

test('needsYouCount: seen items do not count', () => {
  assert.equal(needsYouCount([{ watchers: [{ state: 'met', seen: true }], runs: [{ status: 'done', seen: true }] }]), 0);
  assert.equal(needsYouCount([
    { watchers: [{ state: 'met', seen: true }], runs: [{ status: 'done', seen: true }] },
    { watchers: [], runs: [{ status: 'done', seen: true }, { status: 'needs_you' }] },
  ]), 1);
});

test('searchMoves: a stage at the end of a search moves the task there', () => {
  const stages = [{ id: 'build', label: 'Build' }, { id: 'test', label: 'Test' }, { id: 'done', label: 'Done' }];
  const tasks = [{ id: 1, name: 'Webhook retries', stage: 'build' }, { id: 2, name: 'Flaky checkout test', stage: 'build' }, { id: 3, name: 'Saved cards', stage: 'test' }];
  assert.deepEqual(searchMoves('webhook test', tasks, stages), { stage: 'test', moves: [{ id: 1, name: 'Webhook retries', to: 'test', label: 'Test' }] });
  assert.deepEqual(searchMoves('WEB te', tasks, stages).moves.map(m => m.to), ['test']);
  // The words are a task's own name: no stage was meant.
  assert.equal(searchMoves('checkout test', tasks, stages).stage, '');
  // Already there: nothing to move.
  assert.deepEqual(searchMoves('saved test', tasks, stages).moves, []);
  assert.deepEqual(searchMoves('webhook', tasks, stages).moves.map(m => m.to), ['test', 'done']);
  assert.deepEqual(searchMoves('', tasks, stages).moves, []);
  assert.deepEqual(searchMoves('nothing here', tasks, stages).moves, []);
});
