// Work items in storage, and the pump: what the background page does whenever a run, a chat or a group
// changes. Only that page runs it, so nothing is sent twice. Rules and shapes: work.js.

import { ITEMS_KEY, LINKS_KEY, newItem, findItem, forgetItems, startBranch, branchTrouble, pushBranch } from './work.js';
import { AGENTS_KEY, RUNS_KEY, FOLDERS_KEY, inCloud } from './agents.js';
import { adoptRuns, renameRuns, startRun, cloudBranches } from './agent-runs.js';
import { prsOfTabs, prKey } from './pr.js';
import { runsOfTabs } from './run.js';
import { LANES_KEY } from './lanes.js';
import { setLanes, stageOf, LANE_LABEL } from './board.js';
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
/** The item of a tab group, made when it has none: what a new run belongs to. */
export const itemFor = group => updateItem(group, i => ({ ...i }));
export const setFolder = (group, folder) => updateItem(group, i => ({ ...i, folder: String(folder).trim().slice(0, 500) }));

/**
 * Start a run for a card, here or in the cloud. o: as startRun. pr: the card's pull request ({ repo, number, head, state }); branch: its branch.
 * An agent that runs in the cloud starts from `from` (a branch you picked), else the pull request's or the main one (work.js startBranch).
 */
export async function startOnCard(item, { pr: of = null, from = '', ...o }) {
  if (!inCloud(o.agent)) return startRun(o);
  const pr = of && { ...of, head: of.head || o.branch }, open = !/^(merged|closed)$/.test(of?.state || '');
  const info = await cloudBranches(o.folder);
  // A pull request of another repo on the card isn't in this folder's.
  const mine = pr && pr.repo?.toLowerCase() === info.repo.toLowerCase() ? pr : null;
  const trouble = !from && branchTrouble(mine, info);
  if (trouble) throw new Error(`${trouble} Pick a branch in the card’s chat, or an agent that runs on this computer.`);
  const branch = from || startBranch(mine, info), push = pushBranch(item, branch, open ? mine : null);
  return startRun({ ...o, cloud: { branch, push, pr: push === branch } });
}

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

/* ---------- the pump (background page) ---------- */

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

/**
 * Cards had to-dos before the chat took over. Their runs go to the card itself, those you had checked count as
 * resolved, and the words stay in storage (oldTodos), out of sight.
 */
async function retireTodos() {
  const had = Object.values(await loadItems()).filter(i => i.todos);
  if (!had.length) return;
  const linked = had.flatMap(i => i.todos.filter(t => t.runId).map(t => ({ runId: t.runId, itemId: i.id, resolved: !!t.checked })));
  if (linked.length) await adoptRuns(linked);
  await edit(items => Object.fromEntries(Object.entries(items).map(([id, i]) => {
    if (!i.todos) return [id, i];
    const { todos, notes, ...rest } = i;
    return [id, { ...rest, ...(todos.length ? { oldTodos: todos } : {}) }];
  })));
}

/** What a pump does last, one pump at a time (chat-run.js sends chat messages here). */
export const pumpSteps = [];
let pumping = null, again = false;
/** Link the open groups to their items, forget old items, then send what can go. Background page only. */
export function pump() {
  if (pumping) { again = true; return pumping; }
  pumping = (async () => {
    do {
      again = false;
      await linkOpenGroups();
      await retireTodos();
      await edit((all, links) => { const kept = forgetItems(all, links); return Object.keys(kept).length === Object.keys(all).length ? all : kept; });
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
