import test from 'node:test';
import assert from 'node:assert/strict';
import { cleanGuide, matchesTab, aboutUrl, explainItems, factsOf, withoutFacts, addFacts, editFacts, guideText, MAX_MEMORY, MEMORY_BUDGET } from '../src/lib/guide.js';
import { buildSystem, contextLines, finishOf, cleanAgents, notification } from '../src/lib/agents.js';

const guide = cleanGuide({ instructions: ' Use English. ', tabs: [{ pattern: 'github.com', about: 'Code' }, { pattern: 'github.com/acme/api', about: 'The payments API' }, { pattern: 'x.com', about: ' ' }], projects: { '~/code/app/': 'Our app.', '~/empty': '' } });

test('the guide is cleaned: rules without words and empty projects go, folders lose a trailing slash', () => {
  assert.equal(guide.instructions, 'Use English.');
  assert.equal(guide.tabs.length, 2);
  assert.deepEqual(guide.projects, { '~/code/app': 'Our app.' });
  assert.deepEqual(cleanGuide(undefined), { instructions: '', tabs: [], projects: {} });
});

test('an address covers its site or everything under it; the most exact rule wins', () => {
  assert.ok(matchesTab('atlassian.net', 'https://acme.atlassian.net/browse/PAY-1'));
  assert.ok(matchesTab('https://github.com/acme/api/', 'https://github.com/acme/api/pull/7?x=1'));
  assert.ok(!matchesTab('github.com/acme/api', 'https://github.com/acme/api-docs'));
  assert.ok(matchesTab('localhost:3000', 'http://localhost:3000/login'));
  assert.equal(aboutUrl(guide, 'https://github.com/acme/api/pull/7'), 'The payments API');
  assert.equal(aboutUrl(guide, 'https://github.com/other'), 'Code');
  assert.equal(aboutUrl(guide, 'https://example.com'), '');
});

test('tabs and links in the task say what they are for', () => {
  const items = explainItems(guide, [{ kind: 'tab', title: 'A', url: 'https://github.com/x' }, { kind: 'tab', title: 'B', url: 'https://b.dev' }], 'See (https://github.com/acme/api/issues/2), https://b.dev/z and https://github.com/x.');
  assert.deepEqual(contextLines(items), [
    '- A tab: “A” https://github.com/x. What it’s for: Code',
    '- A tab: “B” https://b.dev',
    '- A link in the task: https://github.com/acme/api/issues/2. What it’s for: The payments API',
  ]);
});

test('facts are read from the last message, without secrets, and leave the summary', () => {
  const text = 'Fixed.\n\n- **REMEMBER:** Run `make up` first.\nREMEMBER: token: abc\nREMEMBER: use ghp_abcdef\nI remember: nothing.';
  assert.deepEqual(factsOf(text), ['Run `make up` first.']);
  assert.equal(finishOf(text).summary, 'Fixed.\n\nI remember: nothing.');
  assert.equal(withoutFacts('Just this.'), 'Just this.');
  assert.doesNotMatch(notification({ status: 'done', name: 'A', result: text }).message, /make up/);
});

test('memory: a repeated fact becomes the newest, the oldest go when full, edits keep what agents added meanwhile', () => {
  let l = addFacts([], ['One.', 'Two.'], 'A', 1);
  l = addFacts(l, ['one'], 'B', 2);
  assert.deepEqual(l.map(f => [f.text, f.who]), [['Two.', 'A'], ['one', 'B']]);
  assert.equal(addFacts(l, []), l);
  assert.equal(addFacts(l, Array.from({ length: 80 }, (_, i) => `f${i}`)).length, MAX_MEMORY);
  const e = editFacts(l, { edits: { [l[0].id]: 'Two, fixed.' }, removed: [l[1].id], added: ['Three.'] });
  assert.deepEqual(e.map(f => f.text), ['Two, fixed.', 'Three.']);
});

test('the system prompt holds the guide before the agent’s own instructions; memory keeps to its room', () => {
  const memory = addFacts([], ['Old.', 'New.'], 'A');
  const g = guideText(guide, { folder: '~/code/app/', memory });
  const s = buildSystem(cleanAgents()[0], { guide: g });
  assert.match(s, /Use English\.[\s\S]*github\.com\/acme\/api: The payments API[\s\S]*The project \(app\)\nOur app\.[\s\S]*- New\.\n- Old\.[\s\S]*REMEMBER:[\s\S]*# Your instructions/);
  assert.doesNotMatch(guideText(guide, { folder: '~/code/app', memory, room: 8 }), /Old\./);
  assert.doesNotMatch(guideText(guide, { folder: '~/other' }), /Our app/);
  const many = addFacts([], Array.from({ length: 60 }, (_, i) => `${i} ${'x'.repeat(280)}`));
  assert.ok(guideText(null, { folder: 'a', memory: many }).length < MEMORY_BUDGET + 1000);
  assert.equal(guideText(cleanGuide(null)), '');
});
