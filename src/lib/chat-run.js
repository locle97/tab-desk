// Card chats in storage, and sending their messages. Pages write a message ("queued"); only the background
// page sends it, after the to-dos in the same pump (work-run.js), so nothing is sent twice and a message
// goes out even when you close Tab Desk right after. Rules and shapes: chat.js.

import { CHATS_KEY, emptyChat, syncChat, nextToSend, sessionFor, levelFor, chatPrompt } from './chat.js';
import { startRun, sayRun, refreshRuns, listRuns, loadAgents, loadFolders } from './agent-runs.js';
import { loadItems, updateItem, contextOfTabs, repoOf, folderFor, placeOf, pumpSteps } from './work-run.js';
import { explainItems } from './guide.js';
import { loadGuide } from './guide-store.js';
import { newId } from './work.js';

export async function loadChats() { return (await chrome.storage.local.get(CHATS_KEY))[CHATS_KEY] || {}; }

let chain = Promise.resolve();
/** Read-modify-write of every chat, one at a time across the pages and the background page. */
function edit(fn) {
  const step = async () => {
    const all = await loadChats(), out = await fn(all);
    if (out !== all) await chrome.storage.local.set({ [CHATS_KEY]: out });
    return out;
  };
  const run = chain.then(() => (globalThis.navigator?.locks ? navigator.locks.request('tabdesk-chats', step) : step()));
  chain = run.catch(() => {});
  return run;
}
const patchMsg = (itemId, id, p) => edit(all => (all[itemId] ? { ...all, [itemId]: { ...all[itemId], msgs: all[itemId].msgs.map(m => (m.id === id ? { ...m, ...p } : m)) } } : all));

/** Say something in a card's chat. group: { id, name }; o: { text, agent, edit (may change files), keep (as it was allowed before) }. */
export async function say(group, { text, agent, edit: allow = false, keep = false }) {
  const item = await updateItem(group, i => ({ ...i }));
  const msg = { id: newId(), at: Date.now(), from: 'you', text: text.trim(), agentId: agent.id, agentName: agent.name, edit: allow, keep, state: 'queued' };
  await edit(all => { const c = all[item.id] || emptyChat(); return { ...all, [item.id]: { ...c, msgs: [...c.msgs, msg] } }; });
  return msg;
}
export const resend = (itemId, id, p = {}) => patchMsg(itemId, id, { state: 'queued', error: '', ...p });
/** Take back a message that hasn't gone out. */
export const unsay = (itemId, id) => edit(all => (all[itemId] ? { ...all, [itemId]: { ...all[itemId], msgs: all[itemId].msgs.filter(m => m.id !== id || !['queued', 'failed'].includes(m.state)) } } : all));
/** Start the chat over: agents begin new sessions. Returns the old chat, to put back with restoreChat. */
export async function clearChat(itemId) {
  let old = null;
  await edit(all => { old = all[itemId] || null; return { ...all, [itemId]: { ...emptyChat(), since: Date.now() } }; });
  return old;
}
export const restoreChat = (itemId, old) => edit(all => ({ ...all, [itemId]: { ...old, msgs: [...old.msgs, ...(all[itemId]?.msgs || [])] } }));

async function send(itemId, msg) {
  await patchMsg(itemId, msg.id, { state: 'sending', sendingAt: Date.now(), error: '' });
  try {
    const [items, chats, runs, agents, folders, guide, got] = await Promise.all([loadItems(), loadChats(), listRuns(), loadAgents(), loadFolders(), loadGuide(), chrome.storage.local.get('prBadges')]);
    const item = items[itemId], chat = chats[itemId];
    const agent = agents.find(a => a.id === msg.agentId);
    if (!agent) throw new Error(`${msg.agentName || 'That agent'} isn’t on your team any more. Pick another agent.`);
    const { groupId, tabs, stage } = await placeOf(item);
    const c = contextOfTabs(tabs, got.prBadges || {}), repo = repoOf(c), pr = c.prs[0];
    const about = explainItems(guide, [...c.prs, ...c.runs, ...c.others], msg.text);
    const run = sessionFor(chat, item, runs, agent.id), level = levelFor(msg, agent, run);
    const fresh = async () => {
      const folder = folderFor(item, agent, folders, repo);
      if (!folder) throw new Error('Pick the folder it works in, then try again.');
      const p = chatPrompt({ item, msg, chat, stage, items: about });
      const r = await startRun({ agent, level, chat: true, itemId, group: item.name, groupId, task: msg.text, prompt: p.text, folder, branch: pr?.head && !/^(main|master)$/.test(pr.head) ? pr.head : '', repo, prUrl: pr?.url || '' });
      return { id: r.id, told: p.told, joined: false };
    };
    let res;
    if (!run) res = await fresh();
    else {
      const p = chatPrompt({ item, msg, chat, run, stage, items: about });
      // The helper may have lost the session (dismissed, another computer): start a new one, with the chat so far.
      res = await sayRun(run.id, { msgId: msg.id, text: p.text, level }).then(r => ({ id: run.id, told: p.told, joined: r.joined }), e => { if (e.code === 'gone') return fresh(); throw e; });
    }
    await edit(all => (all[itemId] ? { ...all, [itemId]: { ...all[itemId], told: { ...all[itemId].told, [res.id]: res.told }, msgs: all[itemId].msgs.map(m => (m.id === msg.id ? { ...m, state: 'sent', runId: res.id, joined: res.joined, sentAt: Date.now() } : m)) } } : all));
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

/** Bring the chats up to date with the runs, then send what can go. Background page only. */
export async function pumpChats() {
  for (let i = 0; i < 50; i++) {
    const [items, runs, agents] = await Promise.all([loadItems(), listRuns(), loadAgents()]);
    const chats = await edit(all => {
      let changed = false;
      const out = {};
      for (const [id, item] of Object.entries(items)) {
        const was = all[id], c = syncChat(was, item, runs);
        if (was || c.msgs.length) out[id] = c;
        if (out[id] !== was) changed = true;
      }
      // A forgotten card's chat goes with it.
      if (Object.keys(all).some(id => !items[id])) changed = true;
      return changed ? out : all;
    });
    const next = nextToSend(chats, { items, runs, agents });
    if (!next || !(await send(next.itemId, next.msg))) return;
  }
}
pumpSteps.push(pumpChats);
