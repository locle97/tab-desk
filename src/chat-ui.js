// The chat on an open card: you and the card's agents. Messages, what an agent is doing now, its answers
// (formatted: lib/markdown.js), and the composer: "@" picks an agent, its model, "Look only" or "Can change files", images you paste.
// History lists the card's earlier chats.
// Rules: lib/chat.js. Storage: lib/chat-run.js. The background page sends the messages.

import { CHATS_KEY, OLD_KEY, MAX_IMAGES, chatLine, chatUsage, findChats, chatResolved, canResolve, syncChat, runsOfChat, sessionFor, chatWait, answerParts, yesNo, canFix, wantsEdit, defaultAgent, defaultEdit, defaultModel, starters, saveOf, savedBy } from './lib/chat.js';
import { hasContext, notesIn } from './lib/context.js';
import { contextOfItem } from './context-ui.js';
import * as CR from './lib/chat-run.js';
import * as IM from './lib/images.js';
import * as WR from './lib/work-run.js';
import * as AR from './lib/agent-runs.js';
import * as AI from './lib/ai.js';
import * as AG from './agents-ui.js';
import * as WK from './work-ui.js';
import { LIVE, LEVELS, MAX_MESSAGE, inCloud, MODEL_SUBS, modelName, money, tokens, doingOf, doingDetail, askOf } from './lib/agents.js';
import { askWords } from './lib/allowed.js';
import { parseMention, mentionAt, matchAgents, treeIn, startBranch, pickBranches } from './lib/work.js';
import { markdown, plain } from './lib/markdown.js';
import { prKey } from './lib/pr.js';

let ctx = null;
let chats = {};
let older = {};                // item id → its earlier chats
let prCache = {};
const pickedAgent = new Map(); // group id → the agent you picked for the next message
const pickedEdit = new Map();  // group id → may it change files, when you switched it
const pickedModel = new Map(); // group id → { agent id: the model you picked for it in this chat }
const stepsOpen = new Set();   // answers (or runs that work) with their steps shown
const waiting = new Map();     // group id → a message that waits for you to give a folder
const answered = new Set();    // answers whose buttons you used or put away
const listing = new Set();     // groups whose chat shows its History
const added = new Map();       // group id → { images, about } that go with the next message
const given = new Set();       // messages whose "See what it got" is open
const wideAsks = new Set();    // permission questions with "everything of this server" ticked
const answering = new Set();   // permission questions you just answered
let menu = null;               // { gid, query, i, at } the open agent picker, { gid, model: true, i } the model picker, or { gid, branch: true, query, i } the branch picker
let toBottom = true;           // the next draw goes to the end of the chat

const SVG = (d, w = 1.7) => `<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="${w}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${d}</svg>`;
const ICO = {
  send: SVG('<path d="M12 19V5M6 11l6-6 6 6"/>', 2.2), stop: '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><rect x="5" y="5" width="14" height="14" rx="2.5" fill="currentColor"/></svg>', down: SVG('<path d="m7 10 5 5 5-5"/>'),
  clock: SVG('<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>'), find: SVG('<circle cx="11" cy="11" r="6.5"/><path d="m20 20-4.2-4.2"/>'), x: SVG('<path d="m6 6 12 12M18 6 6 18"/>', 2.4),
  img: SVG('<rect x="3.5" y="5" width="17" height="14" rx="2.5"/><circle cx="9" cy="10" r="1.6"/><path d="m5 17.5 5-4.5 3 2.5 3-3 4 4"/>'), page: SVG('<circle cx="12" cy="12" r="8.5"/><path d="M3.5 12h17M12 3.5c3 3 3 14 0 17M12 3.5c-3 3-3 14 0 17"/>', 1.5),
  cloud: SVG('<path d="M7 18.5a4.5 4.5 0 0 1-.6-8.96 6 6 0 0 1 11.5 1.55A3.75 3.75 0 0 1 17.5 18.5z"/>'),
  note: SVG('<path d="M6.5 4h11v16l-5.5-4-5.5 4z"/>'),
  ok: SVG('<path d="m5 12.5 4.5 4.5L19 7.5"/>', 2.2),
  eye: SVG('<path d="M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12z"/><circle cx="12" cy="12" r="2.8"/>'), pen: SVG('<path d="M4 20l1-4L16.5 4.5l3 3L8 19z"/>'),
};

export async function initChat(c) {
  ctx = c;
  const got = await chrome.storage.local.get([CHATS_KEY, OLD_KEY, 'prBadges']);
  chats = got[CHATS_KEY] || {}; older = got[OLD_KEY] || {}; prCache = got.prBadges || {};
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area !== 'local') return;
    if (ch.prBadges) prCache = ch.prBadges.newValue || {};
    if (ch[CHATS_KEY]) chats = ch[CHATS_KEY].newValue || {};
    if (ch[OLD_KEY]) older = ch[OLD_KEY].newValue || {};
    if (ch[CHATS_KEY] || ch[OLD_KEY]) ctx.renderBoardIfShown();
  });
  WK.fields.chat = { input: onInput, key: onKey };
  // You're marking text in an answer: the redraw waits until you let go of it.
  document.addEventListener('selectionchange', () => { if (held && !selecting()) { held = false; ctx.renderBoardIfShown(); } });
  document.addEventListener('pointerdown', e => { if (menu && !e.target.closest('.ch-menu, .ch-who, .ch-model, .ch-branch')) { menu = null; document.querySelector('.ch-menu')?.remove(); } });
  document.addEventListener('paste', onPaste);
  document.addEventListener('change', e => { if (e.target.matches?.('[data-permwide]')) { const q = e.target.closest('[data-ask]').dataset.ask; e.target.checked ? wideAsks.add(q) : wideAsks.delete(q); } if (e.target.matches?.('[data-chpics]')) { const r = rowOfEl(e.target); if (r) addImages(r, [...e.target.files]); } });
  // Marking words in the chat offers to save them.
  document.addEventListener('pointerup', e => { if (!e.target.closest?.('.ch-mark')) setTimeout(offerSave); });
  document.addEventListener('keyup', e => { if (e.shiftKey || e.key === 'Shift') offerSave(); });
  document.addEventListener('selectionchange', () => { if (!selecting()) hideMark(); });
  document.addEventListener('scroll', hideMark, true);
  setInterval(watching, 5000);
}

let held = false;
function selecting() { const s = document.getSelection(); return !!s && !s.isCollapsed && !!s.anchorNode?.parentElement?.closest('.ch-log'); }
/** True while text in the chat is marked: a redraw would lose it. */
export const hold = () => (held = selecting());

/* ---------- saving to the card's context ---------- */

let mark = null;
const hideMark = () => { mark?.remove(); mark = null; };
/** A button at the words you marked: save them to the context. */
function offerSave() {
  hideMark();
  if (!selecting()) return;
  const s = document.getSelection(), quote = s.toString().trim(), from = s.anchorNode.parentElement, to = s.focusNode?.parentElement;
  const r = rowOfEl(from);
  if (quote.length < 3 || !r || to?.closest('.ch-log') !== from.closest('.ch-log')) return;
  const { chat } = chatOf(r), said = [from, to].map(n => n.closest('[data-msg]')?.dataset.msg).find(id => chat.msgs.some(m => m.id === id && m.state !== 'queued'));
  if (!said || !targetOf(r, chat)) return;
  const box = s.getRangeAt(0).getBoundingClientRect(), log = from.closest('.ch-log').getBoundingClientRect();
  mark = document.createElement('button');
  mark.type = 'button'; mark.className = 'ch-mark'; mark.innerHTML = `${ICO.note}Save to context`; mark.title = 'The agent writes this down for later chats on this card';
  document.body.append(mark);
  const top = box.top - mark.offsetHeight - 8;
  mark.style.top = `${Math.max(8, top < log.top ? Math.min(box.bottom + 8, log.bottom - mark.offsetHeight - 8) : top)}px`;
  mark.style.left = `${Math.max(8, Math.min(box.left + box.width / 2 - mark.offsetWidth / 2, innerWidth - mark.offsetWidth - 8))}px`;
  mark.onpointerdown = e => e.preventDefault(); // keeps the words marked
  mark.onclick = () => { hideMark(); document.getSelection().removeAllRanges(); saveToContext(r, { of: said, quote, marked: true }); };
}
/** Have the agent that said it write it down, in its own session, as it's allowed now. save: { of, quote, marked }. */
function saveToContext(r, save) {
  const { chat } = chatOf(r), m = chat.msgs.find(x => x.id === save.of);
  const agent = (m?.from === 'agent' && AG.agentList().find(a => a.id === m.agentId)) || targetOf(r, chat);
  return sendMessage(r, 'Save to context', { agent, keep: true, save });
}

/** What an answer put in the context: a line each. */
function wroteHtml(m, item) {
  const esc = ctx.esc, has = id => contextOfItem(item).notes.some(n => n.id === id);
  const line = (says, title, acts = '', cls = '') => `<div class="ch-wrote${cls}" role="status">${ICO.note}<span>${says}${title ? ` <b>${esc(title)}</b>` : ''}</span>${acts}</div>`;
  const see = (id = '') => `<button class="link" data-act="cx-show" data-note="${esc(id)}" type="button">Open</button>`;
  return m.wrote.map((w, i) => {
    if (w.undone) return '';
    const undo = btn('unwrite', 'Undo', { cls: 'link', data: ` data-wrote="${esc(m.id)}" data-i="${i}"` });
    if (w.op === 'now') return line('Updated in context:', 'Where it stands', see());
    if (w.op === 'secret') return line('Not saved, since it looks like it holds a secret:', w.title, '', ' no');
    if (w.op === 'forget') return line(w.full ? 'Dropped, since the context was full:' : 'Dropped from context:', w.title, has(w.id) ? '' : undo, ' no');
    return line(w.again ? 'Updated in context:' : 'Saved to context:', w.title, has(w.id) ? see(w.id) + undo : '');
  }).join('') || (m.wrote.length ? '' : line('The context already says this.', '', see()));
}
/** Under a message: what you asked to save from it, on its way or done. */
function savesHtml(m, { chat, item, waitOf }) {
  const esc = ctx.esc;
  return chat.msgs.filter(x => x.save?.of === m.id).map(x => {
    const got = savedBy(chat, x), wait = waitOf(x);
    if (got) return saveOf(chat, got) && got.wrote ? wroteHtml(got, item) : '';
    if (x.state === 'failed') return `<div class="ch-wrote no" data-msg="${esc(x.id)}">${ICO.note}<span class="bad">${esc(x.error)}</span>${btn('again', 'Try again', { cls: 'link' })}${btn('unsay', 'Remove', { cls: 'link' })}</div>`;
    if (wait) return `<div class="ch-wrote no" data-msg="${esc(x.id)}">${ICO.note}<span>${esc(wait.text)}</span>${wait.why === 'folder' ? btn('anyway', 'Save anyway', { cls: 'link' }) : ''}${btn('unsay', 'Cancel', { cls: 'link' })}</div>`;
    return `<div class="ch-wrote now" role="status">${SPIN}<span>${esc(x.agentName)} is writing the note</span></div>`;
  }).join('');
}

/* ---------- the card's chat now ---------- */

const groupOf = r => ({ id: r.g.id, name: r.name });
/** The chat as it is this moment: what's stored, plus what the runs said since. */
function chatOf(r) {
  const item = WK.itemOf(r);
  return { item, chat: syncChat(item && chats[item.id], item, AG.allRuns()) };
}
const contextOf = r => WR.contextOfTabs(r.g.tabs, prCache, ctx.titleOf);
/** Runs the chat tells about; the card shows the others apart. */
export const toldRuns = r => { const { item, chat } = chatOf(r); return [chat, ...oldOf(item)].flatMap(c => runsOfChat(c, item, AG.allRuns())).map(x => x.id); };
const oldOf = item => (item && older[item.id]) || [];
/** The card's chats, the open one first. */
export const chatsOf = r => { const { item, chat } = chatOf(r); return [chat, ...oldOf(item)]; };
/** Open one of the card's chats at a message. */
export function showChat(r, chatId, msgId) {
  const { item, chat } = chatOf(r);
  listing.delete(r.g.id);
  const go = () => {
    // A note you had saved shows under the answer it's about.
    const c = chatsOf(r).find(x => x.id === chatId), m = c?.msgs.find(x => x.id === msgId), id = (m && saveOf(c, m)?.save.of) || msgId;
    ctx.renderMain();
    requestAnimationFrame(() => document.querySelector(`.ch-log [data-msg="${CSS.escape(id)}"]`)?.scrollIntoView({ block: 'start' }));
  };
  if (chat.id === chatId) return go();
  CR.openChat(item.id, chatId).then(async () => { ({ all: chats, old: older } = await CR.loadChats()); go(); }).catch(fail);
}
/** Open the chat an agent answered in (a click on its notification). */
export function showRun(r, runId) {
  const { item } = chatOf(r), c = oldOf(item).find(x => runsOfChat(x, item, AG.allRuns()).some(y => y.id === runId));
  listing.delete(r.g.id);
  if (c) { toBottom = true; CR.openChat(item.id, c.id).catch(fail); }
}

/** Tell the background page which chat you have in front of you, so it doesn't notify you of what you're reading. */
export function watching() {
  const el = document.hasFocus() && document.querySelector('.ch-log:not([hidden])');
  if (!el || !el.offsetParent) return;
  const r = ctx.rowsNow().find(x => x.g.id === +el.dataset.gid);
  if (!r) return;
  const { item, chat } = chatOf(r);
  chrome.storage.session.set({ [AR.WATCHING_KEY]: { at: Date.now(), runs: runsOfChat(chat, item, AG.allRuns()).map(x => x.id) } }).catch(() => {});
}

const targetOf = (r, chat) => AG.agentList().find(a => a.id === pickedAgent.get(r.g.id)) || defaultAgent(chat, AG.agentList());
/** Where the agent you write to runs, for sessionFor: in the cloud, from the branch you picked. */
const whereOf = (r, agent) => (inCloud(agent) ? { cloud: true, branch: pickedBranch.get(r.g.id) || '' } : {});
const editOf = (r, chat, item, agent) => pickedEdit.get(r.g.id) ?? (agent ? defaultEdit(chat, agent, item && sessionFor(chat, item, AG.allRuns(), agent.id, whereOf(r, agent))) : false);
const modelOf = (r, chat, item, agent) => pickedModel.get(r.g.id)?.[agent.id] || defaultModel(chat, agent, item && sessionFor(chat, item, AG.allRuns(), agent.id, whereOf(r, agent)));

/* ---------- drawing ---------- */

const mins = ms => { const s = Math.max(0, Math.round(ms / 1000)); return s < 60 ? `${s} s` : s < 3600 ? `${Math.round(s / 60)} min` : `${Math.floor(s / 3600)} h ${Math.round(s % 3600 / 60)} min`; };
const clock = at => { const d = new Date(at), t = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); return d.toDateString() === new Date().toDateString() ? t : `${d.toLocaleDateString([], { day: 'numeric', month: 'short' })}, ${t}`; };
const btn = (act, label, { cls = 'btn sm', data = '', title = '' } = {}) => `<button class="${cls}" data-act="ch-${act}" type="button"${data}${title ? ` title="${ctx.esc(title)}"` : ''}>${label}</button>`;
const agentOf = m => AG.agentList().find(a => a.id === m.agentId) || { name: m.name || m.agentName, color: 'grey' };
const stepList = steps => `<ol class="ch-steps">${steps.map(s => `<li class="${['say', 'ok', 'no'].includes(s.kind) ? s.kind : ''}${s.failed ? ' failed' : ''}">${ctx.esc(s.text)}${s.denied ? ' <em>not allowed</em>' : s.failed ? ' <em>failed</em>' : ''}</li>`).join('')}</ol>`;

export function chatHtml(r) {
  const esc = ctx.esc, id = r.g.id;
  const { item, chat } = chatOf(r);
  if (listing.has(id)) return historyHtml(r, item, chat);
  const agents = AG.agentList(), runs = AG.allRuns();
  const mine = runsOfChat(chat, item, runs), live = mine.filter(x => LIVE.has(x.status));
  const c = contextOf(r), repo = WR.repoOf(c);
  const agent = targetOf(r, chat);
  // "Save to context" and its answer show under what is saved, not as talk.
  const saved = m => (m.save ? chat.msgs.some(x => x.id === m.save.of) : !!saveOf(chat, m) && chat.msgs.some(x => x.id === saveOf(chat, m).save.of));
  const msgs = chat.msgs.filter(m => !saved(m)), last = msgs.at(-1);
  // What still waits comes after what's being worked on.
  const isWaiting = m => m.from === 'you' && ['queued', 'sending', 'failed'].includes(m.state);
  const at = msgs.findIndex(isWaiting), cut = at < 0 ? msgs.length : at;
  const said = msgs.slice(0, cut), rest = msgs.slice(cut);
  const waitOf = m => (m.state === 'queued' ? chatWait(m, { chat, item, runs, agents }) : null);
  const starting = rest.filter(m => m.state === 'sending' || (m.state === 'queued' && !waitOf(m)));
  const joining = m => m.joined && live.some(x => x.id === m.runId && !(x.taken || []).includes(m.id));
  // An agent that only writes a note says so there too, unless it asks something.
  const noting = x => {
    if (askOf(x)) return false;
    const open = chat.msgs.filter(y => y.from === 'you' && !savedBy(chat, y) && (y.runId === x.id || (y.state === 'sending' && y.agentId === x.agentId)));
    return open.length > 0 && open.every(y => y.save && saved(y));
  };
  const log = [
    ...said.map(m => (m.from === 'you' ? yours(m, joining(m) ? `${esc(m.agentName)} reads this after its current step` : '', { chat, item, waitOf }) : theirs(m, { repo, last: m === last && !live.length, r, chat, item, waitOf }))),
    ...live.filter(x => !noting(x)).map(x => working(x, live.length > 1)),
    ...rest.map(m => { const w = waitOf(m); return yours(m, w ? `${esc(w.text)}${w.why === 'folder' ? ` ${btn('anyway', 'Send anyway', { cls: 'link' })}` : ''} ${btn('unsay', 'Cancel', { cls: 'link' })}` : m.state === 'failed' ? `<span class="bad">${esc(m.error)}</span> ${btn('again', 'Try again', { cls: 'link' })} ${m.noTree ? `${btn('infolder', IN_FOLDER, { cls: 'link', title: IN_FOLDER_SAYS })} ` : ''}${btn('unsay', 'Remove', { cls: 'link' })}` : '', { chat, item, waitOf }); }),
    ...starting.filter(m => !live.some(x => x.agentId === m.agentId)).map(m => entry(agentOf(m), '', `<div class="ch-now" role="status">${SPIN}<span>Starting…</span></div>`, `s-${m.id}`)),
  ];
  const n = r.g.tabs.length;
  const empty = `<div class="ch-empty"><p class="h">What do you want to know or get done?</p>
    <p class="s">${hasContext(contextOfItem(item)) ? `The agent starts with this card’s context${n ? ' and tabs' : ''}.` : n ? `The agent gets this card’s ${n === 1 ? 'tab, and what you noted about it' : `${n} tabs, and what you noted about them`}.` : 'Open tabs in this group, and the agent gets them too.'}</p>
    ${starters(c, { failing: p => prCache[prKey(p.repo, p.number)]?.data?.ci?.state === 'fail' }).map(q => `<button type="button" data-act="ch-idea">${esc(q)}</button>`).join('')}</div>`;
  return `<section class="ch" data-gid="${id}" aria-label="Chat">
    <div class="ch-log" data-gid="${id}" role="log" aria-live="polite" tabindex="-1"><div class="ch-in">${chat.reopened && !chatResolved(chat) && log.length && last.at < chat.reopened ? `<p class="ch-old">This chat is from ${esc(dayOf(last.at))}. Write a message to go on with it: the agents know what was said.</p>` : ''}${log.length ? log.join('') : empty}${canResolve(chat, item, runs) ? `<div class="ch-done">${btn('resolve', `${ICO.ok}Resolve`, { title: RESOLVE })}</div>` : chatResolved(chat) ? '<p class="ch-old">You resolved this chat. Write a message to open it again.</p>' : ''}</div></div>
    ${composer(r, { chat, item, agent, live })}
  </section>`;
}
const RESOLVE = 'You’re done with this. It leaves the card, and the chat stays under History.';
/** Resolve on the board, once no agent works on the card. */
export function resolveOnCard(r) {
  const { chat } = chatOf(r);
  if (AG.runsOf(r.name).some(x => LIVE.has(x.status)) || chat.msgs.some(m => m.state === 'queued' || m.state === 'sending')) return '';
  return btn('resolve', `${ICO.ok}Resolve`, { cls: 'wk-resolve', title: RESOLVE, data: ` data-card aria-label="Resolve the chat on ${ctx.esc(r.name)}"` });
}
/** "today", "yesterday" or "18 December". */
const dayOf = at => { const d = new Date(at), y = new Date(); if (d.toDateString() === y.toDateString()) return 'today'; y.setDate(y.getDate() - 1); return d.toDateString() === y.toDateString() ? 'yesterday' : d.toLocaleDateString([], { day: 'numeric', month: 'long', ...(d.getFullYear() !== new Date().getFullYear() && { year: 'numeric' }) }); };
const cap = s => s[0].toUpperCase() + s.slice(1);

/** The card's chats, newest first, with a search. */
function historyHtml(r, item, chat) {
  const esc = ctx.esc, id = r.g.id, key = `chFind-${id}`, q = WK.draftOf(key);
  const list = findChats([chat, ...oldOf(item)], q), runs = AG.allRuns();
  return `<section class="ch ch-hist" data-gid="${id}" aria-label="History">
    <div class="ch-find">${ICO.find}<input type="search" id="${key}" data-wk="chat" data-chq value="${esc(q)}" placeholder="Search this card’s chats" aria-label="Search this card’s chats" spellcheck="false" autocomplete="off"></div>
    <div class="ch-list">${list.map(c => {
    const l = chatLine(c, q), busy = runsOfChat(c, item, runs).filter(x => LIVE.has(x.status)).map(x => x.name), open = c === chat;
    return `<div class="ch-line"><button type="button" data-act="ch-open" data-chat="${open ? '' : esc(l.id)}"><b>${esc(l.title)}</b>${l.snip ? `<span>${esc(l.snip)}</span>` : ''}<span>${chatResolved(c) ? `<i class="ch-ok">${ICO.ok}Resolved</i> ` : ''}${esc(cap(dayOf(l.at)))}${l.who.length ? `, with ${esc(l.who.join(' and '))}` : ''}${busy.length ? `, <em>${esc(busy.join(' and '))} ${busy.length > 1 ? 'are' : 'is'} working</em>` : ''}</span></button>${open ? '<span class="ch-open-now">Open now</span>' : btn('del', 'Delete', { cls: 'link', data: ` data-chat="${esc(l.id)}"` })}</div>`;
  }).join('') || `<p class="ch-aside">${q ? 'No chat on this card says that.' : 'No chats on this card yet.'}</p>`}</div>
  </section>`;
}
const SPIN = '<span class="ai-spin" aria-hidden="true"></span>';

function yours(m, under, o) {
  const esc = ctx.esc;
  if (m.todo) return `<div class="ch-task" data-msg="${esc(m.id)}"><span>Task for ${esc(m.agentName)}</span> ${esc(plain(m.text) || 'Work on this card')}</div>`;
  const text = esc(m.text).replace(/https?:\/\/[^\s<]+[^\s<.,;:!?)]/g, u => `<a href="${u}" target="_blank" rel="noreferrer noopener">${u}</a>`);
  return `<div class="ch-you" data-msg="${esc(m.id)}">${(m.images || []).map(i => picture(i)).join('')}${m.about?.note ? `<div class="ch-under">On the note: ${esc(m.about.title)}</div>` : m.about ? `<div class="ch-under">About: <a href="${esc(m.about.url)}" target="_blank" rel="noreferrer noopener" title="${esc(m.about.url)}">${esc(m.about.title || m.about.url)}</a>${m.about.quote ? `<q>${esc(short(m.about.quote, 200))}</q>` : ''}</div>` : ''}${text ? `<div class="ch-bubble" title="To ${esc(m.agentName)}, ${esc(clock(m.at))}">${text}</div>` : ''}${under ? `<div class="ch-under">${under}</div>` : ''}</div>${savesHtml(m, o)}${m.got ? gotHtml(m, o) : ''}`;
}
const short = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trim()}…` : s);
/** What an agent was given when it came into the chat: a quiet line, the rest on a click. */
function gotHtml(m, { chat }) {
  const esc = ctx.esc, g = m.got, open = given.has(m.id), n = (k, one, many = `${one}s`) => `${k} ${k === 1 ? one : many}`;
  const seen = new Set([...(chat.opened?.[m.runId] || []), ...notesIn(AG.allRuns().find(x => x.id === m.runId)?.steps)]);
  return `<div class="ch-got" data-msg="${esc(m.id)}"><span>${esc(m.agentName)} ${!g.msgs ? 'started with this card’s context.' : `${g.again ? 'started again' : 'joined'} and got this whole chat${g.context ? ' and the card’s context' : ''}.`}</span> ${btn('got', open ? 'Hide' : 'See what it got', { cls: 'link', data: ` aria-expanded="${open}"` })}
    ${open ? `<ul>${firstInputLi(m, chat)}${g.context ? ctxLis(g.context, seen) : ''}${!g.msgs ? '' : `<li>${g.msgs === 1 ? 'The earlier message' : `All ${g.msgs} earlier messages`}, word for word</li>`}${g.images ? `<li>${n(g.images, 'image')} from the chat, as ${g.images === 1 ? 'a file' : 'files'} it can open</li>` : ''}${g.tabs ? `<li>The card’s ${n(g.tabs, 'tab')}</li>` : ''}<li>Your Agent guide, and what agents remember about this folder</li></ul>` : ''}</div>`;
}

/** How large the agent's first input was, whole: Claude Code adds a lot of its own to what the chat gives. */
function firstInputLi(m, chat) {
  const n = m.got.tokens;
  if (n) return `<li class="ch-first"><b>First input: ${n.toLocaleString()} tokens</b><span>Your message and what’s listed here, plus what Claude Code adds to every new session: its own instructions and tools, your CLAUDE.md, plugins, skills and MCP servers. Files it opened after that aren’t in it.</span></li>`;
  const started = chat.msgs.some(x => x.from === 'agent' && x.runId === m.runId);
  return `<li class="ch-first"><b>First input: ${started ? 'not counted' : 'counting…'}</b>${started ? '<span>Chats started with helper 1.13.0 or newer show how many tokens it was.</span>' : ''}</li>`;
}

/** Where the card stood, and the notes it could open; seen: those it did. */
const ctxLis = (c, seen) => `${c.now ? `<li>Where it stands: ${ctx.esc(plain(c.now))}</li>` : ''}${c.notes.length ? `<li>The notes’ titles, to open the ones it needs<div class="ch-notes">${c.notes.map(n => `<div><span>${ctx.esc(n.title)}</span>${seen.has(n.id) ? '<b>Opened</b>' : ''}</div>`).join('')}</div></li>` : ''}`;

/* ---------- images ---------- */

const urls = new Map(); // image id → its object URL ('' while it loads, null when it's gone)
function urlOf(id) {
  if (!urls.has(id)) {
    urls.set(id, '');
    IM.loadImage(id).catch(() => null).then(b => {
      urls.set(id, b ? URL.createObjectURL(b) : null);
      for (const n of document.querySelectorAll(`[data-chpic="${CSS.escape(id)}"]`)) if (b) { n.src = urls.get(id); n.closest('a')?.setAttribute('href', n.src); } else n.closest('.ch-pic').replaceWith('This image is no longer kept.');
    });
  }
  return urls.get(id);
}
/** A picture in the chat; a click opens it whole. */
function picture(i) {
  const u = urlOf(i.id);
  if (u === null) return '<span class="ch-under">This image is no longer kept.</span>';
  // Its size is set before it loads, so the chat doesn't jump.
  const k = Math.min(1, 260 / i.w, 200 / i.h);
  return `<a class="ch-pic"${u ? ` href="${u}"` : ''} target="_blank" title="Open the image"><img data-chpic="${ctx.esc(i.id)}"${u ? ` src="${u}"` : ''} width="${Math.round(i.w * k)}" height="${Math.round(i.h * k)}" alt="The image you sent"></a>`;
}
const addedTo = id => added.get(id) || { images: [], about: null };
const setAdded = (id, p) => { const a = { ...addedTo(id), ...p }; if (a.images.length || a.about) added.set(id, a); else added.delete(id); };
function onPaste(e) {
  const el = e.target.closest?.('.ch-field textarea');
  const files = [...(e.clipboardData?.files || [])].filter(f => f.type.startsWith('image/'));
  // Copied cells or text come with a picture of themselves: the words are what you want.
  if (!el || !files.length || e.clipboardData.getData('text/plain').trim()) return;
  e.preventDefault();
  addImages(rowOfEl(el), files);
}
async function addImages(r, files) {
  const id = r.g.id;
  for (const f of files) {
    if (addedTo(id).images.length >= MAX_IMAGES) { ctx.toast(`Up to ${MAX_IMAGES} images go with one message.`); break; }
    try { const i = await IM.saveImage(f); setAdded(id, { images: [...addedTo(id).images, i] }); } catch (e) { fail(e); }
  }
  focus(id);
}
/** Put a page (and the words marked on it) in the next message: { url, title, quote }; or a note of the context: { note, title, quote }. */
export function attachPage(r, about) { listing.delete(r.g.id); setAdded(r.g.id, { about }); }
function addedHtml(id) {
  const esc = ctx.esc, { images, about } = addedTo(id);
  return `${about?.note ? `<div class="ch-about">${ICO.note}<span title="${esc(about.quote)}">${esc(about.title)}</span>${btn('no-page', ICO.x, { cls: 'ch-x', title: 'Don’t send the note' })}</div>` : about ? `<div class="ch-about">${ICO.page}<span title="${esc(about.url)}">${about.quote ? `“${esc(short(about.quote, 160))}”` : esc(about.title || about.url)}</span>${btn('no-page', ICO.x, { cls: 'ch-x', title: 'Don’t send the page' })}</div>` : ''}${images.length ? `<div class="ch-thumbs">${images.map(i => `<span class="ch-pic"><img data-chpic="${esc(i.id)}"${urlOf(i.id) ? ` src="${urlOf(i.id)}"` : ''} alt="An image to send">${btn('no-pic', ICO.x, { cls: 'ch-x', title: 'Remove the image', data: ` data-pic="${esc(i.id)}"` })}</span>`).join('')}</div>` : ''}`;
}
const entry = (a, meta, body, key) => `<article class="ch-msg" data-msg="${ctx.esc(key)}">${AG.avatar(a)}<div class="ch-body"><header><b>${ctx.esc(a.name)}</b>${meta ? `<span>${meta}</span>` : ''}</header>${body}</div></article>`;

/** An agent at work: what it does right now, and what it did so far when you ask. */
function working(x, several) {
  const esc = ctx.esc, key = `live-${x.id}`, open = stepsOpen.has(key);
  const from = Math.max(x.answers?.at(-1)?.at || 0, 0);
  const steps = (x.steps || []).filter(s => s.kind !== 'you' && s.at > from);
  const said = [...steps].reverse().find(s => s.kind === 'say');
  const detail = doingDetail(x), ask = askOf(x), asks = ask && !answering.has(ask.id);
  const told = steps.filter(s => s.kind === 'ok' || s.kind === 'no').slice(-4);
  return entry(agentOf(x), '', `${said ? `<p class="ch-aside">${esc(plain(said.text))}</p>` : ''}${told.length ? `<ul class="ch-told">${told.map(s => `<li class="${s.kind}">${s.kind === 'ok' ? ICO.ok : ICO.x}<span>${esc(s.text)}</span></li>`).join('')}</ul>` : ''}${asks ? permHtml(x, ask) : `<div class="ch-now">${SPIN}<b role="status">${esc(ask ? 'Going on' : doingOf(x))}</b>${detail && !ask ? `<span title="${esc(detail)}">${esc(detail)}</span>` : ''}</div>`}
    <div class="ch-tools">${steps.length ? btn('steps', `${steps.length} ${steps.length === 1 ? 'step' : 'steps'} so far`, { cls: 'link', data: ` aria-expanded="${open}" data-key="${esc(key)}"` }) : ''}${several ? btn('stop', 'Stop', { cls: 'link', data: ` data-run="${esc(x.id)}"` }) : ''}</div>${open ? stepList(steps) + AG.terminalLink(x) : ''}`, key);
}

/** A working agent asks whether it may use a tool. It waits until you answer, or write to it. */
function permHtml(x, ask) {
  const esc = ctx.esc, w = askWords(ask, x.name), more = x.asks.length - 1;
  const b = (say, label, cls = 'btn sm') => btn('perm', label, { cls, data: ` data-say="${say}"` });
  return `<div class="ch-box ask perm" role="group" aria-label="${esc(w.title)}" data-run="${esc(x.id)}" data-ask="${esc(ask.id)}"><b role="status">${esc(w.title)}</b>
    ${w.what ? `<p>${esc(w.what)}</p>` : ''}${w.cmd ? `<pre>${esc(w.cmd)}</pre>` : ''}${w.detail.length ? `<dl>${w.detail.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>` : ''}
    <div class="ch-acts">${b('once', 'Allow once', 'btn sm primary')}${w.always || w.all ? b('always', 'Always allow') : ''}${b('no', 'Don’t allow')}</div>
    ${w.scope ? `<p class="s">${esc(w.scope)}</p>` : ''}${w.all ? `<label><input type="checkbox" data-permwide${wideAsks.has(ask.id) ? ' checked' : ''}><span>${esc(w.all)}</span></label>` : ''}${more ? `<p class="s">${more === 1 ? 'One more question' : `${more} more questions`} after this.</p>` : ''}</div>`;
}

/** A cloud agent started, or got a message. Its answers are at claude.ai/code. */
function cloudMsg(m) {
  const esc = ctx.esc, c = m.cloud, url = /^https:\/\/claude\.ai\/code\//.test(c.url) ? c.url : 'https://claude.ai/code';
  return entry(agentOf(m), `<time title="${esc(new Date(m.at).toLocaleString())}">${esc(clock(m.at))}</time>`, `<div class="ch-box cloud"><b>${ICO.cloud}${c.say === 'started' ? 'Started in the cloud' : 'Sent to its cloud session'}</b>
    ${c.say === 'started' ? `<p>From <code>${esc(c.branch)}</code>${c.push ? (c.push === c.branch ? ', and it pushes there.' : `. It pushes to <code>${esc(c.push)}</code>.`) : '. It only looks.'}</p>${c.sure ? '' : `<p class="bad">Claude Code didn’t confirm the commit. Check the branch in the session.</p>`}` : ''}
    <div class="ch-acts"><a class="btn sm" href="${esc(url)}" target="_blank" rel="noopener">Read its answer at claude.ai</a></div></div>`, m.id);
}

const IN_FOLDER = 'Work in my folder instead', IN_FOLDER_SAYS = 'No worktree on this card, nor on new cards in this repo. You can change it on the card, under Tabs.';
/** An agent's answer. */
function theirs(m, { repo, last, r, chat, item, waitOf }) {
  if (m.cloud) return cloudMsg(m);
  const esc = ctx.esc, a = agentOf(m), p = answerParts(m.text), open = stepsOpen.has(m.id);
  const took = m.startedAt && m.at > m.startedAt ? mins(m.at - m.startedAt) : '';
  const steps = m.count ? `${m.count} ${m.count === 1 ? 'step' : 'steps'}${took ? ` in ${took}` : ''}` : '';
  const md = t => `<div class="md">${markdown(t, { repo })}</div>`;
  const next = p.next, can = last && !answered.has(m.id);
  const acts = [];
  if (can && p.question) {
    const ask = editOf(r, chat, item, a) ? false : wantsEdit(m, p);
    if (ask) acts.push(btn('allow', 'Allow changes', { cls: 'btn sm primary' }), btn('no', 'Not now'));
    else if (yesNo(p.question)) acts.push(btn('yes', 'Yes, go ahead', { cls: 'btn sm primary' }), btn('no', 'Not now'));
  } else if (can && m.error) {
    acts.push(btn('retry', m.stopped ? 'Continue' : 'Try again'));
    if (AG.allRuns().find(x => x.id === m.runId)?.treeFailed && !m.stopped) acts.push(btn('infolder', IN_FOLDER, { title: IN_FOLDER_SAYS }));
  }
  else if (can) {
    if (m.level === 'read' && (canFix(p) || wantsEdit(m, p))) acts.push(btn('fix', 'Fix it', { cls: 'btn sm primary', title: 'Let it change files, and do what it found' }));
    acts.push(...next.map(q => btn('next', esc(plain(q)), { cls: 'btn sm soft' })));
  }
  const tools = p.body || p.question ? `<div class="ch-tools">${btn('copy', 'Copy', { cls: 'link', title: 'Copy this answer as Markdown' })}${btn('save', `${ICO.note}Save to context`, { cls: 'link', title: 'The agent writes this down for later chats on this card' })}</div>` : '';
  return entry(a, `<time title="${esc(new Date(m.at).toLocaleString())}">${esc(clock(m.at))}</time>`, `
    ${steps ? `<div class="ch-tools top">${m.steps.length ? btn('steps', steps, { cls: 'link', data: ` aria-expanded="${open}" data-key="${esc(m.id)}"` }) : `<span>${steps}</span>`}</div>` : ''}${open ? stepList(m.steps) + AG.terminalLink(AG.allRuns().find(x => x.id === m.runId)) : ''}
    ${p.body ? md(p.body) : !p.question && !m.error && !p.notDone && !p.context.length ? '<p class="ch-aside">It finished without saying anything.</p>' : ''}
    ${p.notDone ? `<div class="ch-box bad"><b>Not done</b>${md(p.notDone)}</div>` : ''}
    ${m.error ? `<div class="ch-box${m.stopped ? '' : ' bad'}">${esc(m.error)}</div>` : ''}
    ${p.question ? `<div class="ch-box ask"><b>${esc(a.name)} needs you</b>${md(p.question)}</div>` : ''}
    ${p.facts.length ? `<div class="ch-learned">Remembered for next time: ${p.facts.map(f => esc(f)).join(' ')}</div>` : ''}
    ${m.wrote ? wroteHtml(m, item) : ''}${savesHtml(m, { chat, item, waitOf })}
    ${acts.length ? `<div class="ch-acts">${acts.join('')}</div>` : ''}${tools}`, m.id);
}

/* ---------- the composer ---------- */

function composer(r, { chat, item, agent, live }) {
  const esc = ctx.esc, id = r.g.id, key = `chMsg-${id}`;
  if (!agent) return `<div class="ch-compose"><p class="ch-aside">You have no agents. <button class="link" data-act="ch-agents" type="button">Add one in Settings</button></p></div>`;
  const draft = WK.draftOf(key), allow = editOf(r, chat, item, agent), model = modelOf(r, chat, item, agent);
  const lv = agent.level === 'read' ? 'edit' : agent.level;
  const working = live.some(x => x.agentId === agent.id);
  const plus = addedTo(id), full = !!(plus.images.length || plus.about);
  const hint = live.some(x => x.agentId === agent.id && askOf(x)) ? 'Or tell it what to do instead' : plus.about?.note ? 'Say what to change, or what to do with it' : plus.about && !working ? 'Ask about it' : working ? 'Add something while it works' : chat.msgs.length ? `Reply to ${agent.name}, or @ another agent` : 'Ask a question or say what to do. @ picks an agent.';
  const cloud = inCloud(agent) ? branchOf(r, chat, item, agent) : null;
  const stop = live.length === 1 && !draft.trim() && !full ? live[0] : null;
  return `<div class="ch-compose" data-gid="${id}">
    ${waiting.has(id) ? `<div class="wk-ask-folder"><label for="chFolder-${id}">Which folder on this computer should it work in? You’re asked once per card.</label><div class="wk-line"><input type="text" id="chFolder-${id}" data-wk="chat" data-chf list="chFolders" spellcheck="false" placeholder="~/code/app" value="${esc(WK.draftOf(`chFolder-${id}`))}">${btn('folder', 'Use this folder', { cls: 'btn sm primary' })}</div>${WK.folderOptions('chFolders')}</div>` : ''}
    ${menu?.gid === id ? (menu.model ? modelsHtml(r, chat, item, agent) : menu.branch ? (cloud ? branchesHtml(r, { ...cloudOf(r, item, agent), branch: cloud.branch }) : '') : menuHtml(agent)) : ''}
    ${cloud ? branchNote(r, cloud) : ''}<div class="ch-field${plus.images.length ? ' has' : ''}">${addedHtml(id)}<textarea id="${key}" data-wk="chat" rows="2" maxlength="${MAX_MESSAGE}" placeholder="${esc(hint)}" aria-label="Message to ${esc(agent.name)}">${esc(draft)}</textarea>
      <div class="ch-row"><button class="ch-who" data-act="ch-who" type="button" aria-haspopup="listbox" aria-expanded="${menu?.gid === id && !menu.model && !menu.branch}" title="Who gets your message. You can also type @">${AG.avatar(agent)}<span>${esc(agent.name)}</span>${ICO.down}</button>
        <button class="ch-model" data-act="ch-model" type="button" aria-haspopup="listbox" aria-expanded="${menu?.gid === id && !!menu.model}" title="The model that answers your next message" aria-label="Model: ${esc(modelName(model))}"><span>${esc(modelName(model))}</span>${ICO.down}</button>
        ${cloud ? branchButton(id, cloud) : ''}<button class="ch-mode${allow ? ' on' : ''}" data-act="ch-mode" type="button" aria-pressed="${allow}" title="${esc(allow ? `${LEVELS[lv].sub} Click for Look only.` : 'It reads and searches, and changes nothing. Click to let it change files.')}">${allow ? ICO.pen : ICO.eye}${allow ? '<span class="long">Can change files</span><span class="short">Can edit</span>' : '<span>Look only</span>'}</button>
        ${cloud ? '' : `<label class="ch-add" title="Add an image. ${esc(PASTE)} pastes one.">${ICO.img}<input type="file" data-chpics accept="image/png,image/jpeg,image/gif,image/webp" multiple aria-label="Add an image"></label>`}
        <span class="grow"></span>
        ${stop ? `<button class="ch-send stop" data-act="ch-stop" data-run="${esc(stop.id)}" type="button" title="Stop ${esc(stop.name)}" aria-label="Stop ${esc(stop.name)}">${ICO.stop}</button>` : `<button class="ch-send" data-act="ch-send" type="button" title="Send (Enter)" aria-label="Send">${ICO.send}</button>`}</div></div><div class="ch-foot">${usageHtml(chatUsage(chat, item, AG.allRuns(), agent.id, whereOf(r, agent)))}<p class="ch-keys">Enter sends. ${ALT}+Enter starts a new line.${cloud ? '' : ` ${PASTE} pastes an image.`}</p></div></div>`;
}
/* ---------- the branch a cloud agent starts from ---------- */

const pickedBranch = new Map();  // the branch you picked, per card
const cloudInfo = new Map();     // what the helper said of a folder and worktree: { at, info, error, asking }
/** What GitHub has for the card's repo. Asks the helper when it isn't known, or is over a minute old; the chat is drawn again when it answers. */
function cloudOf(r, item, agent, { fresh = false } = {}) {
  const folder = WR.folderFor(item, agent, AG.folderMap(), WR.repoOf(contextOf(r)));
  if (!folder) return {};
  const tree = treeIn(item, folder) || '', key = `${folder}\n${tree}`, got = cloudInfo.get(key) || {};
  if (!got.asking && (fresh || Date.now() - (got.at || 0) > 60000)) {
    const next = { ...got, asking: true };
    cloudInfo.set(key, next);
    AR.cloudBranches(folder, tree).then(info => ({ info, error: '' }), e => ({ info: got.info, error: e?.message || String(e) }))
      .then(x => { cloudInfo.set(key, { ...x, at: Date.now() }); ctx.renderBoardIfShown(); });
    return { ...next, folder, tree };
  }
  return { ...got, folder, tree };
}
/** The card's pull request, when it's one of the repo the agent works in. */
const prFor = (r, info) => { const pr = contextOf(r).prs[0]; return pr && (!info || pr.repo.toLowerCase() === info.repo.toLowerCase()) ? pr : null; };
/** The branch the next message's session is on: the session's you go on with, else what a new one starts from. '' while that isn't known. */
function branchOf(r, chat, item, agent) {
  const run = item && sessionFor(chat, item, AG.allRuns(), agent.id, { ...whereOf(r, agent), model: modelOf(r, chat, item, agent) });
  if (run) return { branch: run.cloud.branch, run };
  const c = cloudOf(r, item, agent), pr = prFor(r, c.info), picked = pickedBranch.get(r.g.id);
  // The pull request comes from another repo: starting from main instead would be the wrong code.
  if (!picked && c.info && pr?.head && !/^(merged|closed)$/.test(pr.state) && !c.info.branches.includes(pr.head)) return { ...c, branch: '', fork: pr.head };
  return { ...c, branch: pickedBranch.get(r.g.id) || startBranch(prFor(r, c.info), c.info) };
}
function branchButton(id, b) {
  const esc = ctx.esc, name = b.branch || (b.error || b.fork || !b.folder ? 'Pick a branch' : 'Finding the branch…');
  return `<button class="ch-branch" data-act="ch-branch" type="button" aria-haspopup="listbox" aria-expanded="${menu?.gid === id && !!menu.branch}" title="${esc(b.run ? `This session runs in the cloud and started from ${name}. Pick another branch to start a new one.` : `Runs in the cloud, from the newest commit of ${name} on GitHub. Click to pick another branch.`)}" aria-label="In the cloud, from the branch ${esc(name)}">${ICO.cloud}<span>${esc(name)}</span>${ICO.down}</button>`;
}
/** What the cloud won't have, before a new session starts. */
function branchNote(r, b) {
  const esc = ctx.esc, card = b.info?.card;
  if (b.run) return '';
  if (b.error && !b.info) return `<p class="ch-local bad">${esc(b.error)}</p>`;
  if (b.fork) return `<p class="ch-local bad">The pull request’s branch <code>${esc(b.fork)}</code> isn’t in ${esc(b.info.repo)} on GitHub, so it may come from a fork. Pick another branch, or an agent that runs on this computer.</p>`;
  if (!card || (!card.ahead && !card.dirty)) return '';
  const to = pushTarget(r, b), n = card.ahead === 1 ? '1 commit' : `${card.ahead} commits`;
  return `<p class="ch-local">${card.ahead ? `${n} on this computer ${card.ahead === 1 ? 'isn’t' : 'aren’t'} on GitHub, so the cloud won’t have ${card.ahead === 1 ? 'it' : 'them'}. ${b.pushing ? 'Pushing…' : btn('push', `Push to ${esc(to)}`, { cls: 'link' })}` : ''}${card.dirty ? ` Changes that aren’t committed stay on this computer.` : ''}</p>`;
}
/** Where the card's own commits go: its open pull request, else its worktree's branch. */
const pushTarget = (r, b) => { const pr = prFor(r, b.info); return pr?.head && !/^(merged|closed)$/.test(pr.state) && b.info.branches.includes(pr.head) ? pr.head : b.info.card.branch || b.info.card.own || `worktree-${b.tree}`; };
function branchesHtml(r, b) {
  const esc = ctx.esc, info = b.info, pr = prFor(r, info), list = menuList();
  menu.i = Math.max(0, Math.min(menu.i, list.length - 1));
  const tag = x => (x === pr?.head ? `#${pr.number}` : x === info?.card?.branch ? 'this card' : x === info?.def ? 'default' : '');
  const none = !b.folder ? 'Say which folder it works in first: send your message, and the chat asks.' : !info ? (b.error ? esc(b.error) : 'Reading the branches on GitHub…') : 'No branch with these words.';
  return `<div class="ch-menu branches" data-gid="${r.g.id}"><input type="text" id="chBranch-${r.g.id}" data-wk="chat" data-chb spellcheck="false" autocomplete="off" placeholder="Search branches" aria-label="Search branches" value="${esc(menu.query)}"><div role="listbox" aria-label="Start from">${list.map((x, i) => `<button type="button" role="option" tabindex="-1" data-act="ch-pick" data-branch="${esc(x)}" aria-selected="${i === menu.i}"><span><b title="${esc(x)}">${esc(x)}</b></span>${tag(x) || x === b.branch ? `<i>${[tag(x), x === b.branch && 'now'].filter(Boolean).map(esc).join(', ')}</i>` : ''}</button>`).join('')}</div>${list.length ? '' : `<p>${none}</p>`}</div>`;
}
function openBranches(r, b) {
  const id = r.g.id;
  menu = menu?.gid === id && menu.branch ? null : { gid: id, branch: true, query: '', i: 0 };
  if (!menu) { focus(id); return; }
  AI.requestNativeAccess();
  const { chat, item } = chatOf(r), agent = targetOf(r, chat);
  cloudOf(r, item, agent, { fresh: !b.info });
  ctx.renderMain();
  requestAnimationFrame(() => document.getElementById(`chBranch-${id}`)?.focus({ preventScroll: true }));
}
function pickBranch(r, branch) { menu = null; pickedBranch.set(r.g.id, branch); focus(r.g.id); }

/** Under the message box: how much the agent you write to holds of this chat, and what this chat has cost. */
function usageHtml({ cost, now, run }) {
  const esc = ctx.esc, high = now?.full >= 0.75, pct = Math.round((now?.full || 0) * 100);
  const why = now && `${now.window ? `${now.name} uses ${pct}% of what it can hold` : `${now.name} holds ${tokens(now.context)} tokens`}: what was said in this chat, and what it read for it. It reads all of that again with every message, so a larger one costs more. New chat starts small, with the card’s context.`;
  const open = AG.sessionLink(run);
  if (!now && !cost && !open) return '';
  return `<p class="ch-usage">${now ? `<span class="ch-ctx${high ? ' high' : ''}" title="${esc(why)}">${now.window ? `<i class="ch-meter" aria-hidden="true"><i style="width:${Math.max(4, pct)}%"></i></i>` : ''}Chat size ${tokens(now.context)}${now.window ? ` of ${tokens(now.window)}` : ''}${high ? ', nearly full' : ''}</span> ` : ''}${cost ? `<span title="What this chat’s agents have used so far, at API prices, as Claude Code counts it after each answer. On a Claude plan you don’t pay this; it counts toward your plan’s limits.">${money(cost)} so far</span> ` : ''}${open}</p>`;
}
const MAC = /Mac/.test(navigator.platform), ALT = MAC ? 'Option' : 'Alt', PASTE = MAC ? '⌘V' : 'Ctrl+V';
const menuList = () => (menu.branch ? branchList(rowById(menu.gid)) : menu.model ? modelsFor(rowById(menu.gid)) : matchAgents(menu.query, AG.agentList()));
const rowById = id => ctx.rowsNow().find(r => r.g.id === id);
const branchList = r => { if (!r) return []; const { chat, item } = chatOf(r), { info } = cloudOf(r, item, targetOf(r, chat)); return pickBranches(info, prFor(r, info), menu.query); };
/** What you can pick for the agent you write to: the three, and a full model name it's set up with or uses now. */
function modelsFor(r) {
  const { item, chat } = r ? chatOf(r) : {}, agent = r && targetOf(r, chat);
  return agent ? [...new Set([...Object.keys(MODEL_SUBS), agent.model, modelOf(r, chat, item, agent)])].map(id => ({ id })) : [];
}
function modelsHtml(r, chat, item, agent) {
  const esc = ctx.esc, now = modelOf(r, chat, item, agent), run = item && sessionFor(chat, item, AG.allRuns(), agent.id, whereOf(r, agent));
  return `<div class="ch-menu models" role="listbox" aria-label="Models">${modelsFor(r).map((m, i) => `<button type="button" role="option" tabindex="-1" data-act="ch-pick" data-model="${esc(m.id)}" aria-selected="${i === menu.i}"><span><b>${esc(modelName(m.id))}${m.id === now ? ' <i>now</i>' : m.id === agent.model ? ' <i>default</i>' : ''}</b>${MODEL_SUBS[m.id] ? `<span>${esc(MODEL_SUBS[m.id])}</span>` : ''}</span></button>`).join('')}${run?.context ? `<p>Another model reads this chat again from the start, once, at full price (${tokens(run.context)} tokens).</p>` : ''}</div>`;
}
function menuHtml(agent) {
  const esc = ctx.esc, list = menuList();
  if (!list.length) return '';
  menu.i = Math.min(menu.i, list.length - 1);
  return `<div class="ch-menu" role="listbox" aria-label="Agents">${list.map((a, i) => `<button type="button" role="option" tabindex="-1" data-act="ch-pick" data-agent="${esc(a.id)}" aria-selected="${i === menu.i}">${AG.avatar(a)}<span><b>${esc(a.name)}${a.id === agent.id ? ' <i>now</i>' : ''}</b><span>${esc(a.instructions.split(/(?<=[.!?:])\s/)[0].replace(/[:.]$/, ''))}</span></span></button>`).join('')}</div>`;
}

/* ---------- keeping your place through redraws ---------- */

let spot = null, placing = false;
/** Before a redraw: where the chat was scrolled, and the code blocks in it. */
export function keepPlace(openId) {
  if (placing) return; // drawn twice in a row: the first one knows your place
  placing = true;
  const el = document.querySelector('.ch-log');
  const same = el && +el.dataset.gid === openId && !toBottom;
  spot = { top: same ? el.scrollTop : 0, end: !same || el.scrollHeight - el.scrollTop - el.clientHeight < 60, sides: [...(el?.querySelectorAll('.md pre, .md-table') || [])].map((n, i) => [i, n.scrollLeft]).filter(x => x[1]) };
  toBottom = false;
  queueMicrotask(() => {
    placing = false;
    const n = document.querySelector('.ch-log');
    if (!n) { toBottom = true; return; }
    const wide = n.querySelectorAll('.md pre, .md-table');
    for (const [i, x] of spot.sides) if (wide[i]) wide[i].scrollLeft = x;
    // A long answer that just came in starts at its top, not at its end.
    const lastMsg = [...n.querySelectorAll('.ch-in > [data-msg]')].at(-1);
    // What you just sent is in view, wherever you had scrolled to.
    const mine = [...n.querySelectorAll('.ch-you')].at(-1)?.dataset.msg || '', sent = same && mine && mine !== lastYou;
    lastYou = mine;
    if (sent) n.scrollTop = n.scrollHeight;
    else if (!spot.end) n.scrollTop = spot.top;
    else if (lastMsg && lastMsg.classList.contains('ch-msg') && lastMsg.dataset.msg !== endOf && lastMsg.offsetHeight > n.clientHeight) n.scrollTop = lastMsg.offsetTop - 12;
    else n.scrollTop = n.scrollHeight;
    endOf = lastMsg?.dataset.msg || '';
    grow(document.querySelector('.ch-field textarea'));
  });
}
let endOf = '', lastYou = '';
/** The field grows with what you write, up to a third of the page. */
function grow(el) {
  if (!el) return;
  const log = el.closest('.ch')?.querySelector('.ch-log'), end = log && log.scrollHeight - log.scrollTop - log.clientHeight < 4;
  el.style.height = 'auto'; el.style.height = `${Math.min(el.scrollHeight, Math.max(120, innerHeight / 3))}px`;
  if (end) log.scrollTop = log.scrollHeight;
}

/* ---------- typing ---------- */

const rowOfEl = el => ctx.rowsNow().find(r => r.g.id === +el.closest('[data-gid]')?.dataset.gid);
function onInput(el) {
  if (el.dataset.chf !== undefined) return;
  if (el.dataset.chb !== undefined) { const at = el.selectionStart; menu = { ...menu, query: el.value, i: 0 }; ctx.renderMain(); const n = document.getElementById(el.id); n?.focus({ preventScroll: true }); n?.setSelectionRange(at, at); return; }
  if (el.dataset.chq !== undefined) { const at = el.selectionStart; ctx.renderMain(); const n = document.getElementById(el.id); n?.focus({ preventScroll: true }); n?.setSelectionRange(at, at); return; }
  grow(el);
  const gid = +el.closest('[data-gid]').dataset.gid;
  const m = mentionAt(el.value, el.selectionStart, AG.agentList());
  const was = menu, had = !!el.closest('.ch-compose').querySelector('.ch-send.stop') === !!el.value.trim();
  menu = m ? { gid, query: m.query.trim(), i: was?.query === m.query.trim() ? was.i : 0, at: m.from } : null;
  // The picker opens, narrows or closes, or Stop turns into Send.
  if (menu || was || had) ctx.renderMain();
}
/** Keys in the composer. Returns true when handled. */
function onKey(e, el) {
  if (el.dataset.chf !== undefined) { if (e.key === 'Enter') { handleChatAction('ch-folder', el, e, rowOfEl(el)); return true; } return false; }
  if (el.dataset.chq !== undefined) { if (e.key !== 'Escape') return false; listing.delete(+el.closest('[data-gid]').dataset.gid); WK.setDraft(el.id, ''); ctx.renderMain(); return true; }
  const list = menu ? menuList() : [];
  if (el.dataset.chb !== undefined) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { if (list.length) { menu.i = (menu.i + (e.key === 'ArrowDown' ? 1 : list.length - 1)) % list.length; ctx.renderMain(); const n = document.getElementById(el.id); n?.focus({ preventScroll: true }); n?.closest('.ch-menu').querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' }); } return true; }
    if (e.key === 'Enter') { if (list.length) pickBranch(rowOfEl(el), list[menu.i]); return true; }
    if (e.key === 'Escape') { menu = null; focus(+el.closest('[data-gid]').dataset.gid); return true; }
    return false;
  }
  const newLine = e.key === 'Enter' && (e.shiftKey || e.altKey);
  if (list.length && !menu.branch) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { menu.i = (menu.i + (e.key === 'ArrowDown' ? 1 : list.length - 1)) % list.length; ctx.renderMain(); return true; }
    if ((e.key === 'Enter' && !newLine) || e.key === 'Tab') { (menu.model ? pickModel : pick)(rowOfEl(el), list[menu.i].id); return true; }
  }
  if (menu && e.key === 'Escape') { menu = null; ctx.renderMain(); return true; }
  // As typed, so Undo and the cursor stay right. (Shift+Enter makes a new line by itself.)
  if (newLine && !e.shiftKey) { document.execCommand('insertText', false, '\n'); return true; }
  if (e.key === 'Enter' && !newLine) { handleChatAction('ch-send', el, e, rowOfEl(el)); return true; }
  return false;
}
/** Give the next message to this agent; the "@name" you typed for it goes. */
function pick(r, agentId) {
  const id = r.g.id, el = document.getElementById(`chMsg-${id}`);
  if (menu?.at !== undefined && el) {
    const v = el.value.slice(0, menu.at) + el.value.slice(el.selectionStart).replace(/^ /, '');
    WK.setDraft(el.id, v); el.value = v; el.setSelectionRange(menu.at, menu.at);
  }
  menu = null;
  if (targetOf(r, chatOf(r).chat)?.id !== agentId) pickedEdit.delete(id);
  pickedAgent.set(id, agentId);
  focus(id);
}
/** The model for your next messages to the agent you write to, in this chat. */
function pickModel(r, model) {
  const id = r.g.id;
  menu = null;
  pickedModel.set(id, { ...pickedModel.get(id), [targetOf(r, chatOf(r).chat).id]: model });
  focus(id);
}
function focus(id) { ctx.renderMain(); requestAnimationFrame(() => document.getElementById(`chMsg-${id}`)?.focus({ preventScroll: true })); }
/** Open the chat's composer, with words in it. */
export function compose(r, text = '') {
  const key = `chMsg-${r.g.id}`;
  if (text) WK.setDraft(key, text);
  listing.delete(r.g.id);
  toBottom = true;
  focus(r.g.id);
}

/* ---------- actions ---------- */

const NATIVE_NO = 'Chrome didn’t allow talking to the Claude Code helper. Set it up in Settings › General › Cloud › Claude Code.';
const fail = e => ctx.toast(ctx.esc(e?.message || String(e)));

/** Send a message. o: { agent, edit, keep, images, about, save }. Asks for a folder first when none is known. Call it inside the click. */
export function sendMessage(r, text, { agent, edit = false, keep = false, images = [], about = null, save = null }) {
  const ok = AI.requestNativeAccess();
  const item = WK.itemOf(r), id = r.g.id;
  // Saving goes on in the session as it is, and leaves you where you read.
  const model = save ? '' : modelOf(r, chatOf(r).chat, item, agent), branch = inCloud(agent) ? pickedBranch.get(id) || '' : '';
  toBottom = !save;
  const back = () => { if (save) return; if (!WK.draftOf(`chMsg-${id}`)) WK.setDraft(`chMsg-${id}`, text); if (images.length || about) setAdded(id, { images, about }); ctx.renderMain(); };
  return (async () => {
    if (!(await ok)) { back(); throw new Error(NATIVE_NO); }
    if (images.length && inCloud(agent)) { back(); throw new Error(`${agent.name} runs in the cloud, which can’t get images. Remove them, or pick an agent that runs on this computer.`); }
    if (!WR.folderFor(item, agent, AG.folderMap(), WR.repoOf(contextOf(r)))) {
      waiting.set(id, { text, agent, edit, model, branch, keep, images, about, save });
      ctx.renderMain();
      requestAnimationFrame(() => document.getElementById(`chFolder-${id}`)?.focus());
      return;
    }
    await CR.say(groupOf(r), { text, agent, edit, model, branch, keep, images, about, save }).catch(e => { back(); throw e; });
  })().catch(fail);
}

/** data-act="ch-…" clicks. Returns true when handled. */
export function handleChatAction(a, el, e, r) {
  if (a === 'ch-agents') { ctx.openSettings({ tab: 'agents' }); return true; }
  if (!r) return false;
  const id = r.g.id, key = `chMsg-${id}`, agents = AG.agentList();
  const { item, chat } = chatOf(r);
  const target = targetOf(r, chat), m = chat.msgs.find(x => x.id === el.closest('[data-msg]')?.dataset.msg);
  /** Say this to the agent whose answer the button is on. */
  const reply = (text, edit) => {
    const agent = agents.find(x => x.id === m?.agentId) || target;
    if (m) answered.add(m.id);
    pickedAgent.set(id, agent.id);
    if (edit) pickedEdit.set(id, true); else if (agent.id !== target?.id) pickedEdit.delete(id);
    sendMessage(r, text, { agent, edit: edit || editOf(r, chat, item, agent) });
  };
  /** Ask again for the answer m. */
  const retry = () => {
    const i = chat.msgs.indexOf(m), asked = chat.msgs.slice(0, i).reverse().find(x => x.from === 'you' && x.runId === m.runId);
    if (asked?.save) { answered.add(m.id); saveToContext(r, asked.save); return; }
    const agent = agents.find(x => x.id === m.agentId) || target;
    answered.add(m.id);
    sendMessage(r, m.stopped || !asked ? 'Go on where you stopped.' : asked.text, { agent, ...(m.stopped || !asked ? {} : { images: asked.images, about: asked.about }), edit: !!asked?.edit, keep: !asked || !!asked.todo || !!asked.keep });
  };
  switch (a) {
    case 'ch-send': {
      const typed = document.getElementById(key)?.value || '';
      const said = parseMention(typed, agents);
      // "@CI fixer fix it" goes to the CI fixer; "@me" means nothing here, so the words stay as they are.
      const agent = said.agent || target, text = (said.agent ? said.text : typed).trim();
      const { images, about } = addedTo(id);
      if ((!text && !images.length) || !agent) { if (said.agent) pickedAgent.set(id, agent.id); focus(id); return true; }
      if (agent.id !== target?.id) pickedEdit.delete(id);
      pickedAgent.set(id, agent.id);
      const edit = editOf(r, chat, item, agent);
      menu = null; WK.setDraft(key, ''); added.delete(id);
      sendMessage(r, text, { agent, edit, images, about });
      focus(id);
      return true;
    }
    case 'ch-idea': sendMessage(r, el.textContent.trim(), { agent: target, edit: editOf(r, chat, item, target) }); return true;
    case 'ch-next': reply(el.textContent.trim()); return true;
    case 'ch-fix': reply('Fix it.', true); return true;
    case 'ch-allow': reply('Yes, you may change files now. Go ahead.', true); return true;
    case 'ch-yes': reply('Yes, go ahead.'); return true;
    case 'ch-retry': retry(); return true;
    case 'ch-infolder': {
      const folder = AG.allRuns().find(x => x.id === m.runId)?.folder || WR.folderFor(item, agents.find(x => x.id === m.agentId), AG.folderMap(), WR.repoOf(contextOf(r)));
      AI.requestNativeAccess();
      WR.setInFolder(groupOf(r), true, { folder, repo: true }).then(() => (m.from === 'you' ? CR.resend(item.id, m.id) : retry())).catch(fail);
      return true;
    }
    case 'ch-no': answered.add(m.id); ctx.renderMain(); return true;
    case 'ch-mode': pickedEdit.set(id, !editOf(r, chat, item, target)); focus(id); return true;
    case 'ch-who': menu = menu?.gid === id && !menu.model && !menu.branch ? null : { gid: id, query: '', i: Math.max(0, agents.findIndex(x => x.id === target?.id)) }; focus(id); return true;
    case 'ch-model': menu = menu?.gid === id && menu.model ? null : { gid: id, model: true, i: Math.max(0, modelsFor(r).findIndex(x => x.id === modelOf(r, chat, item, target))) }; focus(id); return true;
    case 'ch-branch': openBranches(r, branchOf(r, chat, item, target)); return true;
    case 'ch-push': {
      const c = cloudOf(r, item, target), to = pushTarget(r, c), key = `${c.folder}\n${c.tree}`;
      AI.requestNativeAccess();
      cloudInfo.set(key, { ...cloudInfo.get(key), pushing: true }); ctx.renderMain();
      AR.cloudPush(c.folder, c.tree, to).then(() => { pickedBranch.set(id, to); ctx.toast(`Pushed to ${ctx.esc(to)}. The cloud starts from there.`); }, fail)
        .then(() => { cloudInfo.set(key, { ...cloudInfo.get(key), pushing: false }); cloudOf(r, item, target, { fresh: true }); ctx.renderMain(); });
      return true;
    }
    case 'ch-pick': if (el.dataset.branch) pickBranch(r, el.dataset.branch); else if (el.dataset.model) pickModel(r, el.dataset.model); else pick(r, el.dataset.agent); return true;
    case 'ch-stop': { const x = AG.allRuns().find(y => y.id === el.dataset.run); if (x) AR.stopRun(x.id).then(() => ctx.toast(`Stopping ${ctx.esc(x.name)}…`), fail); return true; }
    case 'ch-perm': {
      const box = el.closest('[data-ask]'), x = AG.allRuns().find(y => y.id === box.dataset.run), q = x?.asks?.find(y => y.id === box.dataset.ask), say = el.dataset.say;
      if (!q) return true;
      const wide = wideAsks.has(q.id);
      AI.requestNativeAccess();
      answering.add(q.id); ctx.renderMain();
      AR.answerAsk(x.id, q, say, wide).then(rule => { if (rule) ctx.toast(`Agents won’t ask again: ${ctx.esc(short(rule.label, 90))}. The list is in Settings › Permissions.`); }, err => {
        if (err.code === 'answered') AR.refreshRuns({ ids: [x.id] }).catch(() => {});
        answering.delete(q.id); ctx.renderMain(); fail(err);
      });
      return true;
    }
    case 'ch-steps': stepsOpen.has(el.dataset.key) ? stepsOpen.delete(el.dataset.key) : stepsOpen.add(el.dataset.key); ctx.renderMain(); return true;
    case 'ch-again': CR.resend(item.id, m.id).catch(fail); return true;
    case 'ch-anyway': CR.resend(item.id, m.id, { anyway: true }).catch(fail); return true;
    case 'ch-unsay': CR.unsay(item.id, m.id).catch(fail); return true;
    case 'ch-copy': { const p = answerParts(m.text); copy([p.body, p.question].filter(Boolean).join('\n\n'), el); return true; }
    case 'ch-save': { const p = answerParts(m.text); saveToContext(r, { of: m.id, quote: plain([p.body, p.question].filter(Boolean).join('\n')).trim().slice(0, 300) }); return true; }
    case 'ch-unwrite': CR.undoWrite(item.id, el.dataset.wrote, +el.dataset.i).catch(fail); return true;
    case 'ch-folder': {
      const input = document.getElementById(`chFolder-${id}`), folder = input.value.trim(), w = waiting.get(id);
      if (!folder) { input.focus(); return true; }
      AI.requestNativeAccess();
      AR.checkFolder(folder).then(async f => {
        if (!f.exists) throw new Error(f.message);
        await WR.setFolder(groupOf(r), folder);
        waiting.delete(id); WK.setDraft(input.id, ''); toBottom = true;
        await CR.say(groupOf(r), w);
        focus(id);
      }).catch(fail);
      return true;
    }
    case 'ch-got': given.has(m.id) ? given.delete(m.id) : given.add(m.id); ctx.renderMain(); return true;
    case 'ch-no-pic': setAdded(id, { images: addedTo(id).images.filter(i => i.id !== el.dataset.pic) }); focus(id); return true;
    case 'ch-no-page': setAdded(id, { about: null }); focus(id); return true;
    case 'ch-history': {
      WK.setDraft(`chFind-${id}`, '');
      toBottom = true;
      if (listing.delete(id)) { focus(id); return true; }
      listing.add(id); ctx.renderMain();
      requestAnimationFrame(() => document.getElementById(`chFind-${id}`)?.focus());
      return true;
    }
    case 'ch-open': go(el.dataset.chat).then(() => focus(id), fail); return true;
    case 'ch-del': {
      const chatId = el.dataset.chat;
      CR.deleteChat(item.id, chatId).then(gone => gone && ctx.toast('Chat deleted.', () => CR.putBack(item.id, gone)), fail);
      return true;
    }
    case 'ch-resolve': {
      e.stopPropagation();
      done(el.dataset.card === undefined ? { only: chat.id } : {}).then(undo => ctx.toast('Resolved. The chat is under History.', undo), fail);
      return true;
    }
    case 'ch-new':
      // You're through with a finished chat when you start the next one.
      if (canResolve(chat, item, AG.allRuns())) { listing.delete(id); done({ only: chat.id }).then(undo => { focus(id); ctx.toast('Started a new chat. The last one is under History.', undo); }, fail); return true; }
      go('', true).then(left => { focus(id); ctx.toast('Started a new chat. The last one is under History.', () => go(left)); }, fail); return true;
  }
  return false;

  /** Resolve, and get what takes it back. */
  async function done(o) {
    toBottom = true;
    const undo = await CR.resolve(groupOf(r), item, o);
    pickedAgent.delete(id); pickedEdit.delete(id); pickedModel.delete(id);
    return () => { toBottom = true; undo().catch(fail); };
  }
  /** Show another chat of this card: an earlier one, a new one, or (from History) the one that's open. */
  async function go(chatId, fresh = false) {
    listing.delete(id); WK.setDraft(`chFind-${id}`, '');
    toBottom = true;
    if (!chatId && !fresh) return '';
    pickedAgent.delete(id); pickedEdit.delete(id); pickedModel.delete(id);
    const left = await CR.openChat(item.id, chatId);
    ({ all: chats, old: older } = await CR.loadChats());
    return left;
  }
}
/** "History" and "New chat", when there's a chat to leave or to go back to. */
export function chatLinks(r) {
  const { item, chat } = chatOf(r), open = listing.has(r.g.id);
  const past = oldOf(item).length > 0;
  return `<span class="ch-links">${chat.msgs.length || past || open ? btn('history', `${open ? '' : ICO.clock}${open ? 'Back to chat' : 'History'}`, { cls: 'link', title: open ? '' : 'This card’s earlier chats' }) : ''}${chat.msgs.length ? btn('new', 'New chat', { cls: 'link', title: 'Agents start fresh. This chat stays under History.' }) : ''}</span>`;
}
/** Copy text, and say so on the button. */
export function copy(text, el) {
  navigator.clipboard.writeText(text).then(() => { const was = el.textContent; el.textContent = 'Copied'; setTimeout(() => { el.textContent = was; }, 1500); }, () => ctx.toast('Couldn’t copy to the clipboard.'));
}
