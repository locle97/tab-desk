// Work items in storage, and the queue that starts their to-dos. Pages write to-dos ("queued"); only the
// background page starts them (pump), so nothing starts twice. Rules and shapes: work.js.

import {
  ITEMS_KEY, LINKS_KEY, MAX_TODOS, MAX_TEXT, newItem, newTodo, findItem, forgetItems, syncItem, planQueue, teamTask, BUSY_STATES,
} from './work.js';
import { AGENTS_KEY, RUNS_KEY, FOLDERS_KEY } from './agents.js';
import { startRun, listRuns, loadAgents, loadFolders, renameRuns } from './agent-runs.js';
import { explainItems } from './guide.js';
import { loadGuide } from './guide-store.js';
import { taskForTab } from './quick-delegate.js';
import { prsOfTabs, prKey } from './pr.js';
import { runsOfTabs } from './run.js';
import { LANES_KEY } from './lanes.js';
import { setLanes, stageOf, LANE_LABEL, leadTab } from './board.js';
import { UNTITLED } from './model.js';

const nameOf = g => g.name || g.title || UNTITLED;
const openGroups = async () => (await chrome.tabGroups.query({}).catch(() => [])).map(g => ({ id: g.id, name: nameOf(g) }));

export async function loadItems() { return (await chrome.storage.local.get(ITEMS_KEY))[ITEMS_KEY] || {}; }
export async function loadLinks() { return (await chrome.storage.session.get(LINKS_KEY))[LINKS_KEY] || {}; }

let chain = Promise.resolve();
/** One writer at a time across every Tab Desk page and the background page. */
function locked(fn) {
  if (globalThis.navigator?.locks) return navigator.locks.request('tabdesk-work', fn);
  const p = chain.then(fn);
  chain = p.catch(() => {});
  return p;
}
/** Read-modify-write of every item. fn(items, links) returns the new items (or the same object: nothing is written). */
function edit(fn) {
  return locked(async () => {
    const [items, links] = await Promise.all([loadItems(), loadLinks()]);
    const out = await fn(items, links);
    if (out && out !== items) await chrome.storage.local.set({ [ITEMS_KEY]: out });
    return out || items;
  });
}

/** Change the item of a tab group { id, name }, made when it has none. fn(item) returns the new item. Returns it. */
export async function updateItem(group, fn) {
  const groups = await openGroups();
  let result = null;
  await edit(async (items, links) => {
    const found = findItem(items, links, group, groups);
    const item = found || newItem(group.name);
    if (links[group.id] !== item.id) await chrome.storage.session.set({ [LINKS_KEY]: { ...links, [group.id]: item.id } });
    const next = fn(item);
    if (!next) { result = found; return items; }
    result = { ...next, name: group.name, updated: Date.now() };
    return { ...items, [item.id]: result };
  });
  return result;
}
const patch = (item, id, p) => ({ ...item, todos: item.todos.map(t => (t.id === id ? { ...t, ...(typeof p === 'function' ? p(t) : p) } : t)) });
const patchById = (itemId, todoId, p) => edit(items => (items[itemId] ? { ...items, [itemId]: { ...patch(items[itemId], todoId, p), updated: Date.now() } } : items));

export const setFolder = (group, folder) => updateItem(group, i => ({ ...i, folder: String(folder).trim().slice(0, 500), todos: i.todos.map(t => (t.state === 'queued' ? { ...t, folder: String(folder).trim() } : t)) }));

/** Add a to-do. o: { text, agent (null: yours), start: 'now'|'after'|'later', folder }. Throws with a plain message when the list is full. */
export async function addTodo(group, { text = '', agent = null, start = 'now', after = start === 'after', folder = '' }) {
  let full = false;
  const item = await updateItem(group, i => {
    if (i.todos.length >= MAX_TODOS) { full = true; return null; }
    return { ...i, todos: [...i.todos, newTodo({ text, agentId: agent?.id, agentName: agent?.name, folder, after, state: agent && start !== 'later' ? 'queued' : 'open' })] };
  });
  if (full) throw new Error(`A card holds up to ${MAX_TODOS} to-dos. Remove one first.`);
  return item;
}
/** A run you started with Delegate shows as a to-do on its card. */
export const addRunTodo = (group, run, text = '') => updateItem(group, i => (i.todos.length >= MAX_TODOS || i.todos.some(t => t.runId === run.id) ? null
  : { ...i, todos: [...i.todos, newTodo({ text: String(text).slice(0, MAX_TEXT), agentId: run.agentId, agentName: run.name, folder: run.folder, runId: run.id, state: 'working' })] }));

export const queueTodo = (group, id, { folder, anyway = false } = {}) => updateItem(group, i => patch(i, id, t => (['starting', 'working'].includes(t.state) ? {} : {
  state: 'queued', queuedAt: t.state === 'queued' ? t.queuedAt : Date.now(), anyway: anyway || t.anyway, folder: folder || t.folder, runId: '', error: '', result: '', checked: false, manual: false,
})));
/** Change a to-do's words and who does it. It goes back to not started (a working one is left alone). */
export const rewriteTodo = (group, id, { text, agent }) => updateItem(group, i => patch(i, id, t => (['starting', 'working'].includes(t.state) ? {} : {
  text: String(text || '').slice(0, MAX_TEXT), ...(t.agentId === (agent?.id || '') ? {} : { agentId: agent?.id || '', agentName: agent?.name || '', state: 'open', runId: '', error: '', result: '', checked: false, manual: false }),
})));
/** Take a waiting to-do out of the queue. */
export const unqueueTodo = (group, id) => updateItem(group, i => patch(i, id, t => (t.state === 'queued' ? { state: 'open' } : {})));
/** You tick or untick a to-do yourself. An agent's working to-do is stopped, not ticked. */
export const tickTodo = (group, id, on) => updateItem(group, i => patch(i, id, t => (BUSY_STATES.has(t.state) && t.state !== 'queued' ? {}
  : on ? { state: 'done', manual: true, checked: true, error: '', doneAt: Date.now() } : { state: 'open', manual: false, checked: false, runId: '', result: '', doneAt: 0 })));
export const checkTodo = (group, id) => updateItem(group, i => patch(i, id, { checked: true }));
/** You checked these to-dos, or didn't after all. */
export const checkTodos = (group, ids, checked) => updateItem(group, i => ({ ...i, todos: i.todos.map(t => (ids.includes(t.id) && t.state === 'done' ? { ...t, checked } : t)) }));
export const removeTodo = (group, id) => updateItem(group, i => ({ ...i, todos: i.todos.filter(t => t.id !== id || t.state === 'starting' || t.state === 'working') }));

/* ---------- what an agent gets from the card's tabs ---------- */

/** { prs, runs, others } of a card's tabs, as context items (agents.js contextLines). cache: the prBadges storage. */
export function contextOfTabs(tabs, cache = {}, titleOf = t => t.title || t.url || '') {
  const prs = prsOfTabs(tabs).map(p => {
    const d = cache[prKey(p.repo, p.number)]?.data || {};
    return { kind: 'pr', repo: p.repo, number: p.number, url: p.url, head: d.head || '', base: d.base || '', title: d.title || '', tabIds: p.tabIds };
  });
  const runs = runsOfTabs(tabs).map(p => ({ kind: 'run', repo: p.repo, run: p.run || '', file: p.file || '', branch: p.branch || '', url: p.url, tabIds: p.tabIds }));
  const used = new Set([...prs, ...runs].flatMap(x => x.tabIds));
  const others = tabs.filter(t => !used.has(t.id) && /^https?:/.test(t.url || t.pendingUrl || '')).map(t => ({ kind: 'tab', title: titleOf(t), url: t.url || t.pendingUrl, tabIds: [t.id] }));
  return { prs, runs, others };
}
export const repoOf = c => c.prs[0]?.repo || c.runs[0]?.repo || '';
/** The folder an agent works in for a card: the card's own, the agent's, or the one you last used for its repo. */
export const folderFor = (item, agent, folders, repo) => item?.folder || agent?.folder || (repo && folders?.[repo]) || '';

/* ---------- the queue (background page) ---------- */

/** Start one queued to-do. Its state goes to 'starting' first, so a second pump leaves it alone. */
async function startTodo({ itemId, todoId }) {
  let item = null;
  await edit(items => {
    const i = items[itemId], t = i?.todos.find(x => x.id === todoId);
    if (t?.state !== 'queued') return items;
    item = patch(i, todoId, { state: 'starting', startedAt: Date.now(), error: '' });
    return { ...items, [itemId]: item };
  });
  if (!item) return;
  const todo = item.todos.find(t => t.id === todoId);
  try {
    const [agents, folders, { groupId, tabs, stage }, got] = await Promise.all([loadAgents(), loadFolders(), placeOf(item), chrome.storage.local.get('prBadges')]);
    const agent = agents.find(a => a.id === todo.agentId);
    if (!agent) throw new Error(`${todo.agentName || 'The agent'} isn’t on your team any more. Mention another agent.`);
    const c = contextOfTabs(tabs, got.prBadges || {});
    const items = [...c.prs, ...c.runs, ...c.others];
    const repo = repoOf(c);
    const folder = todo.folder || folderFor(item, agent, folders, repo);
    if (!folder) throw new Error('Pick the folder it works in, then start it again.');
    const main = c.prs[0] || c.runs[0], lead = main || leadTab(tabs);
    const text = todo.text || (lead ? taskForTab(agent, lead) : 'Do what your instructions say for this work item. The person didn’t write a text for this to-do.');
    const branch = c.prs[0]?.head || '';
    const run = await startRun({
      agent, group: item.name, groupId, task: todo.text || text, prompt: teamTask({ item, todo, text, stage, items: explainItems(await loadGuide(), items, text) }), todoId, itemId, folder,
      branch: /^(main|master)$/.test(branch) ? '' : branch, repo, prUrl: c.prs[0]?.url || '',
    });
    await patchById(itemId, todoId, { state: 'working', runId: run.id, folder });
  } catch (e) {
    console.warn('A to-do couldn’t start', e);
    await patchById(itemId, todoId, { state: 'failed', error: String(e?.message || e).slice(0, 400) });
  }
}

/** The open tab group of a work item: its id, tabs and stage. */
export async function placeOf(item) {
  const [links, got] = await Promise.all([loadLinks(), chrome.storage.local.get(['boardGroups', LANES_KEY])]);
  const groupId = +(Object.entries(links).find(([, id]) => id === item.id)?.[0] ?? NaN);
  setLanes(got[LANES_KEY]);
  return { groupId: Number.isFinite(groupId) ? groupId : null, tabs: Number.isFinite(groupId) ? await chrome.tabs.query({ groupId }).catch(() => []) : [], stage: LANE_LABEL[stageOf(got.boardGroups?.[item.name] || {})] || '' };
}

/** Link the open groups to their items, so a rename finds the item again. */
async function linkOpenGroups() {
  const groups = await openGroups();
  await locked(async () => {
    const [items, links] = await Promise.all([loadItems(), loadLinks()]);
    const next = Object.fromEntries(Object.entries(links).filter(([gid, id]) => items[id] && groups.some(g => g.id === +gid)));
    for (const g of groups) { const i = findItem(items, next, g, groups); if (i) next[g.id] = i.id; }
    if (JSON.stringify(next) !== JSON.stringify(links)) await chrome.storage.session.set({ [LINKS_KEY]: next });
  });
}

/** Steps that run after the to-dos, one pump at a time (chat-run.js sends chat messages here). */
export const pumpSteps = [];
let pumping = null, again = false;
/** Bring every item up to date with its runs, then start what can start. Background page only. */
export function pump() {
  if (pumping) { again = true; return pumping; }
  pumping = (async () => {
    do {
      again = false;
      await linkOpenGroups();
      const [runs, agents] = await Promise.all([listRuns(), loadAgents()]);
      const items = await edit((all, links) => {
        const kept = forgetItems(all, links);
        let changed = Object.keys(kept).length !== Object.keys(all).length;
        const out = Object.fromEntries(Object.entries(kept).map(([id, i]) => { const n = syncItem(i, runs); if (n !== i) changed = true; return [id, n]; }));
        return changed ? out : all;
      });
      await Promise.all(planQueue(items, runs, agents).map(startTodo));
      for (const step of pumpSteps) await step();
    } while (again);
  })().finally(() => { pumping = null; });
  return pumping;
}
export const PUMP_KEYS = [ITEMS_KEY, RUNS_KEY, AGENTS_KEY, FOLDERS_KEY];

/** A tab group's title changed: its item, stage and runs keep belonging to it. */
export async function groupRenamed(g) {
  const name = nameOf(g);
  const links = await loadLinks();
  const item = (await loadItems())[links[g.id]];
  if (!item || item.name === name) return;
  const others = (await openGroups()).some(x => x.id !== g.id && x.name === item.name);
  await edit(items => (items[item.id] ? { ...items, [item.id]: { ...items[item.id], name } } : items));
  if (others) return;
  await renameRuns(item.name, name);
  // Its stage too, unless an open page already moved it (board-ui.js).
  const { boardGroups: b = {} } = await chrome.storage.local.get('boardGroups');
  if (b[item.name] && !b[name]) await chrome.storage.local.set({ boardGroups: { ...b, [name]: b[item.name] } });
}
