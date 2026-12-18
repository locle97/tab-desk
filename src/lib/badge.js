// Toolbar badge: how many task cards need you (board.js needsYouCount). Empty when 0.
import { needsYouCount } from './board.js';
import { WATCH_KEY } from './watch.js';
import { RUNS_KEY } from './agents.js';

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

export const BADGE_KEYS = [WATCH_KEY, RUNS_KEY];

/** Group watchers and runs into task cards (by group name) and count the ones that need you. */
export function countFromStorage(watchers = [], runs = []) {
  const by = new Map();
  const card = g => { if (!by.has(g)) by.set(g, { watchers: [], runs: [] }); return by.get(g); };
  for (const w of watchers) card(w.group).watchers.push(w);
  for (const r of runs) card(r.group).runs.push(r);
  return needsYouCount([...by.values()]);
}

/** Read the stored watchers and agent runs and set the toolbar badge. Returns the count. */
export async function updateBadge() {
  const got = await chrome.storage.local.get(BADGE_KEYS);
  const n = countFromStorage(got[WATCH_KEY] || [], got[RUNS_KEY] || []);
  await chrome.action.setBadgeBackgroundColor({ color: BADGE_COLOR });
  await chrome.action.setBadgeText({ text: n > 0 ? String(n) : '' });
  return n;
}
