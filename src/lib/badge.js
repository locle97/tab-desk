// Toolbar badge: how many task cards need you (board.js needsYouCount). Empty when 0.
import { needsYouCount } from './board.js';
import { WATCH_KEY } from './watch.js';
import { RUNS_KEY, isResolved } from './agents.js';
import { parsePrUrl, faviconCi } from './pr.js';
import { UNTITLED } from './model.js';

export const BADGE_COLOR = '#d93025';
export const COLOR_RED = '#d93025';
export const COLOR_ORANGE = '#e8710a';
export const COLOR_BLUE = '#1a73e8';
export const DEFAULT_TITLE = 'Tab Desk';
const ciFails = ci => (ci && typeof ci === 'object' ? ci.state : ci) === 'fail';

/** Why a card is counted, or '' when it is not. Failing CI counts even when nothing else needs you. */
export function cardReason(card = {}) {
  const watchers = card.watchers || [], runs = card.runs || [];
  if (ciFails(card.ci)) return 'CI failed';
  if (runs.some(r => r.status === 'needs_you')) return 'agent needs you';
  if (watchers.some(w => w.state === 'met' && !w.seen)) return 'watcher changed';
  if (runs.some(r => r.status === 'done' && !r.seen)) return 'agent finished';
  return '';
}

/**
 * Badge state from cards [{ group, watchers, runs, ci }] (ci: 'fail' or { state }).
 * Returns { count, color, title }: red if a counted card has failing CI, else orange if an agent needs you, else blue.
 */
export function badgeState(cards = []) {
  const counted = [];
  for (const c of cards) { const reason = c && cardReason(c); if (reason) counted.push({ group: c.group, reason, c }); }
  const red = counted.some(x => ciFails(x.c.ci));
  const orange = counted.some(x => (x.c.runs || []).some(r => r.status === 'needs_you'));
  return {
    count: counted.length,
    color: red ? COLOR_RED : orange ? COLOR_ORANGE : COLOR_BLUE,
    title: counted.length ? counted.map(x => `${x.group}: ${x.reason}`).join('\n') : DEFAULT_TITLE,
  };
}

const num = v => { const n = typeof v === 'string' ? Date.parse(v) : v; return Number.isFinite(n) && n > 0 ? n : null; };
const firstNum = (...vs) => { for (const v of vs) { const n = num(v); if (n != null) return n; } return null; };

/** When a counted card started waiting on you (ms), or null if no timestamp is known. Earliest of its counted items. */
export function waitingSince(card = {}) {
  const t = [];
  if (ciFails(card.ci)) t.push(firstNum(card.ciAt, card.ci?.at, card.ci?.since));
  for (const r of card.runs || []) {
    if (r.status === 'needs_you' || (r.status === 'done' && !r.seen)) t.push(firstNum(r.status === 'done' ? r.endedAt : null, r.updatedAt, r.endedAt, r.startedAt));
  }
  for (const w of card.watchers || []) if (w.state === 'met' && !w.seen) t.push(firstNum(w.lastChange, w.metAt, w.updatedAt));
  const known = t.filter(x => x != null);
  return known.length ? Math.min(...known) : null;
}

/** The counted card (same rules as cardReason) that has waited longest; ties keep list order; unknown times come last. Null if none. */
export function nextNeedsYou(cards = []) {
  let best = null, bestT = Infinity;
  for (const c of cards || []) {
    if (!c || !cardReason(c)) continue;
    const t = waitingSince(c) ?? Infinity;
    if (!best || t < bestT) { best = c; bestT = t; }
  }
  return best;
}

export const PR_KEY = 'prBadges';
export const BADGE_KEYS = [WATCH_KEY, RUNS_KEY, PR_KEY];

/**
 * Dashboard view (URL hash) for a card from nextNeedsYou: "agent=<runId>" when an agent run needs you or
 * finished unseen, else "group=<id>" (id of the open tab group titled card.group), else '' (plain dashboard
 * when that group is not open). Null when there is no card.
 */
export function nextTarget(card, groups = []) {
  if (!card) return null;
  const runs = card.runs || [];
  const run = runs.find(r => r.status === 'needs_you') || runs.find(r => r.status === 'done' && !r.seen);
  if (run && /^[a-z0-9]+$/.test(String(run.id))) return `agent=${run.id}`;
  const g = (groups || []).find(x => (x.title || UNTITLED) === card.group);
  return g ? `group=${g.id}` : '';
}

/** Group watchers and runs (not the resolved ones) into task cards by group name: Map of group -> { group, watchers, runs }. */
export function cardsFromStorage(watchers = [], runs = []) {
  const by = new Map();
  const card = g => { if (!by.has(g)) by.set(g, { group: g, watchers: [], runs: [] }); return by.get(g); };
  for (const w of watchers) card(w.group).watchers.push(w);
  for (const r of runs) if (!isResolved(r)) card(r.group).runs.push(r);
  return by;
}

/** Group watchers and runs into task cards (by group name) and count the ones that need you. */
export function countFromStorage(watchers = [], runs = []) {
  return needsYouCount([...cardsFromStorage(watchers, runs).values()]);
}

/**
 * Names of cards (tab groups, by title) with a failing PR tab. Stored prBadges data.ci.state wins;
 * the tab's failure favicon is used only when that entry has no data. Ungrouped tabs are ignored.
 */
export function ciFailingGroups(tabs = [], groups = [], prBadges = {}) {
  const names = new Map((groups || []).map(g => [g.id, g.title || UNTITLED]));
  const out = new Set();
  for (const t of tabs || []) {
    if (t.groupId == null || t.groupId < 0 || !names.has(t.groupId)) continue;
    const pr = parsePrUrl(t.url || t.pendingUrl);
    if (!pr) continue;
    const data = prBadges?.[pr.key]?.data;
    const state = data ? data.ci?.state : faviconCi(t.favIconUrl);
    if (state === 'fail') out.add(names.get(t.groupId));
  }
  return out;
}

/** All badge cards: watchers/runs by group, plus `ci: 'fail'` on groups with a failing PR. */
export function buildCards(watchers, runs, failing = new Set()) {
  const by = cardsFromStorage(watchers, runs);
  for (const g of failing) { if (!by.has(g)) by.set(g, { group: g, watchers: [], runs: [] }); by.get(g).ci = 'fail'; }
  return [...by.values()];
}

/** Task cards as the badge sees them, plus the open tab groups: { cards, groups }. */
export async function loadCards() {
  const [got, tabs, groups] = await Promise.all([
    chrome.storage.local.get(BADGE_KEYS),
    chrome.tabs.query({}).catch(() => []),
    chrome.tabGroups.query({}).catch(() => []),
  ]);
  const failing = ciFailingGroups(tabs, groups, got[PR_KEY] || {});
  return { cards: buildCards(got[WATCH_KEY] || [], got[RUNS_KEY] || [], failing), groups };
}

/** Pick the oldest waiting card and open it: open(view) / say(title, message). Returns the view, or null when nothing waits. */
export async function openNextNeedsYou({ open, say }) {
  const { cards, groups } = await loadCards();
  const view = nextTarget(nextNeedsYou(cards), groups);
  if (view == null) { say('Nothing needs you', 'No card is waiting on you right now.'); return null; }
  await open(view);
  return view;
}

/** Read storage, tabs and tab groups and set the toolbar badge colour, text and hover title. Returns the count. */
export async function updateBadge() {
  const [got, tabs, groups] = await Promise.all([
    chrome.storage.local.get(BADGE_KEYS),
    chrome.tabs.query({}).catch(() => []),
    chrome.tabGroups.query({}).catch(() => []),
  ]);
  const failing = ciFailingGroups(tabs, groups, got[PR_KEY] || {});
  const s = badgeState(buildCards(got[WATCH_KEY] || [], got[RUNS_KEY] || [], failing));
  await chrome.action.setBadgeBackgroundColor({ color: s.color });
  await chrome.action.setBadgeText({ text: s.count > 0 ? String(s.count) : '' });
  await chrome.action.setTitle({ title: s.title });
  return s.count;
}
