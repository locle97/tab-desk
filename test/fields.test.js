import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseFields, factsLine, fieldsBlock, foundAny, fieldPlanFor, PRESETS, presetRule,
} from '../src/lib/fields.js';
import { normalizeSettings, pickInstructions, compilePattern } from '../src/lib/ai-core.js';

test('parseFields reads selectors, attributes, lists and labels, and reports bad lines', () => {
  const { fields, errors } = parseFields(`# comment
viewer: meta[name="user-login"] @content
state: .State, [class*="StateLabel"]
reviewers[]: .reviewer .name
status: label: Status

bad line
url: .x
state: .again
x: div[
`);
  assert.deepEqual(fields, [
    { name: 'viewer', list: false, kind: 'css', selector: 'meta[name="user-login"]', attr: 'content' },
    { name: 'state', list: false, kind: 'css', selector: '.State, [class*="StateLabel"]' },
    { name: 'reviewers', list: true, kind: 'css', selector: '.reviewer .name' },
    { name: 'status', list: false, kind: 'label', label: 'Status' },
  ]);
  assert.deepEqual(errors.map(e => e.line), [7, 8, 9, 10]);
  assert.match(errors[1].message, /always available/);
  assert.match(errors[2].message, /twice/);
  assert.match(errors[3].message, /valid CSS/);
});

test('factsLine and fieldsBlock list what was found; foundAny ignores built-ins', () => {
  const { fields } = parseFields('viewer: meta @content\nstate: .s\nchecks[]: .c\nnote: .n');
  const v = { viewer: 'me', state: 'Open', checks: ['ci failed', 'lint ok'], note: '' };
  assert.equal(factsLine(fields, v), 'state: Open · checks: ci failed, lint ok');
  assert.equal(fieldsBlock(fields, v), 'viewer: me\nstate: Open\nchecks: ci failed, lint ok\nnote: (not found)');
  assert.equal(foundAny(fields, v), true);
  assert.equal(foundAny(fields, { viewer: '', state: '', checks: [], note: '' }), false);
});

test('rules can have page fields without instructions; instructions come from rules that have them', () => {
  const s = normalizeSettings({
    general: 'G',
    rules: [
      { pattern: 'github.com/*/*/pull/*', fields: 'state: .State', statusRules: 'done when state is merged' },
      { pattern: 'github.com', instructions: 'Site' },
      { pattern: 'example.com', statusRules: 'done otherwise' }, // status rules are gone: nothing left, dropped
    ],
  });
  assert.equal(s.rules.length, 2);
  assert.deepEqual(s.rules[0], { pattern: 'github.com/*/*/pull/*', instructions: '', fields: 'state: .State' }, 'old status rules are dropped');
  assert.equal(s.presets, true);
  assert.equal(pickInstructions(s, null, 'https://github.com/a/b/pull/1').text, 'Site');
});

test('fieldPlanFor: your rule with fields wins, else a preset, unless presets are off', () => {
  const pr = 'https://github.com/a/b/pull/12/checks';
  const run = 'https://github.com/a/b/actions/runs/99/job/1';
  let s = normalizeSettings({});
  assert.equal(fieldPlanFor(s, pr).preset, 'github-pr');
  assert.equal(fieldPlanFor(s, 'https://github.com/a/b/pull/12').preset, 'github-pr');
  assert.equal(fieldPlanFor(s, run).preset, 'github-actions-run');
  assert.equal(fieldPlanFor(s, 'https://github.com/a/b/pulls'), null);
  assert.equal(fieldPlanFor(s, 'https://example.com/'), null);
  s = normalizeSettings({ rules: [{ pattern: 'github.com/**', fields: 'x: .x', statusRules: 'done otherwise' }] });
  assert.equal(fieldPlanFor(s, pr).source, 'rule');
  s = normalizeSettings({ presets: false });
  assert.equal(fieldPlanFor(s, pr), null);
});

test('presets parse cleanly and their patterns are valid', () => {
  for (const p of PRESETS) {
    assert.deepEqual(parseFields(p.fields).errors, [], p.id);
    assert.equal(p.statusRules, undefined, p.id);
    assert.ok(compilePattern(presetRule(p).pattern), p.id);
  }
});

