// Card chats in storage, and sending their messages. Pages write a message ("queued"); only the background
// page sends it, after the to-dos in the same pump (work-run.js), so nothing is sent twice and a message
// goes out even when you close Tab Desk right after. Rules and shapes: chat.js.

import { CHATS_KEY, OLD_KEY, emptyChat, syncChat, nextToSend, sessionFor, levelFor, chatPrompt, switchChat, closeChat, toResolve, resolveChats, unresolveChats } from './chat.js';
import { startRun, sayRun, needFiles, refreshRuns, listRuns, resolveRuns, loadAgents, loadFolders } from './agent-runs.js';
import { loadItems, updateItem, contextOfTabs, repoOf, folderFor, placeOf, pumpSteps, checkTodos } from './work-run.js';
import { explainItems } from './guide.js';
import { loadGuide } from './guide-store.js';
import { newId } from './work.js';
import { imageData, cleanImages } from './images.js';

/** { all: { item id: its open chat }, old: { item id: [earlier chats] } } */
export async function loadChats() { const got = await chrome.storage.local.get([CHATS_KEY, OLD_KEY]); return { all: got[CHATS_KEY] || {}, old: got[OLD_KEY] || {} }; }

let chain = Promise.resolve();
/** Read-modify-write of every chat, one at a time across the pages and the background page. fn({ all, old }) returns what changed, as { all, old }. */
function edit(fn) {
  const step = async () => {
    const was = await loadChats(), out = { ...was, ...await fn(was) };
    const set = { ...(out.all !== was.all && { [CHATS_KEY]: out.all }), ...(out.old !== was.old && { [OLD_KEY]: out.old }) };
    if (Object.keys(set).length) await chrome.storage.local.set(set);
    return out;
  };
  const run = chain.then(() => (globalThis.navigator?.locks ? navigator.locks.request('tabdesk-chats', step) : step()));
  chain = run.catch(() => {});
  return run;
}
const has = id => c => c.msgs.some(m => m.id === id);
/** The chat a message is in: the card's open one, or an earlier one. */
const chatWith = ({ all, old }, itemId, id) => [all[itemId], ...(old[itemId] || [])].find(c => c && has(id)(c));
/** Change the chat a message is in, wherever that chat is by now. */
const editChatOf = (itemId, id, fn) => edit(({ all, old }) => {
  if (all[itemId] && has(id)(all[itemId])) return { all: { ...all, [itemId]: fn(all[itemId]) } };
  return old[itemId]?.some(has(id)) ? { old: { ...old, [itemId]: old[itemId].map(c => (has(id)(c) ? fn(c) : c)) } } : {};
});
const patchMsg = (itemId, id, p) => editChatOf(itemId, id, c => ({ ...c, msgs: c.msgs.map(m => (m.id === id ? { ...m, ...p } : m)) }));

/** Say something in a card's chat. group: { id, name }; o: { text, agent, edit (may change files), keep (as it was allowed before), images, about }. */
export async function say(group, { text, agent, edit: allow = false, keep = false, images = [], about = null }) {
  const item = await updateItem(group, i => ({ ...i }));
  const msg = { id: newId(), at: Date.now(), from: 'you', text: text.trim(), agentId: agent.id, agentName: agent.name, edit: allow, keep, state: 'queued', ...(images.length ? { images } : {}), ...(about ? { about } : {}) };
  await edit(({ all }) => { const c = all[item.id] || emptyChat(); return { all: { ...all, [item.id]: { ...c, id: c.id || newId(), msgs: [...c.msgs, msg] } } }; });
  return msg;
}
export const resend = (itemId, id, p = {}) => patchMsg(itemId, id, { state: 'queued', error: '', ...p });
/** Take back a message that hasn't gone out. */
export const unsay = (itemId, id) => editChatOf(itemId, id, c => ({ ...c, msgs: c.msgs.filter(m => m.id !== id || !['queued', 'failed'].includes(m.state)) }));

/** Go to an earlier chat of the card, or to a new one (chatId ''). The one you leave is kept under History. Returns the id of the chat you left. */
export async function openChat(itemId, chatId = '') {
  let left = '';
  await edit(({ all, old }) => {
    const s = switchChat({ now: all[itemId], old: old[itemId] }, chatId);
    if (s.now === all[itemId]) return {};
    left = s.old.find(c => !(old[itemId] || []).some(x => x.id === c.id))?.id || '';
    return { all: { ...all, [itemId]: s.now }, old: { ...old, [itemId]: s.old } };
  });
  return left;
}
/**
 * Resolve what a card's agents finished: the card stops telling about it, its chats are marked under History, and the card's chat starts empty.
 * only: a chat's id, when you resolve from inside it. todos: also mark the to-dos to check as checked. Returns a function that takes it all back.
 */
export async function resolve(group, item, { only = '', todos = true } = {}) {
  const runs = (await listRuns()).filter(r => r.group === group.name);
  let what = toResolve({}, item, runs, { only }), was = null;
  if (item) {
    await edit(({ all, old }) => {
      // What the agents said last may not be written down yet.
      const now = all[item.id] && syncChat(all[item.id], item, runs);
      what = toResolve({ now, old: old[item.id] }, item, runs, { only });
      if (!what.chats.length) return {};
      was = now;
      const s = resolveChats({ now, old: old[item.id] }, what.chats);
      return { all: { ...all, ...(s.now && { [item.id]: s.now }) }, old: { ...old, [item.id]: s.old } };
    });
  }
  const checked = todos ? what.todos : [];
  if (what.runs.length) await resolveRuns(what.runs);
  if (checked.length) await checkTodos(group, checked, true);
  return async () => {
    if (what.chats.length) await edit(({ all, old }) => { const s = unresolveChats({ now: all[item.id], old: old[item.id] }, what.chats, was); return { all: { ...all, ...(s.now && { [item.id]: s.now }) }, old: { ...old, [item.id]: s.old } }; });
    if (what.runs.length) await resolveRuns(what.runs, false);
    if (checked.length) await checkTodos(group, checked, false);
  };
}
/** Delete an earlier chat. Returns it, to put back with putBack. */
export async function deleteChat(itemId, chatId) {
  let gone = null;
  await edit(({ old }) => { gone = old[itemId]?.find(c => c.id === chatId) || null; return gone ? { old: { ...old, [itemId]: old[itemId].filter(c => c !== gone) } } : {}; });
  return gone;
}
export const putBack = (itemId, chat) => edit(({ old }) => ({ old: { ...old, [itemId]: [...(old[itemId] || []), closeChat(chat)] } }));

/** The files of a prompt with their bytes. An image that's gone is said so in the text. Returns { text, files }. */
async function withFiles({ text, files }) {
  if (!files.length) return { text, files };
  await needFiles();
  const out = [];
  for (const f of files) {
    if (!f.image) { out.push(f); continue; }
    const data = await imageData(f.image).catch(() => '');
    if (data) out.push({ name: f.name, data, show: !!f.show });
    else if (f.show) throw new Error('The image is gone. Remove this message and paste it again.');
    else text = text.replaceAll(`tabdesk-file:${f.name}`, 'no longer kept');
  }
  return { text, files: out };
}

/** What a session from before `heard` was kept has seen: all up to its last answer. */
function heardSoFar(chat, run, res) {
  if (!run?.chat || run.id !== res.id) return [];
  return chat.msgs.slice(0, chat.msgs.findLastIndex(m => m.from === 'agent' && m.runId === run.id) + 1).map(m => m.id);
}

async function send(itemId, msg) {
  await patchMsg(itemId, msg.id, { state: 'sending', sendingAt: Date.now(), error: '' });
  try {
    const [items, stored, runs, agents, folders, guide, got] = await Promise.all([loadItems(), loadChats(), listRuns(), loadAgents(), loadFolders(), loadGuide(), chrome.storage.local.get('prBadges')]);
    const item = items[itemId], chat = chatWith(stored, itemId, msg.id);
    const agent = agents.find(a => a.id === msg.agentId);
    if (!agent) throw new Error(`${msg.agentName || 'That agent'} isn’t on your team any more. Pick another agent.`);
    const { groupId, tabs, stage } = await placeOf(item);
    const c = contextOfTabs(tabs, got.prBadges || {}), repo = repoOf(c), pr = c.prs[0];
    const about = explainItems(guide, [...c.prs, ...c.runs, ...c.others], msg.text);
    const run = sessionFor(chat, item, runs, agent.id), level = levelFor(msg, agent, run);
    const fresh = async () => {
      const folder = folderFor(item, agent, folders, repo);
      if (!folder) throw new Error('Pick the folder it works in, then try again.');
      const p = chatPrompt({ item, msg, chat, stage, items: about }), sent = await withFiles(p);
      const r = await startRun({ agent, level, chat: true, chatId: chat.id, itemId, group: item.name, groupId, task: msg.text || 'Look at this', prompt: sent.text, files: sent.files, folder, branch: pr?.head && !/^(main|master)$/.test(pr.head) ? pr.head : '', repo, prUrl: pr?.url || '' });
      return { id: r.id, p, joined: false };
    };
    let res;
    if (!run) res = await fresh();
    else {
      const p = chatPrompt({ item, msg, chat, run, stage, items: about }), sent = await withFiles(p);
      // The helper may have lost the session (dismissed, another computer): start a new one, with the chat so far.
      res = await sayRun(run.id, { msgId: msg.id, text: sent.text, files: sent.files, level }).then(r => ({ id: run.id, p, joined: r.joined }), e => { if (e.code === 'gone') return fresh(); throw e; });
    }
    await editChatOf(itemId, msg.id, c => {
      const kept = new Set(c.msgs.map(m => m.id));
      return { ...c, told: { ...c.told, [res.id]: res.p.told }, heard: { ...c.heard, [res.id]: [...new Set([...(c.heard?.[res.id] || heardSoFar(c, run, res)), ...res.p.heard])].filter(id => kept.has(id)) },
        msgs: c.msgs.map(m => (m.id === msg.id ? { ...m, state: 'sent', runId: res.id, joined: res.joined, sentAt: Date.now(), ...(res.p.got ? { got: res.p.got } : {}) } : m)) };
    });
  } catch (e) {
    // Its answer ended or began this very moment: it stays in line, and the next pump sends it.
    if (e.code === 'busy') {
      await refreshRuns().catch(() => {});
      await new Promise(r => setTimeout(r, 1000));
      await patchMsg(itemId, msg.id, { state: 'queued' });
      return false;
    }
    console.warn('A chat message couldn’t be sent', e);
    await patchMsg(itemId, msg.id, { state: 'failed', error: String(e?.message || e).slice(0, 400) });
  }
  return true;
}

let cleaned = 0;
/** Bring the chats up to date with the runs, then send what can go. Background page only. */
export async function pumpChats() {
  for (let i = 0; i < 50; i++) {
    const [items, runs, agents] = await Promise.all([loadItems(), listRuns(), loadAgents()]);
    const { all, old } = await edit(was => {
      const all = {}, old = {};
      for (const [id, item] of Object.entries(items)) {
        const c = syncChat(was.all[id], item, runs);
        if (was.all[id] || c.msgs.length) all[id] = c;
        // An agent may still be answering in a chat you left.
        if (was.old[id]) { const list = was.old[id].map(x => syncChat(x, item, runs)); old[id] = list.some((x, i) => x !== was.old[id][i]) ? list : was.old[id]; }
      }
      // A forgotten card's chats go with it.
      const same = (a, b) => Object.keys(a).length === Object.keys(b).length && Object.keys(a).every(k => a[k] === b[k]);
      return { all: same(all, was.all) ? was.all : all, old: same(old, was.old) ? was.old : old };
    });
    if (Date.now() - cleaned > 3600 * 1000) {
      cleaned = Date.now();
      cleanImages(new Set([...Object.values(all), ...Object.values(old).flat()].flatMap(c => c.msgs.flatMap(m => (m.images || []).map(x => x.id))))).catch(e => console.warn('Couldn’t clean up images', e));
    }
    const next = nextToSend([...Object.entries(all), ...Object.entries(old).flatMap(([id, list]) => list.map(c => [id, c]))], { items, runs, agents });
    if (!next || !(await send(next.itemId, next.msg))) return;
  }
}
pumpSteps.push(pumpChats);
