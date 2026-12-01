// Encrypting API keys with a passphrase, for when the helper (and with it the OS keychain) isn't installed.
// PBKDF2-SHA-256 turns the passphrase into an AES-GCM key; each key is encrypted with its own random IV.
// Pure WebCrypto (no Chrome), so it can be tested in Node.

export const VAULT_VERSION = 1;
export const VAULT_ITERATIONS = 600000;   // OWASP's 2023 figure for PBKDF2-HMAC-SHA256
export const MIN_PASSPHRASE = 8;
const CHECK = 'tab-desk-vault-check';

const enc = new TextEncoder();
const dec = new TextDecoder();
export const toB64 = buf => { let s = ''; for (const b of new Uint8Array(buf)) s += String.fromCharCode(b); return btoa(s); };
export const fromB64 = s => Uint8Array.from(atob(String(s || '')), c => c.charCodeAt(0));
const random = n => crypto.getRandomValues(new Uint8Array(n));

/** The AES key for a passphrase and salt. Extractable, so the unlocked key can be kept for the browser session. */
export async function deriveKey(passphrase, salt, iterations = VAULT_ITERATIONS) {
  const base = await crypto.subtle.importKey('raw', enc.encode(String(passphrase)), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations }, base, { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);
}

export const exportKey = async key => toB64(await crypto.subtle.exportKey('raw', key));
export const importKey = b64 => crypto.subtle.importKey('raw', fromB64(b64), { name: 'AES-GCM', length: 256 }, true, ['encrypt', 'decrypt']);

export async function encryptText(key, text, aad = '') {
  const iv = random(12);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: enc.encode(aad) }, key, enc.encode(String(text)));
  return { iv: toB64(iv), ct: toB64(ct) };
}

/** The text, or throws when the key is wrong or the data was changed. */
export async function decryptText(key, box, aad = '') {
  const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromB64(box.iv), additionalData: enc.encode(aad) }, key, fromB64(box.ct));
  return dec.decode(pt);
}

/** A new, empty vault for a passphrase. Returns { vault, key }; the vault holds no secret, only salt and a check value. */
export async function createVault(passphrase, iterations = VAULT_ITERATIONS) {
  if (String(passphrase || '').length < MIN_PASSPHRASE) throw new Error(`Use a passphrase of at least ${MIN_PASSPHRASE} characters.`);
  const salt = random(16);
  const key = await deriveKey(passphrase, salt, iterations);
  const vault = { v: VAULT_VERSION, salt: toB64(salt), iter: iterations, check: await encryptText(key, CHECK, 'check'), items: {} };
  return { vault, key };
}

/** The key for this vault, or null when the passphrase is wrong. */
export async function openVault(vault, passphrase) {
  if (!vault?.salt) return null;
  const key = await deriveKey(passphrase, fromB64(vault.salt), vault.iter || VAULT_ITERATIONS);
  return (await checkKey(vault, key)) ? key : null;
}

export async function checkKey(vault, key) {
  try { return (await decryptText(key, vault.check, 'check')) === CHECK; } catch { return false; }
}

/** Each item is bound to its name, so an encrypted Gemini key can't be swapped in as the Claude key. */
export const sealItem = (key, name, value) => encryptText(key, value, `key:${name}`);
export const openItem = (key, name, box) => decryptText(key, box, `key:${name}`);
