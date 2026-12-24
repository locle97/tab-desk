// Images you paste in a chat. Their bytes live in IndexedDB, which the pages and the background page share; a message only
// keeps { id, ext, w, h }. Each is made small enough for a model to take (2000 px on its long side).

import { newId } from './work.js';

const MAX_SIDE = 2000, MAX_PNG = 1.5 * 1024 * 1024;

let db = null;
const open = () => (db ||= new Promise((res, rej) => {
  const q = indexedDB.open('tabdesk', 1);
  q.onupgradeneeded = () => q.result.createObjectStore('images', { keyPath: 'id' });
  q.onsuccess = () => res(q.result);
  q.onerror = () => { db = null; rej(q.error); };
}));
async function store(mode, fn) {
  const box = (await open()).transaction('images', mode).objectStore('images');
  return new Promise((res, rej) => { const q = fn(box); q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error); });
}

/** Keep a picture you pasted or chose. Returns what a message keeps of it. Throws when it can't be read as a picture. */
export async function saveImage(file) {
  const pic = await createImageBitmap(file).catch(() => { throw new Error('That picture can’t be read. Try a PNG or JPEG.'); });
  const k = Math.min(1, MAX_SIDE / Math.max(pic.width, pic.height)), w = Math.max(1, Math.round(pic.width * k)), h = Math.max(1, Math.round(pic.height * k));
  const draw = under => { const c = new OffscreenCanvas(w, h), g = c.getContext('2d'); if (under) { g.fillStyle = '#fff'; g.fillRect(0, 0, w, h); } g.drawImage(pic, 0, 0, w, h); return c; };
  let ext = 'png', blob = await draw(false).convertToBlob({ type: 'image/png' });
  if (blob.size > MAX_PNG) { ext = 'jpg'; blob = await draw(true).convertToBlob({ type: 'image/jpeg', quality: 0.88 }); }
  pic.close();
  const id = newId();
  await store('readwrite', s => s.put({ id, blob, at: Date.now() }));
  return { id, ext, w, h };
}
/** The picture as a Blob, or null when it's gone. */
export const loadImage = async id => (await store('readonly', s => s.get(id)))?.blob || null;
/** Its bytes as base64, for the helper; '' when it's gone. */
export async function imageData(id) {
  const blob = await loadImage(id);
  if (!blob) return '';
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let s = '';
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(s);
}
/** Drop the pictures no chat has any more; a day's grace is for drafts and Undo. used: Set of ids. */
export async function cleanImages(used, now = Date.now()) {
  for (const x of await store('readonly', s => s.getAll())) if (!used.has(x.id) && now - x.at > 24 * 3600 * 1000) await store('readwrite', s => s.delete(x.id));
}
