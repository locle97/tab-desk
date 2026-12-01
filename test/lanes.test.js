import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_LANES, PRESETS, cleanLanes, slug, isDefaultLanes, lanesSig, parkedLane, fillTemplate, safeLink } from '../src/lib/lanes.js';
import {
  setLanes, LANES, LANE_LABEL, MOVES, groupLane, ackLane, laneOfStatus, rowButtons, actionLabel, isYouLane,
} from '../src/lib/board.js';
import { STATUS_ORDER, STATUSES, STATUS_SIG, baseTabPrompt, DEFAULT_TAB_INSTRUCTIONS, INSTRUCTION_TEMPLATE, normalizeStatus, statusRank, INSIGHT_SCHEMA } from '../src/lib/ai-core.js';
import { parseStatusRules } from '../src/lib/fields.js';

const tab = url => ({ url });
const statusFrom = map => t => map[t.url] ?? null;
afterEach(() => setLanes(DEFAULT_LANES));

test('every preset is a valid lane setup', () => {
  for (const [k, p] of Object.entries(PRESETS)) assert.deepEqual(cleanLanes(p.lanes), p.lanes, k);
});

test('lane ids come from names, unique and never a reserved word', () => {
  assert.equal(slug('Fix my PR'), 'fix-my-pr');
  assert.equal(slug('Fix my PR', ['fix-my-pr']), 'fix-my-pr-2');
  assert.equal(slug('Done'), 'done-lane');
  assert.equal(slug('!!!'), 'lane');
});

test('cleanLanes keeps what is valid and drops what points nowhere', () => {
  const out = cleanLanes([
    { label: 'Blocked', color: 'neon', who: 'boss', hint: 'x', buttons: [{ label: 'Go', action: 'move', to: 'gone' }, { label: 'Docs', action: 'link', arg: 'https://x.dev/{title}' }], moves: [{ label: 'Later', to: 'snooze' }, { label: 'Self', to: 'blocked' }] },
    { id: 'blocked', label: 'Dup id' },
    { label: '' },
  ]);
  assert.deepEqual(out.map(l => l.id), ['blocked', 'dup-id']);
  assert.equal(out[0].color, 'grey');
  assert.equal(out[0].who, 'you');
  assert.deepEqual(out[0].buttons, [{ label: 'Docs', action: 'link', arg: 'https://x.dev/{title}' }]);
  assert.deepEqual(out[0].moves, [{ label: 'Later', to: 'snooze' }]);
  assert.deepEqual(out[1].buttons, [{ label: 'Open', action: 'open' }]);
  assert.equal(cleanLanes([]), DEFAULT_LANES);
  assert.equal(cleanLanes('nope'), DEFAULT_LANES);
});

test('the default lanes leave the prompt and saved summaries as they were', () => {
  assert.equal(isDefaultLanes(DEFAULT_LANES), true);
  assert.equal(lanesSig(DEFAULT_LANES), '');
  assert.equal(STATUS_SIG, '');
  assert.deepEqual(STATUS_ORDER, ['action', 'review', 'test', 'working', 'idle', 'info']);
  assert.match(DEFAULT_TAB_INSTRUCTIONS, /A merged or closed pull request is Idle/);
  assert.match(baseTabPrompt(), /only choose Need action, Need review or Need test for something new/);
});

test('custom lanes become the statuses, the prompt and the board', () => {
  setLanes(PRESETS.pr.lanes);
  assert.deepEqual(STATUS_ORDER, ['fix-my-pr', 'review-requested', 'ready-to-merge', 'waiting', 'merged', 'info']);
  assert.notEqual(STATUS_SIG, '');
  assert.deepEqual(INSIGHT_SCHEMA.properties.status.enum, [...STATUS_ORDER, 'unknown']);
  const p = baseTabPrompt();
  assert.match(p, /"review-requested" \(Review requested\): A pull request where my review is requested\./);
  assert.match(p, /only choose Fix my PR, Review requested or Ready to merge for something new/);
  assert.doesNotMatch(p, /Need test/);
  assert.match(DEFAULT_TAB_INSTRUCTIONS, /- Merged: Merged or closed\./);
  assert.doesNotMatch(DEFAULT_TAB_INSTRUCTIONS, /Need action/);
  assert.match(INSTRUCTION_TEMPLATE, /- Waiting on CI or others when …/);
  // "waiting" is a lane here, not the old name for Working.
  assert.equal(normalizeStatus('waiting'), 'waiting');
  assert.equal(normalizeStatus('action'), null);
  assert.equal(statusRank(null), 3.5);
  assert.deepEqual(LANES, ['fix-my-pr', 'review-requested', 'ready-to-merge', 'waiting', 'merged']);
  assert.equal(LANE_LABEL.done, 'Done');
  assert.deepEqual(MOVES['fix-my-pr'], [['Pushed a fix', 'waiting']]);
  assert.equal(isYouLane('ready-to-merge'), true);
  assert.equal(isYouLane('waiting'), false);
});

test('groups follow custom lanes; unknown statuses park, Acknowledge goes to a running lane', () => {
  setLanes(PRESETS.pr.lanes);
  const tabs = [tab('a'), tab('b')];
  assert.equal(groupLane(tabs, statusFrom({ a: 'waiting', b: 'review-requested' })).lane, 'review-requested');
  assert.equal(laneOfStatus('info'), 'merged');
  assert.equal(laneOfStatus('action'), 'merged', 'a status from a lane you removed parks');
  assert.equal(ackLane(tabs, statusFrom({ a: 'waiting', b: 'review-requested' })), 'waiting');
  assert.equal(ackLane(tabs, statusFrom({ a: 'fix-my-pr' })), 'merged');
  // A lane you set that no longer exists is forgotten.
  const r = groupLane(tabs, statusFrom({ a: 'waiting' }), { override: { lane: 'review', at: 1 } }, 5, () => 0);
  assert.deepEqual([r.lane, r.manual, r.expired], ['waiting', false, true]);
  setLanes([{ id: 'only', label: 'Only', who: 'you', hint: '' }]);
  assert.equal(laneOfStatus(null), 'only', 'with no parked lane, the last lane takes the rest');
  assert.equal(parkedLane(cleanLanes([{ label: 'A', who: 'you' }, { label: 'B', who: 'agent' }])), 'b');
});

test('row buttons come from the lane; an unlabeled switch button reads the summary', () => {
  assert.equal(actionLabel('action', 'CI failed'), 'Fix');
  setLanes(PRESETS.pr.lanes);
  assert.deepEqual(rowButtons('ready-to-merge'), [{ label: 'Merge', action: 'openMove', to: 'done' }]);
  assert.deepEqual(rowButtons('merged'), [{ label: 'Copy link', action: 'copy', arg: '{url}' }]);
  assert.deepEqual(rowButtons('done'), [{ label: 'Save & close', action: 'saveClose' }]);
  setLanes([{ label: 'Inbox', who: 'you', buttons: [{ label: '', action: 'open' }, { label: 'Search', action: 'link', arg: 'https://s.dev/?q={title}' }] }]);
  assert.deepEqual(rowButtons('inbox', 'Asks: deploy?').map(b => b.label), ['Answer', 'Search']);
});

test('button links and text fill in tab values', () => {
  const vars = { url: 'https://github.com/o/r/pull/4', title: 'Fix a & b', group: 'Pay', summary: 's' };
  assert.equal(fillTemplate('{url}', vars, { link: true }), 'https://github.com/o/r/pull/4');
  assert.equal(fillTemplate('https://s.dev/?q={title}&g={group}', vars, { link: true }), 'https://s.dev/?q=Fix%20a%20%26%20b&g=Pay');
  assert.equal(fillTemplate('{group}: {url} {nope}', vars), 'Pay: https://github.com/o/r/pull/4 {nope}');
  assert.equal(safeLink('javascript:alert(1)'), null);
  assert.equal(safeLink(' https://x.dev/a '), 'https://x.dev/a');
});

test('status rules can name your lanes; default names of removed lanes let the AI decide', () => {
  setLanes(PRESETS.pr.lanes);
  const { rules, errors } = parseStatusRules('review requested when requested has me\nneed review when state is open\nmerged when state is merged');
  assert.deepEqual(errors, []);
  assert.deepEqual(rules.map(r => r.status), ['review-requested', 'unknown', 'merged']);
  assert.equal(STATUSES.info.label, 'Reference');
});
