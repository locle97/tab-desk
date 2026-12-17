// Toolbar badge: how many task cards need you (board.js needsYouCount). Empty when 0.
import { needsYouCount } from './board.js';
import { WATCH_KEY } from './watch.js';
import { RUNS_KEY } from './agents.js';

export const BADGE_COLOR = '#d93025';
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
