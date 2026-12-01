import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createVault, openVault, sealItem, openItem, exportKey, importKey, checkKey } from '../src/lib/vault.js';

const FAST = 1000; // fewer PBKDF2 rounds, so the tests are quick

test('vault: the right passphrase opens it, a wrong one does not', async () => {
  const { vault, key } = await createVault('correct horse', FAST);
  assert.equal(vault.iter, FAST);
  assert.ok(vault.salt && vault.check.iv && vault.check.ct);
  assert.doesNotMatch(JSON.stringify(vault), /correct horse/);
  assert.ok(await openVault(vault, 'correct horse'));
  assert.equal(await openVault(vault, 'wrong horse'), null);
  assert.ok(await checkKey(vault, key));
});

test('vault: short passphrases are refused', async () => {
  await assert.rejects(createVault('short', FAST), /at least 8/);
});

test('vault: items round-trip, are bound to their name, and never hold the plain key', async () => {
  const { vault, key } = await createVault('correct horse', FAST);
  const box = await sealItem(key, 'gemini', 'AIza-secret-key');
  assert.doesNotMatch(JSON.stringify(box), /AIza/);
  assert.equal(await openItem(key, 'gemini', box), 'AIza-secret-key');
  await assert.rejects(openItem(key, 'claude', box), 'a Gemini key can’t be read as the Claude key');
  const again = await openVault(vault, 'correct horse');
  assert.equal(await openItem(again, 'gemini', box), 'AIza-secret-key');
  const two = await sealItem(key, 'gemini', 'AIza-secret-key');
  assert.notEqual(two.iv, box.iv, 'a fresh IV each time');
});

test('vault: the unlocked key survives export and import (kept for the browser session)', async () => {
  const { vault, key } = await createVault('correct horse', FAST);
  const box = await sealItem(key, 'jev', 'jev-key-123');
  const back = await importKey(await exportKey(key));
  assert.ok(await checkKey(vault, back));
  assert.equal(await openItem(back, 'jev', box), 'jev-key-123');
});
