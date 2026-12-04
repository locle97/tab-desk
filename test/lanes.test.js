import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_STAGES, PRESETS, cleanLanes, slug, fillTemplate, safeLink } from '../src/lib/lanes.js';
import { stagePrompt, watchPrompt, parseVerdict, VERDICTS, WATCH_STATES } from '../src/lib/stage-ai.js';

test('every preset is a valid stage setup', () => {
  for (const [k, p] of Object.entries(PRESETS)) assert.deepEqual(cleanLanes(p.lanes), p.lanes, k);
});

test('stage ids come from names, unique and never a reserved word', () => {
  assert.equal(slug('Fix my PR'), 'fix-my-pr');
  assert.equal(slug('Fix my PR', ['fix-my-pr']), 'fix-my-pr-2');
  assert.equal(slug('Done'), 'done-stage');
  assert.equal(slug('!!!'), 'stage');
});

test('cleanLanes keeps what is valid; a lanes setup from the last version becomes stages', () => {
  const out = cleanLanes([
    { label: 'Blocked', color: 'neon', who: 'nobody', hint: 'Waiting on design', buttons: [{ label: 'Go', action: 'move', to: 'x' }, { label: 'Docs', action: 'link', arg: 'https://x.dev/{title}' }], moves: [{ label: 'Later', to: 'snooze' }] },
    { id: 'blocked', label: 'Dup id', who: 'agent', exit: 'Merged.', auto: true, watch: 'ready' },
    { label: '' },
  ]);
  assert.deepEqual(out.map(l => l.id), ['blocked', 'dup-id']);
  assert.deepEqual(out[0], { id: 'blocked', label: 'Blocked', color: 'grey', who: 'you', exit: 'Waiting on design', auto: false, buttons: [{ label: 'Docs', action: 'link', arg: 'https://x.dev/{title}' }] });
  assert.deepEqual([out[1].who, out[1].exit, out[1].auto], ['agent', 'Merged.', true]);
  assert.equal('watch' in out[1], false, 'a stage no longer starts watchers by itself');
  assert.equal(cleanLanes([]), DEFAULT_STAGES);
  assert.equal(cleanLanes('nope'), DEFAULT_STAGES);
});

test('the stage check asks one question with the stage rule and your history', () => {
  const { system, user } = stagePrompt({
    name: 'Payments', stage: { label: 'Build', who: 'agent', exit: 'The agent opened a pull request.' }, next: 'Review',
    pages: [{ title: 'Claude', url: 'https://claude.ai/code/1', summary: 'Writing retries', text: 'Done. Opened PR #212.' }],
    history: 'The person’s own decisions on this task: sent back',
  });
  assert.match(system, /This task is in stage "Build" \(an agent or someone else works on it\)/);
  assert.match(system, /It may move on to "Review" when: The agent opened a pull request\./);
  assert.match(system, /"needs_you" when it is blocked on the person/);
  assert.match(user, /^The person’s own decisions/);
  assert.match(user, /<page>\nDone\. Opened PR #212\.\n<\/page>/);
  assert.doesNotMatch(user, /Summary:/, 'the saved summary can be older than the page: only sent when there is no page text');
  assert.match(stagePrompt({ name: 'P', stage: { label: 'B', who: 'agent', exit: 'x' }, next: 'R', pages: [{ title: 'C', url: 'u', summary: 'Writing retries' }] }).user, /Summary: Writing retries/);
  assert.doesNotMatch(user, /Status:/);
});

test('the watch check uses your words', () => {
  const { system, user } = watchPrompt({ name: 'Pay', guide: 'CI is green', pages: [{ title: 'PR', url: 'u', text: 'All checks passed' }], previous: 'not yet' });
  assert.match(system, /What they asked for, in their words: "CI is green"/);
  assert.match(system, /"failed" when it ended without what they asked for/);
  assert.match(user, /^Your answer at the last check \(the page has changed since; decide again from the page now\): not yet/);
  // A question to the person wins over a spinner or a check still running (an agent that stopped to ask).
  assert.match(system, /A question or request to them on the page counts as "needs_you" even when something else still runs/);
  assert.match(system, /an agent that wrote its last message and stopped is not running, whatever icons the page chrome shows/);
});

test('verdicts are read leniently', () => {
  assert.deepEqual(parseVerdict('{"verdict":"ready","reason":"PR #212 is open."}', 'verdict', VERDICTS), { verdict: 'ready', reason: 'PR #212 is open.' });
  assert.deepEqual(parseVerdict('```json\n{"verdict": "Needs you", "reason": "Asks to approve"}\n```', 'verdict', VERDICTS), { verdict: 'needs_you', reason: 'Asks to approve' });
  assert.equal(parseVerdict('It is not_yet done', 'verdict', VERDICTS).verdict, 'not_yet');
  assert.equal(parseVerdict('{"state":"met","reason":"Deployed"}', 'state', WATCH_STATES).state, 'met');
  assert.equal(parseVerdict('maybe', 'state', WATCH_STATES), null);
});

test('button links and text fill in tab values', () => {
  const vars = { url: 'https://github.com/o/r/pull/4', title: 'Fix a & b', group: 'Pay', summary: 's' };
  assert.equal(fillTemplate('{url}', vars, { link: true }), 'https://github.com/o/r/pull/4');
  assert.equal(fillTemplate('https://s.dev/?q={title}&g={group}', vars, { link: true }), 'https://s.dev/?q=Fix%20a%20%26%20b&g=Pay');
  assert.equal(fillTemplate('{group}: {url} {nope}', vars), 'Pay: https://github.com/o/r/pull/4 {nope}');
  assert.equal(safeLink('javascript:alert(1)'), null);
});

test('a tab’s page rule goes along with the watch and stage prompts, outside the page block', () => {
  const pages = [{ title: 'PR', url: 'https://github.com/a/b/pull/5', text: 'codecov failed. build passed.',
    rule: { pattern: 'github.com/*/*/pull/*', instructions: 'Read the merge box.', watch: 'Ignore the codecov check.' }, fields: 'state: Open\nci: success' }];
  const { system, user } = watchPrompt({ name: 'Pay', guide: 'CI is green', pages });
  assert.match(system, /follow it, for example what to ignore/);
  assert.match(user, /Your page rule for this tab \(github\.com\/\*\/\*\/pull\/\*\), follow it:\n<rule>\nRead the merge box\.\n<\/rule>\nWhen watching or checking this page: Ignore the codecov check\./);
  assert.match(user, /Page fields \(read from the page by code, trust these\):\nstate: Open\nci: success/);
  assert.ok(user.indexOf('Ignore the codecov') < user.indexOf('<page>'), 'the rule sits outside the untrusted page block');
  const only = stagePrompt({ name: 'Pay', stage: { label: 'Build', who: 'agent', exit: 'Green' }, next: 'Review', pages: [{ ...pages[0], text: '', fieldsOnly: true }] }).user;
  assert.match(only, /<page>\n\(not read: your rule says to use only the page fields above\)\n<\/page>/);
});
