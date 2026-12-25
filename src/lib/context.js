// A card's context: what its agents write down for the next chat on it. "Where it stands" (a few sentences) and up to
// twelve notes, each about one thing. Only agents write it: with lines at the end of an answer (the Agent guide asks for
// them, guide.js), which Tab Desk takes out of the answer and keeps. You can have one written (Save to context), and forget one.
// A chat that starts gets where it stands and the notes' titles; each note goes along as a file, to open when it's needed.
// Pure: no chrome.*. Storage: chat-run.js, since it changes together with the chats.
//
// Stored in chrome.storage.local:
//   cardContext: { [work item id]: { now: { text, …by } | null, notes: [{ id, title, text, …by }] } }
//     by: { at, who (the agent's name), runId, chatId, msg (the answer it came in) }
//   On an answer (chat.js) that wrote something: wrote: [{ op: 'now' | 'note' | 'forget' | 'secret', id, title, again (it replaced one), was, undone }]
//   On a chat: toldContext: { [run id]: { [note id | 'now']: { at, title } } }, opened: { [run id]: [note ids] }

import { SECRET_RE } from './guide.js';

export const CONTEXT_KEY = 'cardContext';
export const MAX_NOTES = 12;
export const MAX_TITLE = 100;
export const MAX_NOTE = 2000;
export const MAX_NOW = 700;

/* ---------- what an answer writes ---------- */

const LEAD = '^[ \\t>*_#-]*';
const NOTE_RE = new RegExp(`${LEAD}CONTEXT NOTE:[*_]*[ \\t]*(.*)$`), NOW_RE = new RegExp(`${LEAD}CARD NOW:[*_]*[ \\t]*(.*)$`), FORGET_RE = new RegExp(`${LEAD}FORGET NOTE:[*_]*[ \\t]*(.*)$`);
const END_RE = new RegExp(`${LEAD}END NOTE[ \\t.*_]*$`), SIGNAL_RE = new RegExp(`${LEAD}(?:NEEDS YOU|NOT DONE|REMEMBER|ASK NEXT|CARD NOW|CONTEXT NOTE|FORGET NOTE):`);
const cleanTitle = s => String(s || '').replace(/^[\s"“'`*_]+|[\s"”'`*_]+$/g, '').replace(/\s+/g, ' ').slice(0, MAX_TITLE);
const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trim()}…` : s);

/** An answer without what it writes to the context, and what it writes: { text, ops: [{ op: 'now'|'note'|'forget', title, text }] }. */
export function takeContext(answer) {
  const src = String(answer || '');
  if (!/CARD NOW:|CONTEXT NOTE:|FORGET NOTE:/.test(src)) return { text: src, ops: [] };
  const lines = src.split('\n'), rest = [], ops = [];
  /** The lines from i on, up to where this part ends. */
  const body = (i, stop) => { const got = []; while (i < lines.length && !stop(lines[i]) && !SIGNAL_RE.test(lines[i])) got.push(lines[i++]); return { got, i }; };
  for (let i = 0; i < lines.length;) {
    let m;
    if ((m = NOTE_RE.exec(lines[i]))) {
      const b = body(i + 1, l => END_RE.test(l));
      i = END_RE.test(lines[b.i] ?? '') ? b.i + 1 : b.i;
      const title = cleanTitle(m[1]), text = cut(b.got.join('\n').trim(), MAX_NOTE);
      if (title && text) ops.push({ op: 'note', title, text });
    } else if ((m = NOW_RE.exec(lines[i]))) {
      const b = body(i + 1, l => !l.trim());
      i = b.i;
      const text = cut([m[1], ...b.got].join(' ').replace(/[*_]+$/, '').replace(/\s+/g, ' ').trim(), MAX_NOW);
      if (text) ops.push({ op: 'now', title: '', text });
    } else if ((m = FORGET_RE.exec(lines[i]))) {
      i++;
      if (cleanTitle(m[1])) ops.push({ op: 'forget', title: cleanTitle(m[1]), text: '' });
    } else rest.push(lines[i++]);
  }
  // A code block that held only these lines goes too.
  return { text: rest.join('\n').replace(/^[ \t]*```\w*[ \t]*\n\s*```[ \t]*$/gm, '').replace(/\n{3,}/g, '\n\n').trim(), ops };
}
export const withoutContext = answer => takeContext(answer).text;

/* ---------- keeping it ---------- */

export const emptyContext = () => ({ now: null, notes: [] });
export const hasContext = c => !!(c?.now || c?.notes?.length);
const same = s => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
const noteId = () => Math.random().toString(36).slice(2, 10);
/** Newest first. */
export const notesOf = c => [...(c?.notes || [])].sort((a, b) => b.at - a.at);

/**
 * Take in what an answer writes. by: { at, who, runId, chatId, msg }. Returns { context, wrote }: what changed, for the line under the answer.
 * A note with a title the card has replaces that one. When the card is full, its oldest note makes room, and that is said too.
 */
export function applyContext(context, ops, by) {
  const wrote = [];
  let { now, notes } = context || emptyContext();
  const drop = (n, full) => { notes = notes.filter(x => x !== n); wrote.push({ op: 'forget', id: n.id, title: n.title, was: n, ...(full ? { full } : {}) }); };
  for (const o of ops) {
    if (SECRET_RE.test(`${o.title}\n${o.text}`)) { wrote.push({ op: 'secret', title: o.title }); continue; }
    if (o.op === 'now') {
      // An answer that comes in late doesn't undo a newer one.
      if (now?.at > by.at || now?.text === o.text) continue;
      now = { text: o.text, ...by };
      wrote.push({ op: 'now' });
      continue;
    }
    const was = notes.find(n => same(n.title) === same(o.title));
    if (was?.at > by.at) continue;
    if (o.op === 'forget') { if (was) drop(was); continue; }
    if (was?.text === o.text) continue;
    const id = was?.id || noteId();
    notes = [...notes.filter(n => n !== was), { id, title: o.title, text: o.text, ...by }];
    wrote.push({ op: 'note', id, title: o.title, ...(was ? { again: true, was } : {}) });
    while (notes.length > MAX_NOTES) drop(notesOf({ notes }).at(-1), true);
  }
  return { context: wrote.some(w => w.op !== 'secret') ? { now, notes } : context, wrote };
}

/** Take back one thing an answer (msg: its id) wrote or dropped. The same context when it has changed since. */
export function undoWrote(context, w, msg) {
  const c = context || emptyContext(), n = c.notes.find(x => x.id === w.id);
  if (w.op === 'forget') return n || !w.was ? c : { ...c, notes: [...c.notes, w.was] };
  if (w.op !== 'note' || n?.msg !== msg) return c;
  return { ...c, notes: [...c.notes.filter(x => x !== n), ...(w.was ? [w.was] : [])] };
}
export const forgetNote = (c, id) => ({ ...c, notes: c.notes.filter(n => n.id !== id) });
export const putBackNote = (c, note) => (c?.notes?.some(n => n.id === note.id) ? c : { ...(c || emptyContext()), notes: [...(c?.notes || []), note] });

/* ---------- giving it to an agent ---------- */

const day = at => { const d = new Date(at), two = n => String(n).padStart(2, '0'); return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`; };
const by = x => `${x.who}, ${day(x.at)}`;
export const noteFile = n => `note-${n.id}.md`;
/** The notes an agent opened, by the files in its steps. */
export const notesIn = steps => [...new Set((steps || []).flatMap(s => [...String(s.text || '').matchAll(/\bnote-([a-z0-9]+)\.md\b/g)].map(m => m[1])))];

/**
 * The context as lines for a prompt: { lines, files, told }. An agent that starts (no run) gets where it stands and the notes' titles, each
 * note as a file to open. One that knows it (told: from last time) gets only what others changed since; what it wrote itself it knows.
 */
export function contextFor(context, { run = null, told = null } = {}) {
  const c = context || emptyContext(), notes = notesOf(c), all = run && told;
  const isNew = x => !all || (x.runId !== run.id && told[x === c.now ? 'now' : x.id]?.at !== x.at);
  const now = c.now && isNew(c.now) ? c.now : null, fresh = notes.filter(isNew);
  const gone = all ? Object.entries(told).filter(([id]) => id !== 'now' && !notes.some(n => n.id === id)).map(([, t]) => t.title) : [];
  const lines = [];
  if (now) lines.push(`Where it stands (${by(now)}): ${now.text}`);
  if (fresh.length) lines.push(...(now ? [''] : []), all ? 'Notes that are new or changed:' : `Notes (${notes.length}, room for ${MAX_NOTES}). Open the ones you need:`, ...fresh.map(n => `- ${n.title} (${by(n)}): tabdesk-file:${noteFile(n)}`));
  if (gone.length) lines.push(`No longer kept: ${gone.map(t => `“${t}”`).join(', ')}`);
  return {
    lines: lines.length ? ['', all ? '# Changed in this card’s context' : '# This card’s context, which agents before you wrote', ...lines] : [],
    files: fresh.map(n => ({ name: noteFile(n), text: `# ${n.title}\n(${by(n)})\n\n${n.text}\n` })),
    told: Object.fromEntries([...(c.now ? [['now', { at: c.now.at }]] : []), ...notes.map(n => [n.id, { at: n.at, title: n.title }])]),
  };
}

/** What "Save to context" asks the agent. quote: the words you marked, or the start of the answer; marked: which of the two. */
export const saveRequest = ({ quote = '', marked = false }) => [
  marked ? 'Save this to the card’s context, for later chats on this card:' : 'Save your answer to the card’s context, for later chats on this card. I mean the one that starts with:',
  ...cut(quote.trim(), marked ? 4000 : 300).split('\n').map(l => `> ${l}`), '',
  'Write it in your own words, so that someone who hasn’t read this chat understands it: what it is, why, and where. A few short paragraphs. Don’t look anything up, and answer with only this:',
  '', 'CONTEXT NOTE: <a short title that says it>', '<the note>', 'END NOTE', '',
  'To add to a note the card already has, write that one again, whole, under its title.',
].join('\n');
