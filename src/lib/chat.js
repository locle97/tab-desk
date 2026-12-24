// A card's chat: you and the card's agents in one conversation. Each agent keeps its own Claude Code session
// (a run, lib/agents.js), so it remembers what you two said; what others said since is told to it with your
// next message. A to-do's agent answers here too. Pure: no chrome.*. Storage and sending: chat-run.js.
//
// Stored in chrome.storage.local:
//   cardChats: { [work item id]: chat }           the chat you have open on the card
//   cardChatsOld: { [work item id]: [chat] }      its earlier ones (History), newest first
//   chat: { id, since, reopened, closed, resolved (when you resolved it), cutAt, told: { [run id]: hash of the tabs it has }, heard: { [run id]: [ids of messages it was told] }, msgs: [msg] }
//     yours:       { id, at, from: 'you', text, agentId, agentName, edit, keep, state: 'queued'|'sending'|'sent'|'failed', anyway, joined, runId, error, todo,
//                    images: [{ id, ext, w, h }] (their bytes: images.js), about: { url, title, quote }, got: { msgs, images, tabs, todos, again } (what a new agent was given) }
//     an agent's:  { id: '<run>:<n>', at, from: 'agent', runId, agentId, name, text, error, stopped, startedAt, count, steps, level }

import { LIVE, MAX_RUNNING, contextLines, isResolved } from './agents.js';
import { factsOf, withoutFacts } from './guide.js';
import { runningNow, editorIn, newId } from './work.js';
import { plain } from './markdown.js';

export const CHATS_KEY = 'cardChats';
export const OLD_KEY = 'cardChatsOld';
export const MAX_MSGS = 200;
export const CHAT_OPEN_KEY = 'chatOpen'; // session storage: a page to chat about, from the right-click menu
export const MAX_OLD = 50;
export const MAX_IMAGES = 5;
const KEEP_STEPS = 30;          // answers that keep their steps; older ones keep the count
const SEND_LIMIT_MS = 5 * 60 * 1000;
export const ASSISTANT = 'assistant';

const same = (a, b) => String(a || '').trim().replace(/[\\/]+$/, '') === String(b || '').trim().replace(/[\\/]+$/, '');
export const emptyChat = (since = 0) => ({ id: '', since, told: {}, heard: {}, msgs: [] });

/* ---------- an answer's parts ---------- */

const signal = w => new RegExp(`^[ \\t>*_-]*${w}:?[*_]*:?[ \\t]*(.+)$`, 'gim');
const NEEDS_RE = /^[ \t>*_-]*NEEDS YOU:?[*_]*:?[ \t]*([\s\S]+)$/im;
/**
 * What an agent wrote, split into what the chat shows: { body, question, notDone, next (questions it suggests), facts (to remember) }.
 * Tab Desk's own words (NEEDS YOU: …) never show as they are.
 */
export function answerParts(text) {
  let t = withoutFacts(text);
  const facts = factsOf(text);
  const take = (w, n) => { const re = signal(w); const got = [...t.matchAll(re)].map(m => m[1].replace(/[*_]+$/, '').trim()).filter(Boolean).slice(0, n); t = t.replace(re, ''); return got; };
  const next = take('ASK NEXT', 3), notDone = take('NOT DONE', 1)[0] || '';
  // A note for teammates is part of the answer; only its label goes.
  t = t.replace(/^[ \t>*_-]*NOTE FOR THE TEAM:?[*_]*:?[ \t]*/gim, '');
  let question = '';
  t = t.replace(NEEDS_RE, (_, q) => { question = q.replace(/^[*_]+|[*_]+\s*$/g, '').trim(); return ''; });
  return { body: t.replace(/\n{3,}/g, '\n\n').trim(), question, notDone, next: next.filter(q => q.length <= 160), facts };
}
/** Can this question be answered with yes or no? */
export const yesNo = q => /^(?:may|can|could|shall|should|do you want|is it (?:ok|okay|fine)|ok(?:ay)? to|want me)\b[^?]*\?\s*$/i.test(q) && !/\bor\b/i.test(q);
/** Does an answer from an agent that could only look point at something to change? */
export const canFix = parts => !parts.question && /\b(?:fix|bug|wrong|broken|fails?|failing|missing|should (?:be|use|change)|would change|i can change|change it)\b/i.test(parts.body);
/** Did it ask, or try, to change something while it could only look? */
export const wantsEdit = (msg, parts) => msg.level === 'read' && (/\b(?:allow|permission|change files|make (?:the|this) change|edit)\b/i.test(parts.question) || (msg.steps || []).some(s => s.denied && s.kind === 'edit'));

/* ---------- following the runs ---------- */

/**
 * The runs that talk in a chat, oldest first: those started from it, and, in the card's open chat, those started
 * from its to-dos since it was opened.
 */
export const runsOfChat = (chat, item, runs) => {
  const todos = new Set((item?.todos || []).map(t => t.runId).filter(Boolean));
  const own = new Set((chat?.msgs || []).map(m => m.runId).filter(Boolean));
  const here = r => own.has(r.id) || (r.chatId ? r.chatId === chat?.id : !chat?.closed && (r.created || 0) >= (chat?.since || 0));
  return (item ? runs : []).filter(r => (r.itemId === item.id || todos.has(r.id)) && here(r)).sort((a, b) => (a.created || 0) - (b.created || 0));
};

/** A run's finished answers. Runs from an older helper have one: their result. */
function answersOf(run) {
  const list = (run.answers || []).map(a => ({ ...a, id: `${run.id}:${a.n}` }));
  if (LIVE.has(run.status)) return list;
  const last = list.at(-1), bad = run.status === 'failed' || run.status === 'stopped';
  // It ended without saying so (a crash, a restart), or its helper kept no answers.
  if (!last || (bad && !last.error && (run.endedAt || 0) - last.at > 2000)) {
    const steps = last ? [] : (run.steps || []).filter(s => s.kind !== 'you');
    list.push({ id: `${run.id}:e${run.endedAt || 0}`, at: run.endedAt || run.updatedAt || run.created, startedAt: run.startedAt || run.created, text: last ? '' : run.result || '', error: bad ? run.error || 'It ended early.' : '', count: steps.length, steps: steps.slice(-40), level: run.level });
  }
  return list;
}

/** Bring a chat up to date with its runs. Returns the same object when nothing changed. */
export function syncChat(chat, item, runs, now = Date.now()) {
  const was = chat || emptyChat();
  let msgs = was.msgs;
  const put = m => {
    // Before the messages that still wait: those come after this answer.
    const at = msgs.findIndex(x => x.from === 'you' && (x.state === 'queued' || x.state === 'sending'));
    msgs = at < 0 ? [...msgs, m] : [...msgs.slice(0, at), m, ...msgs.slice(at)];
  };
  for (const run of runsOfChat(was, item, runs)) {
    if (!msgs.some(m => m.runId === run.id)) {
      // Started from a to-do or with Delegate: say what it was asked. (A chat's own run is still being written down.)
      if (run.chat || (run.created || 0) <= (was.cutAt || 0)) continue;
      const todo = item.todos.find(t => t.runId === run.id);
      put({ id: `${run.id}:task`, at: run.created || now, from: 'you', todo: true, text: todo?.text || run.task || '', agentId: run.agentId, agentName: run.name, state: 'sent', runId: run.id });
    }
    for (const a of answersOf(run)) {
      // Already here, or from before what this chat still keeps.
      if (msgs.some(m => m.id === a.id) || (a.at || now) <= (was.cutAt || 0)) continue;
      put({ id: a.id, at: a.at || now, from: 'agent', runId: run.id, agentId: run.agentId, name: run.name, text: a.text || '', error: a.error || '', stopped: run.status === 'stopped' && !!a.error, startedAt: a.startedAt || 0, count: a.count ?? a.steps?.length ?? 0, steps: a.steps || [], level: a.level || run.level || '' });
    }
  }
  msgs = msgs.map(m => (m.state === 'sending' && now - (m.sendingAt || m.at) > SEND_LIMIT_MS ? { ...m, state: 'failed', error: 'It didn’t go through. Try again.' } : m));
  if (msgs.length === was.msgs.length && msgs.every((m, i) => m === was.msgs[i])) return was;
  const cutAt = msgs.length > MAX_MSGS ? Math.max(was.cutAt || 0, msgs[msgs.length - MAX_MSGS - 1].at || 0) : was.cutAt;
  msgs = msgs.slice(-MAX_MSGS);
  let left = KEEP_STEPS;
  for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i].from === 'agent' && msgs[i].steps.length && left-- <= 0) msgs[i] = { ...msgs[i], steps: [] };
  return { ...was, ...(cutAt ? { cutAt } : {}), msgs };
}

/* ---------- history ---------- */

/** A chat put away under History: its steps go (their count stays), to keep storage small. */
export const closeChat = (chat, now = Date.now()) => ({ ...chat, id: chat.id || newId(now), closed: true, msgs: chat.msgs.map(m => (m.steps?.length ? { ...m, steps: [] } : m)) });
/**
 * Make another chat the card's open one. s: { now, old } (the open chat and the earlier ones); id: an earlier chat, or '' for a new one.
 * The chat you leave goes under History, unless nothing was said in it. Returns the new { now, old }.
 */
export function switchChat({ now: open, old = [] }, id = '', at = Date.now()) {
  const next = id ? old.find(c => c.id === id) : { ...emptyChat(at), id: newId(at) };
  if (!next) return { now: open, old };
  const { closed, ...chat } = next;
  const rest = old.filter(c => c.id !== id);
  // Runs started from to-dos from now on belong here.
  return { now: id ? { ...chat, since: at, reopened: at } : chat, old: open?.msgs.length ? [closeChat(open, at), ...rest].slice(0, MAX_OLD) : rest };
}
/** You resolved it, and nothing was said in it since: writing in it opens it again by itself. */
export const chatResolved = c => !!c?.resolved && (c.msgs.at(-1)?.at || 0) <= c.resolved;
/** Can a chat be resolved? Once an agent has said something and none works, and no message of yours is on its way. */
export const canResolve = (chat, item, runs) => !chatResolved(chat) && chat.msgs.some(m => m.from === 'agent')
  && !chat.msgs.some(m => m.state === 'queued' || m.state === 'sending') && !runsOfChat(chat, item, runs).some(r => LIVE.has(r.status));
/**
 * What resolving clears off a card: { runs, chats, todos } as ids. All it has finished, except, from inside a chat (only: that chat),
 * a question an agent asked in another one. Nothing that still works.
 */
export function toResolve({ now: open, old = [] }, item, runs, { only = '' } = {}) {
  const chats = [open, ...old].filter(c => c?.id), here = only && chats.find(c => c.id === only);
  const mine = new Set(here ? runsOfChat(here, item, runs).map(r => r.id) : []);
  const go = runs.filter(r => !LIVE.has(r.status) && !isResolved(r) && (!only || mine.has(r.id) || r.status !== 'needs_you')).map(r => r.id);
  const left = new Set(runs.filter(r => !isResolved(r) && !go.includes(r.id)).map(r => r.id));
  return {
    runs: go,
    chats: chats.filter(c => canResolve(c, item, runs) && !runsOfChat(c, item, runs).some(r => left.has(r.id))).map(c => c.id),
    todos: (item?.todos || []).filter(t => t.agentId && t.state === 'done' && !t.checked && !left.has(t.runId)).map(t => t.id),
  };
}
/** Mark chats resolved; the open one goes under History, and the card gets an empty one. */
export function resolveChats({ now: open, old = [] }, ids, at = Date.now()) {
  const mark = c => (c && ids.includes(c.id) ? { ...c, resolved: Math.max(at, c.msgs.at(-1)?.at || 0) } : c);
  const s = { now: mark(open), old: old.some(c => ids.includes(c.id)) ? old.map(mark) : old };
  return open && ids.includes(open.id) ? switchChat(s, '', at) : s;
}
/** Take that back. was: the chat that was open; it opens again unless you wrote in the new one by now. */
export function unresolveChats({ now: open, old = [] }, ids, was = null) {
  const clear = c => { if (!ids.includes(c.id)) return c; const { resolved, ...x } = c; return x; };
  if (!was || open?.msgs.length || !ids.includes(was.id)) return { now: open, old: old.map(clear) };
  return { now: clear(was), old: old.filter(c => c.id !== was.id).map(clear) };
}
/** Lower case, without accents ("tim kiem" finds "tìm kiếm"). */
const fold = s => String(s || '').normalize('NFD').replace(/\p{M}/gu, '').replace(/đ/gi, 'd').toLowerCase();
const wordsOf = m => (m.from === 'agent' ? (({ body, question }) => plain([body, question].filter(Boolean).join('\n')))(answerParts(m.text)) : [plain(m.text), m.about?.quote, m.about?.title].filter(Boolean).join(' ')).replace(/\s+/g, ' ').trim();
const short = (s, n) => (s.length > n ? `${s.slice(0, n - 1).trim()}…` : s);
/** A chat as a line in the history: { id, title, snip, at, who (agents' names) }. query: what the snippet should show. */
export function chatLine(chat, query = '') {
  const first = chat.msgs.find(m => m.from === 'you'), last = chat.msgs.findLast(m => m.from === 'agent');
  let snip = last ? wordsOf(last) || last.error : '';
  const q = fold(query).split(/\s+/).filter(Boolean)[0];
  const hit = q && chat.msgs.filter(m => m !== first).map(wordsOf).find(t => fold(t).includes(q));
  if (hit) { const at = fold(hit).indexOf(q); snip = at > 60 ? `…${hit.slice(hit.indexOf(' ', at - 40) + 1)}` : hit; }
  return { id: chat.id, title: short((first && wordsOf(first)) || 'An image', 90), snip: short(snip, 140), at: chat.msgs.at(-1)?.at || 0, who: [...new Set(chat.msgs.filter(m => m.from === 'agent').map(m => m.name))] };
}
/** The chats where every word of the query was said, newest first; all of them without one. */
export function findChats(list, query = '') {
  const words = fold(query).split(/\s+/).filter(Boolean);
  return list.filter(c => { if (!c.msgs.length) return false; if (!words.length) return true; const all = fold(c.msgs.map(m => `${m.name || m.agentName || ''} ${wordsOf(m)}`).join('\n')); return words.every(w => all.includes(w)); })
    .sort((a, b) => (b.msgs.at(-1)?.at || 0) - (a.msgs.at(-1)?.at || 0));
}

/* ---------- sending ---------- */

/** The session an agent already has in this chat, to go on with; null starts a new one. */
export function sessionFor(chat, item, runs, agentId) {
  return runsOfChat(chat, item, runs).reverse().find(r => r.agentId === agentId && r.sessionId && !r.worktree && (!item.folder || same(r.folder, item.folder))) || null;
}
/** What an agent may do for a message: only look, or what it's set up for (an agent that only reads may edit when you allow it). */
export const levelFor = (msg, agent, run) => (msg.keep && run?.level ? run.level : !msg.edit ? 'read' : agent.level === 'read' ? 'edit' : agent.level);

/** Why a message can't go yet: { why, text }, or null when it can. */
export function chatWait(msg, { chat, item, items, runs, agents }) {
  const agent = agents.find(a => a.id === msg.agentId);
  if (!agent) return null; // sending says what's wrong
  const mine = chat.msgs.filter(m => m.from === 'you' && m.agentId === msg.agentId && (m.state === 'queued' || m.state === 'sending'));
  if (mine[0] && mine[0].id !== msg.id) return { why: 'turn', text: 'Next in line' };
  const run = sessionFor(chat, item, runs, msg.agentId), live = !!run && LIVE.has(run.status), level = levelFor(msg, agent, run);
  if (live) return level === run.level ? null : { why: 'level', text: `${agent.name} gets this after its answer, since it changes what it may do` };
  const busy = runningNow(items, runs, agents);
  if (busy.length >= MAX_RUNNING) return { why: 'full', text: `Waiting: ${MAX_RUNNING} agents are already working` };
  const other = level !== 'read' && !msg.anyway && editorIn(busy, run?.folder || item.folder);
  return other ? { why: 'folder', text: `Waiting for ${other.name}, which is editing in the same folder` } : null;
}
/** The next message to send, oldest first: { itemId, msg }, or null. chats: [[item id, chat]], earlier chats too. */
export function nextToSend(chats, { items, runs, agents }) {
  return chats.flatMap(([itemId, chat]) => (items[itemId] ? chat.msgs.filter(m => m.state === 'queued').map(msg => ({ itemId, msg, chat })) : []))
    .sort((a, b) => a.msg.at - b.msg.at).find(x => !chatWait(x.msg, { chat: x.chat, item: items[x.itemId], items, runs, agents })) || null;
}

const clip = (s, n) => { const t = String(s || '').trim(); return t.length > n ? `${t.slice(0, n)}… (cut)` : t; };
/**
 * The messages before this one that a run hasn't seen, oldest first. A new agent (no run) gets them all. What it was told is kept
 * per message (chat.heard), so an answer another agent gave while this one was working isn't missed.
 */
export function unheard(chat, run, msgId) {
  const end = chat.msgs.findIndex(m => m.id === msgId), before = chat.msgs.slice(0, end < 0 ? undefined : end).filter(m => m.from === 'agent' || m.state === 'sent');
  if (!run) return before;
  const heard = chat.heard?.[run.id];
  // A session from before this was kept: what came after its last answer.
  const from = heard || !run.chat ? 0 : before.findLastIndex(m => m.from === 'agent' && m.runId === run.id) + 1;
  return before.slice(from).filter(m => m.runId !== run.id && !heard?.includes(m.id));
}
export const fileOf = img => `${img.id}.${img.ext}`;
const sayAbout = a => [`${a.title ? `“${a.title}” ` : ''}${a.url}`, ...(a.quote ? ['The words I marked there:', ...clip(a.quote, 4000).split('\n').map(l => `> ${l}`)] : [])].join('\n');
/** A message as the agents read it. */
function lineOf(m, max = Infinity) {
  if (m.from === 'agent') { const p = answerParts(m.text); return `${m.name}: ${clip([p.body, p.question && `(asked) ${p.question}`].filter(Boolean).join('\n') || `(ended without an answer: ${m.error})`, max)}`; }
  return [`Me, to ${m.agentName}: ${clip(m.text, max)}`, ...(m.about ? [`(About ${sayAbout(m.about)})`] : []), ...(m.images || []).map(i => `(An image I sent: tabdesk-file:${fileOf(i)})`)].join('\n');
}
const INLINE = 6000; // characters of the chat that go in the prompt itself; a longer one goes along whole, as a file
const hash = s => { let h = 5381; for (let i = 0; i < s.length; i++) h = (h * 33 ^ s.charCodeAt(i)) >>> 0; return h.toString(36); };

/**
 * The prompt for a message: { text, told, heard, files, got }. The first one to an agent carries the card (stage, tabs, notes, to-dos) and the
 * whole chat; later ones only what it hasn't seen, and the tabs when they changed.
 * told, heard: what to remember it was given. files: [{ name, text } | { name, image: id, show }], where show puts the image in front of the
 * model and the others are there to open; "tabdesk-file:<name>" in the text becomes the path. got: what a new agent was given, to show you.
 */
export function chatPrompt({ item, msg, chat, run = null, stage = '', items = [] }) {
  const tabs = contextLines(items), key = hash(tabs.join('\n'));
  const said = unheard(chat, run, msg.id), files = [];
  const images = msg.images || [];
  const out = [msg.text.trim() || (images.length ? `Look at the ${images.length === 1 ? 'image' : 'images'}.` : 'Look at this page.')];
  for (const i of images) files.push({ name: fileOf(i), image: i.id, show: true });
  if (msg.about) out.push('', '# The page I mean', sayAbout(msg.about));
  const todos = run ? [] : item.todos.filter(t => t.state !== 'done').slice(-15);
  if (!run) {
    out.push('', `(My message in the chat of the card “${item.name}”${stage ? `, stage ${stage}` : ''}. I read your answer there, shown as Markdown, and can ask more.)`);
    const notes = (item.notes || []).slice(-8);
    if (tabs.length) out.push('', '# The card’s tabs and links', ...tabs);
    if (todos.length) out.push('', '# Its open to-dos', ...todos.map(t => `- ${t.agentId ? `${t.agentName}: ` : ''}${clip(t.text || 'Work on this card', 200)}`));
    // The chat below says what its agents found; notes are for what it doesn't have.
    if (notes.length && !said.length) out.push('', '# What agents found here before', ...notes.map(n => `- ${n.who}: ${n.text}`));
  } else if (chat.told?.[run.id] !== key && tabs.length) out.push('', '# The card’s tabs now', ...tabs);
  const again = !run && said.some(m => m.from === 'agent' && m.agentId === msg.agentId);
  const pics = said.flatMap(m => m.images || []).slice(-10);
  if (said.length) {
    for (const i of pics) files.push({ name: fileOf(i), image: i.id });
    const all = said.map(m => lineOf(m)).join('\n\n');
    out.push('', run ? '# Said in this chat that you haven’t seen' : '# Said in this chat so far', ...(again ? [`(“${msg.agentName}” is you, in an earlier session.)`] : []));
    if (all.length <= INLINE) out.push(all);
    else {
      // The last messages here, the whole chat in a file.
      let room = INLINE;
      const last = [];
      for (const m of [...said].reverse()) { const l = lineOf(m, 1500); if ((room -= l.length + 2) < 0 && last.length) break; last.unshift(l); }
      files.push({ name: 'chat.md', text: all });
      out.push(`(All ${said.length} messages, word for word: tabdesk-file:chat.md. Read that file first. The last ${last.length}:)`, '', last.join('\n\n'));
    }
  }
  return { text: out.join('\n'), told: key, heard: said.map(m => m.id), files, got: !run && said.length ? { msgs: said.length, images: pics.length, tabs: tabs.length, todos: todos.length, again } : null };
}

/* ---------- what the composer starts from ---------- */

/** Who the next message goes to: the last agent in the chat, else the Assistant. */
export function defaultAgent(chat, agents) {
  const last = [...(chat?.msgs || [])].reverse().find(m => agents.some(a => a.id === m.agentId));
  return agents.find(a => a.id === last?.agentId) || agents.find(a => a.id === ASSISTANT) || agents[0] || null;
}
/** May it change files? As in your last message to that agent; an agent started from a to-do goes on with what it may do. */
export function defaultEdit(chat, agentId, run) {
  const last = [...(chat?.msgs || [])].reverse().find(m => m.from === 'you' && m.agentId === agentId);
  return last && !last.todo && !last.keep ? !!last.edit : !!run && run.level !== 'read';
}

/** An answer as one line for a to-do: its heading, else its first sentence that says something ("Done." doesn't). */
export function todoText(body) {
  const head = /^#{1,6}\s+(.+)$/m.exec(body || '')?.[1];
  const words = plain(head || body || '').split(/(?<=[.!?])\s+/);
  let out = words.shift() || '';
  while (out.length < 20 && words.length) out += ` ${words.shift()}`;
  return out.length > 140 ? `${out.slice(0, 138).trim()}…` : out;
}

/** Up to three questions to start a chat, from the card's tabs. c: contextOfTabs(). */
export function starters(c, { failing = () => false } = {}) {
  const out = [], pr = c.prs[0], run = c.runs[0];
  if (pr) { if (failing(pr)) out.push(`Why is the check on #${pr.number} failing?`); out.push(`Explain what #${pr.number} changes, and what to look at first`, `What’s left before #${pr.number} can merge?`); }
  if (run && out.length < 3) out.push('What happened in this Actions run?');
  const ticket = c.others.map(t => /\b([A-Z][A-Z0-9]{1,9}-\d+)\b/.exec(`${t.title} ${t.url}`)?.[1]).find(Boolean);
  if (ticket && out.length < 3) out.push(`Where in the code would I start on ${ticket}?`);
  for (const q of ['Sum up what these tabs are about', 'What should I do next here?', 'Find where this lives in the code']) if (out.length < 3) out.push(q);
  return out.slice(0, 3);
}
