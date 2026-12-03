import { test } from 'node:test';
import assert from 'node:assert/strict';
import { watchPrompt, stagePrompt } from '../src/lib/stage-ai.js';
import { normalizeSettings } from '../src/lib/ai-core.js';

test('prompts: a GitHub pull request tab is read from the page like any other tab', () => {
  const pages = [{ title: 'Fix login', url: 'https://github.com/acme/web/pull/42', text: 'All checks have passed', rule: { pattern: 'github.com/*/*/pull/*', instructions: '', watch: 'Ignore codecov.' } }];
  for (const { system, user } of [watchPrompt({ name: 'Login', guide: 'all checks pass', pages }), stagePrompt({ name: 'Login', stage: { label: 'Review', who: 'you', exit: 'Approved.' }, next: 'Test', pages })]) {
    assert.match(user, /<page>\nAll checks have passed\n<\/page>/);
    assert.match(user, /When watching or checking this page: Ignore codecov\./);
    assert.doesNotMatch(user + system, /<github>|gh CLI/);
  }
});

test('settings: the old "read GitHub with gh when watching" switch is dropped', () => {
  assert.equal('ghCli' in normalizeSettings({}), false);
  assert.equal('ghCli' in normalizeSettings({ ghCli: true }), false);
});
