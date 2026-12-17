import test from 'node:test';
import assert from 'node:assert/strict';
import { updateBadge, countFromStorage, BADGE_COLOR } from '../src/lib/badge.js';

function fakeChrome(store) {
  const badge = { text: null, color: null };
  globalThis.chrome = {
    storage: { local: { get: async () => ({ ...store }) } },
    action: { setBadgeText: async ({ text }) => { badge.text = text; }, setBadgeBackgroundColor: async ({ color }) => { badge.color = color; } },
  };
  return badge;
}

test('countFromStorage groups by card', () => {
  assert.equal(countFromStorage([{ group: 'A', state: 'met' }], [{ group: 'A', status: 'needs_you' }, { group: 'B', status: 'done' }]), 2);
});

test('badge goes 0 -> 1 -> 0', async () => {
  const store = { watchers: [], agentRuns: [] };
  const badge = fakeChrome(store);
  assert.equal(await updateBadge(), 0);
  assert.equal(badge.text, '');
  assert.equal(badge.color, BADGE_COLOR);
  store.agentRuns = [{ id: 'r1', group: 'A', status: 'needs_you' }];
  assert.equal(await updateBadge(), 1);
  assert.equal(badge.text, '1');
  store.agentRuns = [{ id: 'r1', group: 'A', status: 'running' }];
  assert.equal(await updateBadge(), 0);
  assert.equal(badge.text, '');
  store.watchers = [{ id: 'w', group: 'A', state: 'met', seen: false }];
  assert.equal(await updateBadge(), 1);
  store.watchers = [{ id: 'w', group: 'A', state: 'met', seen: true }];
  assert.equal(await updateBadge(), 0);
});
