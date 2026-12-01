// Talking to Tab Desk's helper (native-host/), a Chrome native messaging host on this computer. It runs
// Claude Code and gh for Tab Desk, keeps API keys in the OS keychain and calls the AI APIs with them.

import { CLAUDE_CODE_HOST, claudeCodeError } from './ai-core.js';
import { AiError } from './errors.js';

const NATIVE = { permissions: ['nativeMessaging'] };
export const hasNativeAccess = () => chrome.permissions.contains(NATIVE).catch(() => false);
/** Ask for the native messaging permission. Call first thing in a click handler, before any other await. */
export const requestNativeAccess = () => chrome.permissions.request(NATIVE).catch(() => false);

const stopped = () => new DOMException('Stopped', 'AbortError');

/**
 * Open a port to the helper and send msg. onReply gets each message back and returns true when it was the
 * last one. Stopping (signal) or the timeout disconnects, which ends what the helper was running.
 */
function talk(msg, { signal, timeout, onReply, onEnd }) {
  if (signal?.aborted) { onEnd(stopped()); return; }
  if (typeof chrome.runtime.connectNative !== 'function') {
    onEnd(new AiError('Tab Desk needs your permission to talk to its helper. Press “Test connection” in Settings › General › Cloud.', 'host'));
    return;
  }
  let port, settled = false;
  const finish = err => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
    try { port?.disconnect(); } catch {}
    onEnd(err);
  };
  const onAbort = () => finish(stopped());
  const timer = setTimeout(() => finish(new AiError('Tab Desk’s helper didn’t answer in time.', 'timeout')), timeout);
  signal?.addEventListener('abort', onAbort);
  try {
    port = chrome.runtime.connectNative(CLAUDE_CODE_HOST);
  } catch (e) {
    const err = claudeCodeError({ chromeError: e });
    finish(new AiError(err.message, err.code));
    return;
  }
  port.onMessage.addListener(reply => { if (!settled && onReply(reply)) finish(null); });
  port.onDisconnect.addListener(() => {
    const err = claudeCodeError({ chromeError: chrome.runtime.lastError?.message || 'Native host has exited.' });
    finish(new AiError(err.message, err.code));
  });
  port.postMessage(msg);
}

/** Send one message to the helper and wait for its reply. */
export function askHelper(msg, { signal, timeout = 150000 } = {}) {
  return new Promise((resolve, reject) => {
    let reply;
    talk(msg, { signal, timeout, onReply: r => { reply = r; return true; }, onEnd: err => (err ? reject(err) : resolve(reply)) });
  });
}

/** Errors from the helper's keychain and API requests, as AiErrors. */
export function helperKeyError(reply, label = 'the key') {
  if (reply?.code === 'bad-request' && /Unknown request/.test(reply.message || '')) {
    return new AiError('Tab Desk’s helper is too old to keep API keys. Run its install script again (Settings › General › Cloud › Claude Code › Install the helper).', 'host');
  }
  if (reply?.code === 'no-key') return new AiError(reply.message || `${label} isn’t in the keychain any more. Add it again in Settings.`, 'key');
  if (reply?.code === 'network') return new AiError(reply.message || 'The helper couldn’t reach the API.', 'network');
  return new AiError(reply?.message || 'Tab Desk’s helper failed.', reply?.code === 'no-keychain' || reply?.code === 'keychain' ? 'keychain' : 'host');
}

/**
 * fetch() through the helper, which adds the API key from the OS keychain. Resolves with a real Response
 * as soon as the status arrives; its body streams as the helper passes the answer on.
 * service: 'gemini' | 'claude' | 'jev'.
 */
export function helperFetch(service, url, { method = 'GET', headers = {}, body, signal, timeout = 200000 } = {}) {
  return new Promise((resolve, reject) => {
    let ctrl = null, head = false;
    const stream = new ReadableStream({ start(c) { ctrl = c; } });
    talk({ type: 'api', service, url: String(url), method, headers, body }, {
      signal, timeout,
      onReply(r) {
        if (r?.part === 'head') {
          head = true;
          resolve(new Response(stream, { status: r.status, headers: r.headers || {} }));
          return false;
        }
        if (r?.part === 'data') { ctrl.enqueue(new TextEncoder().encode(String(r.text || ''))); return false; }
        if (r?.ok && r.part === 'end') { ctrl.close(); return true; }
        const err = helperKeyError(r);
        if (head) ctrl.error(err); else reject(err);
        return true;
      },
      onEnd(err) {
        if (!err) return;
        if (head) { try { ctrl.error(err); } catch {} } else reject(err);
      },
    });
  });
}
