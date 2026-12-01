import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { encode, decode, apiTarget, validKeyValue, validKeyName, macSetScript, winScript, keychainKind } from '../native-host/tab-desk-claude-host.mjs';

const HOST = join(dirname(fileURLToPath(import.meta.url)), '..', 'native-host', 'tab-desk-claude-host.mjs');

test('keychain: which backend each OS uses, and the test-only file backend', () => {
  assert.equal(keychainKind('darwin', {}), 'mac');
  assert.equal(keychainKind('win32', {}), 'win');
  assert.equal(keychainKind('linux', {}), 'linux');
  assert.equal(keychainKind('freebsd', {}), null);
  assert.equal(keychainKind('darwin', { TABDESK_KEYCHAIN_FILE: '/tmp/x' }), 'file');
});

test('keychain: only our key names, and values that look like API keys', () => {
  assert.ok(validKeyName('gemini') && validKeyName('claude') && validKeyName('jev'));
  assert.ok(!validKeyName('../etc') && !validKeyName('openai'));
  assert.ok(validKeyValue('AIzaSyD-abc_123'));
  assert.ok(validKeyValue('sk-ant-api03-AbC.def~1234'));
  for (const bad of ['short', 'has space in it', 'quote"inside1', 'back\\slash123', 'new\nline12345', 'ünïcödé-key', 42, null]) assert.ok(!validKeyValue(bad), String(bad));
});

test('keychain: the key goes to `security` on stdin, and the PowerShell script never holds it', () => {
  assert.equal(macSetScript('gemini', 'AIza-secret'), 'add-generic-password -U -s "Tab Desk" -a "gemini" -l "Tab Desk Gemini API key" -w "AIza-secret"\n');
  const ps = winScript('set', 'claude');
  assert.match(ps, /\$target = 'Tab Desk\/claude'/);
  assert.match(ps, /\[Console\]::In\.ReadToEnd\(\)/, 'the secret comes from stdin');
  assert.match(winScript('list'), /'gemini', 'claude', 'jev'/);
});

test('api: only the key’s own API, GET or POST, plain headers; never a key header from the request', () => {
  const t = apiTarget({ service: 'gemini', url: 'https://generativelanguage.googleapis.com/v1beta/models/x:streamGenerateContent?alt=sse', method: 'post', body: '{}',
    headers: { 'content-type': 'application/json', 'x-goog-api-key': 'attacker', authorization: 'Bearer x', 'x-api-key': 'y', 'anthropic-version': '2026-10-21' } }, {});
  assert.equal(t.method, 'POST');
  assert.equal(t.url, 'https://generativelanguage.googleapis.com/v1beta/models/x:streamGenerateContent?alt=sse');
  assert.deepEqual(t.headers, { 'content-type': 'application/json', 'anthropic-version': '2026-10-21' });
  assert.equal(t.api.auth('k')['x-goog-api-key'], 'k');
  for (const bad of [
    { service: 'gemini', url: 'https://evil.example/v1beta/models' },
    { service: 'gemini', url: 'https://generativelanguage.googleapis.com.evil.example/' },
    { service: 'gemini', url: 'http://generativelanguage.googleapis.com/v1beta/models' },
    { service: 'gemini', url: 'https://user:pw@generativelanguage.googleapis.com/' },
    { service: 'claude', url: 'https://generativelanguage.googleapis.com/v1beta/models', note: 'the Claude key never goes to Google' },
    { service: 'jev', url: 'https://api.typesafe.ai/v1/systemone', method: 'DELETE' },
    { service: 'openai', url: 'https://api.openai.com/v1/models' },
    { service: 'claude', url: 'not a url' },
  ]) assert.equal(apiTarget(bad, {}), null, JSON.stringify(bad));
  assert.equal(apiTarget({ service: 'jev', url: 'https://api.typesafe.ai/v1/systemone?x=1' }, { TABDESK_API_ORIGIN: 'http://127.0.0.1:9/' }).url, 'http://127.0.0.1:9/v1/systemone?x=1');
});

/** Start the real host and send messages; resolves with every message back once each request has its last one. */
function talk(messages, env) {
  return new Promise((resolve, reject) => {
    const c = spawn(process.execPath, [HOST], { env: { ...process.env, ...env } });
    let buf = Buffer.alloc(0);
    const got = [];
    const done = new Set();
    c.stdout.on('data', d => {
      const r = decode(Buffer.concat([buf, d]));
      buf = r.rest;
      for (const m of r.messages) { got.push(m); if (!m.part || m.part === 'end') done.add(m.id); }
      if (done.size === messages.length) c.stdin.end();
    });
    c.on('error', reject);
    c.on('close', () => resolve(got));
    for (const m of messages) c.stdin.write(encode(m));
  });
}
const final = (got, id) => got.find(m => m.id === id && (!m.part || m.part === 'end'));

test('host end to end: keys go into the keychain, never come back, and API calls get them added', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tabdesk-kc-'));
  const file = join(dir, 'keychain.json');
  const seen = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', d => body += d).on('end', () => {
      seen.push({ url: req.url, method: req.method, headers: req.headers, body });
      if (req.headers['x-goog-api-key'] !== 'AIza-good-key-1') { res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"error":{"message":"API key not valid."}}'); return; }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"a":1}\n\n');
      setTimeout(() => res.end('data: {"b":2}\n\n'), 20);
    });
  }).listen(0);
  const env = { TABDESK_KEYCHAIN_FILE: file, TABDESK_API_ORIGIN: `http://127.0.0.1:${server.address().port}` };
  try {
    let got = await talk([
      { id: 1, type: 'secret', op: 'status' },
      { id: 2, type: 'secret', op: 'set', name: 'gemini', value: 'AIza-good-key-1' },
      { id: 3, type: 'secret', op: 'set', name: 'openai', value: 'sk-something-1' },
      { id: 4, type: 'secret', op: 'set', name: 'jev', value: 'has a space' },
    ], env);
    assert.deepEqual(final(got, 1), { id: 1, ok: true, backend: 'a test keychain file', names: [] });
    assert.equal(final(got, 2).ok, true);
    assert.equal(final(got, 3).code, 'bad-request');
    assert.equal(final(got, 4).code, 'bad-request');
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { gemini: 'AIza-good-key-1' });

    got = await talk([
      { id: 1, type: 'secret', op: 'status' },
      { id: 2, type: 'secret', op: 'get', name: 'gemini' },
      { id: 3, type: 'api', service: 'gemini', url: 'https://generativelanguage.googleapis.com/v1beta/models/m:streamGenerateContent?alt=sse', method: 'POST',
        headers: { 'content-type': 'application/json', 'x-goog-api-key': 'not-this-one' }, body: '{"q":1}' },
      { id: 4, type: 'api', service: 'claude', url: 'https://api.anthropic.com/v1/messages', method: 'POST', body: '{}' },
      { id: 5, type: 'api', service: 'gemini', url: 'https://evil.example/steal' },
    ], env);
    assert.deepEqual(final(got, 1).names, ['gemini']);
    assert.equal(final(got, 2).ok, false, 'there is no way to read a key back');
    assert.doesNotMatch(JSON.stringify(got), /AIza-good-key-1/, 'the key never goes back to Tab Desk');
    const parts = got.filter(m => m.id === 3);
    assert.deepEqual(parts[0], { id: 3, part: 'head', status: 200, headers: { 'content-type': 'text/event-stream' } });
    assert.equal(parts.filter(m => m.part === 'data').map(m => m.text).join(''), 'data: {"a":1}\n\ndata: {"b":2}\n\n');
    assert.deepEqual(parts.at(-1), { id: 3, ok: true, part: 'end' });
    assert.equal(seen.length, 1, 'the request for another host never left');
    assert.equal(seen[0].headers['x-goog-api-key'], 'AIza-good-key-1', 'the helper added the saved key, not the one in the request');
    assert.equal(seen[0].url, '/v1beta/models/m:streamGenerateContent?alt=sse');
    assert.equal(seen[0].body, '{"q":1}');
    assert.equal(final(got, 4).code, 'no-key');
    assert.match(final(got, 4).message, /no Claude key/);
    assert.equal(final(got, 5).code, 'bad-request');

    got = await talk([{ id: 1, type: 'secret', op: 'delete', name: 'gemini' }, { id: 2, type: 'secret', op: 'delete', name: 'claude' }], env);
    assert.ok(final(got, 1).ok && final(got, 2).ok);
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), {});
  } finally { server.close(); }
  assert.ok(existsSync(file));
});
