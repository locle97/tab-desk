// Where Tab Desk keeps your API keys (Gemini, Claude, Jev), and calls made with them.
//
// 1. The OS keychain, through the helper (native-host/). The key goes to the helper once and is never
//    read back: the helper makes the API calls and adds the key itself, so Tab Desk never holds it.
// 2. When the helper isn't installed: encrypted with a passphrase (vault.js). You unlock once per browser
//    session; the unlocked AES key stays in chrome.storage.session, which Chrome keeps in memory only.
// Keys stored as plain text by older versions are moved to one of these and wiped (migrateKeys).

import { AiError } from './errors.js';
import { hasNativeAccess, askHelper, helperFetch, helperKeyError } from './helper.js';
import { createVault, openVault, checkKey, sealItem, openItem, exportKey, importKey } from './vault.js';

export const KEY_NAMES = ['gemini', 'claude', 'jev'];
export const KEY_LABELS = { gemini: 'Gemini', claude: 'Claude', jev: 'Jev' };
/** Where older versions kept each key, as plain text. */
export const LEGACY_KEYS = { gemini: 'aiGeminiKey', claude: 'aiClaudeKey', jev: 'aiJevKey' };
export const WHERE_KEY = 'aiKeyWhere';      // storage.local: { gemini: 'keychain' | 'vault', … }: where each key is, never the key
export const VAULT_KEY = 'aiKeyVault';      // storage.local: salt, check value and the encrypted keys
export const SESSION_KEY = 'aiVaultKey';    // storage.session: the unlocked vault key, gone when the browser closes
export const KEYCHAIN_KEY = 'aiKeychain';   // storage.local: { backend, at }: the keychain the helper last used
/** Storage entries whose change means a key was added, moved or removed. */
export const KEY_STORAGE = [WHERE_KEY, VAULT_KEY, ...Object.values(LEGACY_KEYS)];

const AUTH = {
  gemini: k => ({ 'x-goog-api-key': k }),
  claude: k => ({ 'x-api-key': k }),
  jev: k => ({ authorization: `Bearer ${k}` }),
};
export const authHeaders = (name, key) => AUTH[name](key);

const LOCKED = 'Your API keys are locked. Unlock them with your passphrase in Settings › General › API keys.';

/* ---------- state ---------- */

async function read() {
  const r = await chrome.storage.local.get([WHERE_KEY, VAULT_KEY, KEYCHAIN_KEY, ...Object.values(LEGACY_KEYS)]);
  const legacy = {};
  for (const n of KEY_NAMES) { const v = r[LEGACY_KEYS[n]]; if (typeof v === 'string' && v.trim()) legacy[n] = v.trim(); }
  return { where: r[WHERE_KEY] || {}, vault: r[VAULT_KEY] || null, keychain: r[KEYCHAIN_KEY] || null, legacy };
}

/** Where a key is: 'keychain' | 'vault' | 'plain' (an old, not yet moved key) | null. */
export function whereOf(st, name) {
  if (st.legacy[name]) return 'plain';
  if (st.where[name] === 'keychain') return 'keychain';
  if (st.where[name] === 'vault' && st.vault?.items?.[name]) return 'vault';
  return null;
}

let cached = null; // { b64, key }
/** The unlocked vault key, or null when it's locked (or the stored one doesn't fit this vault). */
async function sessionKey(vault) {
  if (!vault) return null;
  const b64 = (await chrome.storage.session.get(SESSION_KEY).catch(() => ({})))[SESSION_KEY];
  if (!b64) return null;
  if (cached?.b64 === b64) return cached.key;
  try {
    const key = await importKey(b64);
    if (!(await checkKey(vault, key))) return null;
    cached = { b64, key };
    return key;
  } catch { return null; }
}

/** Everything the Settings page shows: where each key is, the vault, and the keychain last seen. */
export async function keyState() {
  const st = await read();
  const keys = Object.fromEntries(KEY_NAMES.map(n => [n, whereOf(st, n)]));
  return { keys, vault: !!st.vault, unlocked: !!(await sessionKey(st.vault)), keychain: st.keychain };
}

/** Is there a key for name (anywhere, locked or not)? */
export async function hasKey(name) { return !!whereOf(await read(), name); }

/* ---------- the keychain, through the helper ---------- */

/** Can the helper keep keys in the OS keychain? { ok, backend, names } or { ok: false, code, message }. */
export async function keychainStatus() {
  if (!(await hasNativeAccess())) return { ok: false, code: 'permission', message: 'Tab Desk may not talk to its helper yet.' };
  try {
    const r = await askHelper({ type: 'secret', op: 'status' }, { timeout: 70000 });
    if (!r?.ok) { const e = helperKeyError(r); return { ok: false, code: e.code, message: e.message }; }
    await chrome.storage.local.set({ [KEYCHAIN_KEY]: { backend: r.backend, at: Date.now() } });
    return { ok: true, backend: r.backend, names: r.names || [] };
  } catch (e) {
    return { ok: false, code: e.code || 'host', message: e.message };
  }
}

async function keychainSet(name, value) {
  const r = await askHelper({ type: 'secret', op: 'set', name, value }, { timeout: 70000 });
  if (!r?.ok) throw helperKeyError(r);
}

async function keychainDelete(name) {
  const r = await askHelper({ type: 'secret', op: 'delete', name }, { timeout: 70000 }).catch(() => null);
  return !!r?.ok;
}

/* ---------- saving and removing ---------- */

async function setWhere(name, where) {
  const st = await read();
  const next = { ...st.where };
  if (where) next[name] = where; else delete next[name];
  await chrome.storage.local.set({ [WHERE_KEY]: next });
}

async function dropVaultItem(name) {
  const { vault } = await read();
  if (!vault?.items?.[name]) return;
  const items = { ...vault.items };
  delete items[name];
  await chrome.storage.local.set({ [VAULT_KEY]: { ...vault, items } });
}

/**
 * Where a new key would be saved now: 'keychain' (the helper can keep it), 'vault' (unlocked), or
 * { error, code } when neither is ready. Pass a keychainStatus() you already have to skip asking again.
 */
export async function saveTarget(kc) {
  kc ||= await keychainStatus();
  if (kc.ok) return 'keychain';
  const st = await read();
  if (st.vault && await sessionKey(st.vault)) return 'vault';
  return st.vault
    ? { code: 'locked', error: 'Unlock your keys with your passphrase (Settings › General › API keys) to save a key.' }
    : { code: 'need-vault', error: 'To save an API key, install the helper (keys go in your system keychain) or set a passphrase under API keys.' };
}

/** Save a key: in the keychain when the helper can keep it, else encrypted in the vault. Returns where. */
export async function saveKey(name, value, target) {
  value = String(value || '').trim();
  if (!value) { await removeKey(name); return null; }
  target ||= await saveTarget();
  if (typeof target === 'object') throw new AiError(target.error, target.code);
  if (target === 'keychain') {
    await keychainSet(name, value);
    await dropVaultItem(name);
  } else {
    const { vault } = await read();
    const key = await sessionKey(vault);
    if (!key) throw new AiError(LOCKED, 'locked');
    await chrome.storage.local.set({ [VAULT_KEY]: { ...vault, items: { ...vault.items, [name]: await sealItem(key, name, value) } } });
  }
  await setWhere(name, target);
  await chrome.storage.local.remove(LEGACY_KEYS[name]);
  return target;
}

/** Remove a key from everywhere it might be. */
export async function removeKey(name) {
  const st = await read();
  if (st.where[name] === 'keychain') await keychainDelete(name);
  await dropVaultItem(name);
  await chrome.storage.local.remove(LEGACY_KEYS[name]);
  await setWhere(name, null);
}

/* ---------- using a key ---------- */

/** The key itself, for the vault and old plain keys. Never for the keychain: the helper keeps that one. */
async function readKey(name, st) {
  const where = whereOf(st, name);
  if (where === 'plain') return st.legacy[name];
  if (where === 'vault') {
    const key = await sessionKey(st.vault);
    if (!key) throw new AiError(LOCKED, 'locked');
    try { return await openItem(key, name, st.vault.items[name]); } catch { throw new AiError(`Your saved ${KEY_LABELS[name]} key couldn’t be decrypted. Add it again in Settings.`, 'key'); }
  }
  throw new AiError(`Add a ${KEY_LABELS[name]} API key in Settings.`, 'key');
}

/**
 * fetch() with the saved key for name ('gemini' | 'claude' | 'jev') added. A keychain key goes through
 * the helper, which adds it; otherwise the key is decrypted here just for this request.
 * Throws AiError (locked, no key, helper trouble) or fetch's own errors.
 */
export async function authFetch(name, url, { headers = {}, method = 'GET', body, signal } = {}) {
  const st = await read();
  if (whereOf(st, name) === 'keychain') return helperFetch(name, url, { method, headers, body, signal });
  const key = await readKey(name, st);
  return fetch(url, { method, headers: { ...headers, ...AUTH[name](key) }, body, signal });
}

/* ---------- the passphrase vault ---------- */

async function keepSession(key) {
  await chrome.storage.session.set({ [SESSION_KEY]: await exportKey(key) });
}

/** Set a passphrase: a new, empty vault, unlocked. Then moves old plain keys into it (or the keychain). */
export async function setupVault(passphrase) {
  if ((await read()).vault) throw new AiError('A passphrase is already set. Forget it first to set a new one.', 'vault');
  let made;
  try { made = await createVault(passphrase); } catch (e) { throw new AiError(e.message, 'passphrase'); }
  await chrome.storage.local.set({ [VAULT_KEY]: made.vault });
  await keepSession(made.key);
  return migrateKeys({ keychain: false });
}

/** Unlock with the passphrase, for this browser session. Throws AiError 'passphrase' when it's wrong. */
export async function unlockVault(passphrase) {
  const { vault } = await read();
  if (!vault) throw new AiError('No passphrase is set.', 'vault');
  const key = await openVault(vault, passphrase).catch(() => null);
  if (!key) throw new AiError('That passphrase isn’t right.', 'passphrase');
  await keepSession(key);
  return migrateKeys({ keychain: false });
}

export async function lockVault() {
  cached = null;
  await chrome.storage.session.remove(SESSION_KEY);
}

/** Forget the passphrase and the keys it protects (for a forgotten passphrase). */
export async function forgetVault() {
  const st = await read();
  cached = null;
  await chrome.storage.session.remove(SESSION_KEY);
  await chrome.storage.local.remove(VAULT_KEY);
  const where = Object.fromEntries(Object.entries(st.where).filter(([, w]) => w !== 'vault'));
  await chrome.storage.local.set({ [WHERE_KEY]: where });
}

/* ---------- moving keys ---------- */

/**
 * Move old plain-text keys to the keychain (when the helper can keep them) or the unlocked vault, and
 * wipe them. With fromVault, also moves vault keys to the keychain (the vault must be unlocked) and
 * drops the vault once it's empty. Returns { moved: [names], left: [names], backend, problem }.
 */
export async function migrateKeys({ keychain = true, fromVault = false, kc = null } = {}) {
  let st = await read();
  const plain = Object.keys(st.legacy);
  const vaultNames = fromVault ? KEY_NAMES.filter(n => whereOf(st, n) === 'vault') : [];
  if (!plain.length && !vaultNames.length) return { moved: [], left: [] };
  kc = keychain ? (kc || await keychainStatus()) : { ok: false };
  const moved = [], left = [];
  let problem = kc.ok ? null : kc.message;
  for (const n of plain) {
    try {
      const target = kc.ok ? 'keychain' : await saveTarget(kc);
      if (typeof target === 'object') { left.push(n); continue; }
      await saveKey(n, st.legacy[n], target);
      moved.push(n);
    } catch (e) { left.push(n); problem = e.message; }
  }
  if (kc.ok && vaultNames.length) {
    st = await read();
    const key = await sessionKey(st.vault);
    for (const n of vaultNames) {
      if (!key) { left.push(n); problem = LOCKED; continue; }
      try {
        await saveKey(n, await openItem(key, n, st.vault.items[n]), 'keychain');
        moved.push(n);
      } catch (e) { left.push(n); problem = e.message; }
    }
    st = await read();
    if (st.vault && !Object.keys(st.vault.items || {}).length) await forgetVault();
  }
  return { moved, left, backend: kc.backend, problem: left.length ? problem : null };
}

/**
 * At startup: move old plain keys into the keychain when Tab Desk may already talk to the helper.
 * Asks the helper only when there's something to move. Never throws.
 */
export async function migrateQuietly() {
  try {
    const st = await read();
    if (!Object.keys(st.legacy).length) return null;
    if (await hasNativeAccess()) return await migrateKeys();
    if (st.vault && await sessionKey(st.vault)) return await migrateKeys({ keychain: false });
  } catch {}
  return null;
}
