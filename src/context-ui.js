// The Context tab of an open card: what its agents wrote down for the next chat. Where the card stands, and notes that
// open on a click. Nobody types here: you discuss a note in the chat, or forget it. Rules: lib/context.js. Storage: lib/chat-run.js.

import { CONTEXT_KEY, emptyContext, hasContext, notesOf } from './lib/context.js';
import { chatLine } from './lib/chat.js';
import { GUIDE_KEY, cleanGuide, asksForContext, withContextSection } from './lib/guide.js';
import { loadGuide, saveGuide } from './lib/guide-store.js';
import * as CR from './lib/chat-run.js';
import * as WK from './work-ui.js';
import { markdown, plain } from './lib/markdown.js';

let ctx = null;
let all = {};                 // item id → its context
let asks = true;              // your Agent guide tells agents to keep it
const open = new Set();       // the notes that are open

/** c: the board's, and { discuss(r, about), openChat(r, chatId, msgId) }. */
export async function initContext(c) {
  ctx = c;
  const got = await chrome.storage.local.get([CONTEXT_KEY, GUIDE_KEY]);
  all = got[CONTEXT_KEY] || {};
  asks = asksForContext(cleanGuide(got[GUIDE_KEY]).instructions);
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area !== 'local' || !(ch[CONTEXT_KEY] || ch[GUIDE_KEY])) return;
    if (ch[CONTEXT_KEY]) all = ch[CONTEXT_KEY].newValue || {};
    if (ch[GUIDE_KEY]) asks = asksForContext(cleanGuide(ch[GUIDE_KEY].newValue).instructions);
    ctx.renderBoardIfShown();
  });
}

export const contextOfItem = item => (item && all[item.id]) || emptyContext();
export const contextOf = r => contextOfItem(WK.itemOf(r));

/** "2 min ago", "yesterday", "22 Dec". */
function when(at) {
  const s = Math.max(0, (Date.now() - at) / 1000), d = new Date(at), y = new Date();
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (d.toDateString() === y.toDateString()) return `${Math.round(s / 3600)} h ago`;
  y.setDate(y.getDate() - 1);
  return d.toDateString() === y.toDateString() ? 'yesterday' : d.toLocaleDateString([], { day: 'numeric', month: 'short', ...(d.getFullYear() !== new Date().getFullYear() && { year: 'numeric' }) });
}

/** The tab. chats: the card's chats, to say where a note was written. */
export function contextHtml(r, chats) {
  const esc = ctx.esc, c = contextOf(r);
  const ask = asks ? '' : `<p class="cx-ask">Your Agent guide doesn’t ask agents to keep this. ${btn('guide', 'Add that to the guide', 'link')}</p>`;
  if (!hasContext(c)) {
    return `<div class="cx-none"><p class="h">Nothing to remember yet</p>
      <p>As agents work on this card, they write down what the next chat needs: what you decided, what they found, and where things are. To keep something yourself, use <b>Save to context</b> under an answer.</p>${ask}</div>`;
  }
  const note = n => {
    const on = open.has(n.id), from = chats.find(x => x.id === n.chatId);
    return `<article class="cx-note" data-note="${esc(n.id)}"><button class="cx-head" data-act="cx-fold" type="button" aria-expanded="${on}"><span class="t"><b>${esc(n.title)}</b>${on ? '' : `<span>${esc(plain(n.text).replace(/\s+/g, ' ').slice(0, 160))}</span>`}</span><time title="${esc(new Date(n.at).toLocaleString())}">${esc(when(n.at))}</time></button>
      ${on ? `<div class="cx-body"><div class="md">${markdown(n.text)}</div><p class="cx-by">${esc(n.who)} wrote this${from ? ` in ${btn('from', esc(chatLine(from).title), 'link', ' title="Open that chat"')}` : '.'}</p>
      <div class="cx-acts">${btn('discuss', 'Discuss in chat', 'btn sm', ' title="Correct it, or work on it: the note goes with your next message"')}${btn('forget', 'Forget', 'btn sm quiet')}</div></div>` : ''}</article>`;
  };
  return `${c.now ? `<section class="cx-now" aria-label="Where it stands"><h3>Where it stands</h3><p>${esc(plain(c.now.text))}</p><span class="cx-by">${esc(c.now.who)}, ${esc(when(c.now.at))}</span></section>` : ''}
    ${c.notes.length ? `<div class="cx-notes">${notesOf(c).map(note).join('')}</div>` : ''}
    <p class="cx-foot">Agents write and update this. To change something, tell them in the chat.</p>${ask}`;
}
const btn = (act, label, cls, data = '') => `<button class="${cls}" data-act="cx-${act}" type="button"${data}>${label}</button>`;

/** Open a note in the tab, and bring it into view after the next draw ('' is where the card stands). */
export function showNote(id) {
  if (id) open.add(id);
  requestAnimationFrame(() => { const n = id ? document.querySelector(`.cx-note[data-note="${CSS.escape(id)}"]`) : document.querySelector('.cx-now'); n?.scrollIntoView({ block: 'nearest' }); n?.querySelector('button')?.focus({ preventScroll: true }); });
}

const fail = e => ctx.toast(ctx.esc(e?.message || String(e)));

/** data-act="cx-…" clicks. Returns true when handled. */
export function handleContextAction(a, el, r) {
  if (a === 'cx-guide') {
    (async () => {
      const guide = await loadGuide();
      await saveGuide({ ...guide, instructions: withContextSection(guide.instructions) });
      ctx.toast('Added “The card’s context” to your Agent guide.', () => saveGuide(guide));
    })().catch(fail);
    return true;
  }
  const item = r && WK.itemOf(r), n = contextOfItem(item).notes.find(x => x.id === el.closest('[data-note]')?.dataset.note);
  if (!n) return false;
  switch (a) {
    case 'cx-fold': open.has(n.id) ? open.delete(n.id) : open.add(n.id); ctx.renderMain(); document.querySelector(`.cx-note[data-note="${CSS.escape(n.id)}"] .cx-head`)?.focus({ preventScroll: true }); return true;
    case 'cx-discuss': ctx.discuss(r, { note: n.id, title: n.title, quote: n.text }); return true;
    case 'cx-from': ctx.openChat(r, n.chatId, n.msg); return true;
    case 'cx-forget': CR.forget(item.id, n.id).then(undo => undo && ctx.toast(`Forgotten: ${ctx.esc(n.title)}`, undo), fail); return true;
  }
  return false;
}
