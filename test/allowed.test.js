import test from 'node:test';
import assert from 'node:assert/strict';
import { addAllowed, askWords, ruleFor, rulesOf, serverName } from '../src/lib/allowed.js';
import { askOf, chipText, doingOf, groupChipShort, mergeState, notification, runsOfGroup, waitsForYou } from '../src/lib/agents.js';
import { cardState, cardNeedsYou } from '../src/lib/board.js';
import { badgeState, nextTarget } from '../src/lib/badge.js';

const jira = { id: 'q1', tool: 'mcp__claude_ai_Jira__search_issues', name: 'Search Issues', server: 'claude.ai Jira', args: [['query', 'discount']], rules: ['mcp__claude_ai_Jira__search_issues'], serverRule: 'mcp__claude_ai_Jira' };
const cmd = (c, ...rules) => ({ id: 'q2', tool: 'Bash', name: 'Bash', server: '', cmd: c, rules, serverRule: '' });

test('a permission question in words', () => {
  const j = askWords(jira, 'Investigator');
  assert.equal(j.title, 'Investigator wants to use Jira');
  assert.equal(j.what, 'Search issues');
  assert.equal(j.all, 'Always allow everything in Jira, not only “search issues”');
  assert.equal(j.line, 'Search issues, query: discount');
  assert.equal(askWords(cmd('npm test -- a', 'Bash(npm test *)')).scope, '“Always allow” covers commands that start with npm test.');
  assert.equal(askWords(cmd('node -p "f(1)"', 'Bash(node -p "f\\(1\\)")')).scope, '“Always allow” covers exactly node -p "f(1)".');
  assert.equal(askWords(cmd('npm test && rm x', 'Bash(npm test *)', 'Bash(rm x *)')).scope, '“Always allow” covers commands that start with npm test or rm x.');
  const once = askWords(cmd('echo $(date)'));
  assert.equal(once.always, false);
  assert.match(once.scope, /only be allowed once/);
  assert.deepEqual(['claude.ai Atlassian', 'plugin:figma:figma', 'jira', 'my_mcp-server'].map(serverName), ['Atlassian', 'Figma', 'Jira', 'My server']);
});

test('the list of what you always allow', () => {
  let list = addAllowed([], ruleFor(jira, { now: 1 }));
  list = addAllowed(list, ruleFor(cmd('npm test', 'Bash(npm test *)'), { now: 2 }));
  list = addAllowed(list, ruleFor(jira, { wide: true, now: 3 }));
  list = addAllowed(list, ruleFor(jira, { now: 4 }));
  assert.deepEqual(list.map(x => x.label), ['Commands that start with npm test', 'Everything in Jira', 'Jira: search issues'], 'once each, the newest last');
  assert.deepEqual(rulesOf(list), ['Bash(npm test *)', 'mcp__claude_ai_Jira', 'mcp__claude_ai_Jira__search_issues']);
  assert.equal(ruleFor(cmd('echo $(date)')), null);
  assert.equal(addAllowed(list, null), list);
});

test('an agent that waits for your OK is first and orange everywhere, until it goes on', () => {
  const r = { id: 'r1', name: 'Investigator', group: 'Checkout', status: 'running', steps: [], asks: [jira], created: 1 }, other = { id: 'r2', group: 'Checkout', status: 'running', steps: [], created: 9 };
  assert.equal(askOf(r), jira);
  assert.equal(askOf({ ...r, status: 'done' }), null);
  const list = runsOfGroup([other, r], 'Checkout');
  assert.equal(list[0], r);
  assert.equal(groupChipShort(list), 'Needs your OK');
  assert.match(chipText(r), /needs your OK/);
  assert.equal(doingOf(r), 'Waiting for your OK');
  assert.equal(cardState([], list), 'ask');
  assert.equal(cardNeedsYou([], list), true);
  assert.equal(badgeState([{ group: 'Checkout', runs: list }]).title, 'Checkout: agent needs you');
  assert.equal(nextTarget({ group: 'Checkout', runs: list }), 'agent=r1');
  assert.deepEqual(notification(r), { title: 'Investigator needs your OK · Checkout', message: 'Search issues, query: discount' });
  assert.equal(waitsForYou(mergeState(r, { status: 'running' })), false);
});
