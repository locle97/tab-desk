// Work items: what Tab Desk keeps about a board card besides its tabs. Its chats and agent runs belong to
// its item, so they stay with it when the group is renamed or Chrome restarts.
// Pure: no chrome.* here, so it can be unit tested in Node. Storage lives in work-run.js.
//
// Stored in chrome.storage.local:
//   workItems: { [id]: { id, name, folder (where agents work for this card), trees, inFolder, updated } }
//     trees: { [folder]: name } the card's git worktree in each repo its agents worked in ('' where the folder isn't a git repo)
//     inFolder: true when its agents work right in the folder, false when you asked for a worktree; else not said
//     oldTodos: the to-dos cards had before the chat took over, kept as they were
// and in chrome.storage.session (group ids change when Chrome restarts, then items are found by name):
//   workLinks: { [tab group id]: item id }

import { UNTITLED } from './model.js';
import { LIVE, isResolved, waitsForYou } from './agents.js';

export const ITEMS_KEY = 'workItems';
export const LINKS_KEY = 'workLinks';
export const FORGET_MS = 90 * 24 * 3600 * 1000;
export const newId = (now = Date.now()) => `${now.toString(36)}${Math.random().toString(36).slice(2, 7)}`;
const normFolder = p => String(p || '').trim().replace(/[\\/]+$/, '');

export const newItem = (name, now = Date.now()) => ({ id: newId(now), name, folder: '', updated: now });
/**
 * The work item of a tab group: the one linked to it, else one with its name that no other open group has.
 * groups: the open tab groups [{ id }].
 */
export function findItem(items, links, group, groups = []) {
  const linked = items?.[links?.[group.id]];
  if (linked) return linked;
  if (group.name === UNTITLED) return null; // every unnamed group has this name
  const taken = new Set(groups.filter(g => g.id !== group.id).map(g => links?.[g.id]).filter(Boolean));
  return Object.values(items || {}).filter(i => i.name === group.name && !taken.has(i.id)).sort((a, b) => (b.updated || 0) - (a.updated || 0))[0] || null;
}

/** Drop items not touched for a long time whose group isn't open. */
export function forgetItems(items, links = {}, now = Date.now()) {
  const open = new Set(Object.values(links));
  return Object.fromEntries(Object.entries(items || {}).filter(([id, i]) => open.has(id) || now - (i.updated || 0) < FORGET_MS));
}

/* ---------- a card and its cloud agents ---------- */
// A cloud agent starts from a branch on GitHub and pushes to one. info: what the helper says of the repo (cloud-branches):
// { repo, def, branches, card: { own, branch, ahead, dirty } | null } for the card's worktree.

/** The branch a new cloud session starts from: the open pull request's, else the card's own when it's on GitHub, else the main one. '' while that isn't known. */
export const startBranch = (pr, info) => (pr?.head && !/^(merged|closed)$/.test(pr.state || '') && (!info || info.branches.includes(pr.head)) ? pr.head : info?.card?.branch || info?.def || '');
/** Why Tab Desk can't tell the branch by itself ('' when it can): starting from the main one instead would be the wrong code. */
export function branchTrouble(pr, info) {
  if (!pr || !info || /^(merged|closed)$/.test(pr.state || '')) return '';
  if (!pr.head) return `Tab Desk doesn’t know the branch of pull request #${pr.number} yet.`;
  return info.branches.includes(pr.head) ? '' : `The branch ${pr.head} of pull request #${pr.number} isn’t in ${info.repo} on GitHub, so it may come from a fork.`;
}
/** The branch it pushes to: a pull request's own, else a new one for the card. */
export const pushBranch = (item, from, pr) => (pr?.head && from === pr.head && !/^(main|master)$/.test(from) ? from : `claude/${treeName(item)}-${newId().slice(-4)}`);
/** The branches to pick from: those with every typed word in them, the likely ones first. */
export function pickBranches(info, pr, query = '') {
  const words = String(query).toLowerCase().split(/\s+/).filter(Boolean), all = info?.branches || [];
  return [...new Set([startBranch(pr, info), info?.card?.branch, info?.def, ...all])].filter(b => b && all.includes(b) && words.every(w => b.toLowerCase().includes(w))).slice(0, 60);
}
/** The branch of the newest cloud agent of a card that may have pushed something, for a local agent that goes on in the same folder. */
export const cloudWork = (runs, itemId, folder) => (itemId && runs.filter(r => r.itemId === itemId && r.cloud?.push && normFolder(r.folder) === normFolder(folder)).sort((a, b) => (b.endedAt || 0) - (a.endedAt || 0))[0]?.cloud.push) || '';

/* ---------- naming an agent with @ ---------- */

const wordEnd = c => c === undefined || !/[\p{L}\p{N}_-]/u.test(c);
/** The first "@Agent name" in a text, longest name first (“@PR babysitter” before “@PR”). "@me" is you. */
function findMention(text, agents) {
  const low = text.toLowerCase();
  const names = [...agents.map(a => ({ name: a.name.toLowerCase(), agent: a })), { name: 'me', agent: null }].sort((a, b) => b.name.length - a.name.length);
  for (let at = low.indexOf('@'); at >= 0; at = low.indexOf('@', at + 1)) {
    if (at > 0 && !/[\s(,]/.test(low[at - 1])) continue; // an email address or a package name
    const hit = names.find(n => low.startsWith(n.name, at + 1) && wordEnd(low[at + 1 + n.name.length]));
    if (hit) return { from: at, to: at + 1 + hit.name.length, agent: hit.agent };
  }
  return null;
}
/** "Get it green @CI fixer" → { text: 'Get it green', agent }. No mention, or "@me": agent null. */
export function parseMention(text, agents = []) {
  const t = String(text || '').trim();
  const m = findMention(t, agents);
  if (!m) return { text: t, agent: null };
  return { text: `${t.slice(0, m.from)} ${t.slice(m.to)}`.replace(/\s+/g, ' ').trim(), agent: m.agent };
}
/** What you're mentioning at the caret: { from, query }, or null when you aren't. */
export function mentionAt(text, caret, agents = []) {
  const head = String(text || '').slice(0, caret);
  const from = head.lastIndexOf('@');
  if (from < 0 || (from > 0 && !/[\s(,]/.test(head[from - 1]))) return null;
  const query = head.slice(from + 1);
  if (query.length > 40 || /\n/.test(query)) return null;
  const done = findMention(`${head} `, agents);
  if (done && done.from === from && query.length > done.to - from - 1) return null; // the name is written, you moved on
  return { from, query: query.toLowerCase() };
}
/** The agents a mention could mean, best first. */
export function matchAgents(query, agents) {
  const q = String(query || '').trim().toLowerCase();
  const score = a => { const n = a.name.toLowerCase(); return !q ? 1 : n.startsWith(q) ? 3 : n.split(/\s+/).some(w => w.startsWith(q)) ? 2 : 0; };
  return agents.map((a, i) => ({ a, i, s: score(a) })).filter(x => x.s).sort((x, y) => y.s - x.s || x.i - y.i).map(x => x.a);
}

/* ---------- who works where ---------- */

const editing = level => level !== 'read';
/** What works now: [{ folder, cwd, level, name }]. */
export const runningNow = runs => runs.filter(r => LIVE.has(r.status)).map(r => ({ folder: normFolder(r.folder), cwd: normFolder(r.cwd), tree: r.tree || '', level: r.level, name: r.name }));
/** The working agent that may edit in this folder (or in this worktree of it), or nothing. */
export const editorIn = (busy, folder, tree = '') => { const f = normFolder(folder); return f ? busy.find(b => editing(b.level) && (b.tree || '') === tree && (b.folder === f || b.cwd === f)) : null; };

/* ---------- a card's worktree ---------- */
// Claude Code makes it (claude --worktree); the helper picks the final name and says it with the run (run.tree).
// A run without `tree` is from before cards had worktrees: it stays in the folder.

/** The worktree the card's agents share in this folder: its name, '' for none (right in the folder), undefined when it isn't made yet. */
export const treeIn = (item, folder) => (item?.inFolder ? '' : item?.trees?.[normFolder(folder)]);
/** Can the card go on with this run's session, in the place where its agents work now? */
export const placeFits = (item, run) => !run.treeFailed && (run.tree === undefined ? item?.inFolder !== false : run.tree === treeIn(item, run.folder));
/** A name for the card's worktree: its words, then the end of its id, so two cards never share one. */
export function treeName(item) {
  const words = String(item.name || '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/đ/gi, 'd').toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 32).replace(/^-+|-+$/g, '');
  return `${words || 'task'}-${String(item.id).toLowerCase().replace(/[^a-z0-9]/g, '').slice(-5)}`;
}
export const withTree = (item, folder, tree) => ({ ...item, trees: { ...item.trees, [normFolder(folder)]: tree } });
export function withoutTree(item, folder) { const { [normFolder(folder)]: _, ...trees } = item.trees || {}; return { ...item, trees }; }
/** Work right in the folder (on), or in a worktree again. */
export const withInFolder = (item, on) => ({ ...item, inFolder: on, ...(on ? {} : { trees: Object.fromEntries(Object.entries(item.trees || {}).filter(([, t]) => t)) }) });

/**
 * The team line: what needs you, then what's done and not seen yet, then what's in progress, one entry per
 * agent and state, and the agents with nothing going on.
 * @returns {{busy: {agent, state: 'ask'|'done'|'working', runs: object[]}[], ready: object[]}}
 */
export function teamLine(agents, runs) {
  const stateOf = r => (isResolved(r) ? '' : waitsForYou(r) ? 'ask' : LIVE.has(r.status) ? 'working' : r.status === 'done' && !r.seen ? 'done' : '');
  const busy = ['ask', 'done', 'working'].flatMap(state => agents
    .map(agent => ({ agent, state, runs: runs.filter(r => r.agentId === agent.id && stateOf(r) === state) }))
    .filter(x => x.runs.length));
  return { busy, ready: agents.filter(a => !busy.some(x => x.agent === a && x.state !== 'done')) };
}
