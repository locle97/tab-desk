// The board: every tab group is one task on a line of stages (lib/lanes.js), with Done at the end.
// You move a task to any stage, forward or back, in one step.
// Pure functions only, so they can be tested without Chrome; board-ui.js draws and stores.

import { cleanLanes, DEFAULT_STAGES } from './lanes.js';
import { waitsForYou } from './agents.js';

// The current stages (Settings › Stages). setLanes() refills these in place, so importers see the current ones.
export const LANES = [];
export const LANE_LABEL = { done: 'Done' };
export const LANE_WHO = {};
export const LANE_COLOR = {};
export const STAGE = {};
let current = DEFAULT_STAGES;

/** Use a stage setup (checked with cleanLanes). Returns the stages. */
export function setLanes(raw) {
  const stages = cleanLanes(raw);
  current = stages;
  LANES.length = 0;
  for (const o of [LANE_LABEL, LANE_WHO, LANE_COLOR, STAGE]) for (const k of Object.keys(o)) delete o[k];
  for (const l of stages) { LANES.push(l.id); LANE_LABEL[l.id] = l.label; LANE_WHO[l.id] = l.who; LANE_COLOR[l.id] = l.color; STAGE[l.id] = l; }
  LANE_LABEL.done = 'Done';
  return stages;
}
export const currentLanes = () => current;

export const AWAY_MS = 30 * 60 * 1000;      // away this long → the board says what changed
export const TRAIL_MAX = 8;
export const FORGET_MS = 30 * 24 * 60 * 60 * 1000; // entries of groups not seen for 30 days are dropped

/** The stage a task is in: its saved stage while that still exists, else the first stage. */
export const stageOf = (entry = {}) => (entry.stage === 'done' || LANES.includes(entry.stage) ? entry.stage : LANES[0]);
/** The stage after this one ('done' after the last). */
export const nextOf = id => (id === 'done' ? null : LANES[LANES.indexOf(id) + 1] || 'done');
/** Whether the task's stage was set by you (else Tab Desk put it in the first stage). */
export const isPlaced = (entry = {}) => !!entry.placed && (entry.stage === 'done' || LANES.includes(entry.stage));

/** Whether a task in `from` may go to `to`: any other stage, or Done. */
export function canMove(from, to) {
  return from !== to && (to === 'done' || LANES.includes(to));
}
/** 'next' (forward), 'back' or null: the kind of move from → to. */
export function moveKind(from, to) {
  if (!canMove(from, to)) return null;
  const at = x => (x === 'done' ? LANES.length : LANES.indexOf(x));
  return at(to) > at(from) ? 'next' : 'back';
}

/**
 * Move a task and note it on its trail ("since you last looked"). Returns a new entry.
 */
export function recordMove(entry = {}, to, text, now = Date.now(), { by = 'you', max = TRAIL_MAX } = {}) {
  const e = { ...entry, stage: to, placed: true, since: now, seen: now };
  e.trail = [...(entry.trail || []), { at: now, lane: to, text: String(text || '').slice(0, 160), by }].slice(-max);
  return e;
}

/** The tab a row is about: the most recently used one. */
export function leadTab(tabs) {
  return tabs.reduce((a, t) => (!a || (t.lastAccessed || 0) > (a.lastAccessed || 0) ? t : a), null);
}

/**
 * A card's tab list, in the tab strip's order (window, then position), so switching tabs never reshuffles it.
 * The same page open in several tabs shows once: [{ t, same }], with t the active copy if there is one.
 */
export function cardTabs(tabs) {
  const by = new Map();
  for (const t of [...tabs].sort((a, b) => (a.windowId || 0) - (b.windowId || 0) || (a.index || 0) - (b.index || 0))) {
    const k = t.url || t.pendingUrl || `#${t.id}`;
    const cur = by.get(k);
    if (cur) cur.same.push(t); else by.set(k, { t, same: [t] });
  }
  // A tab you're on shows as the page's row, so the marks of a watched copy aren't lost.
  return [...by.values()].map(x => ({ ...x, t: x.same.find(y => y.active) || x.t }));
}

/**
 * A row's buttons, main one first: [{ label, action, arg?, to? }]. The main button sets up a watcher
 * (or shows the one running). The stage's own buttons follow. Moving a task is a drag.
 */
export function rowButtons(stage, { watching = false } = {}) {
  if (stage === 'done') return [{ label: 'Save & close', action: 'saveClose' }];
  const next = nextOf(stage);
  return [{ label: 'Watch', action: 'watch', on: watching }, ...(STAGE[stage]?.buttons || []).map(b => (b.action === 'openNext' ? { ...b, to: next } : { ...b }))];
}

/** Oldest waiting first. */
export const sortRows = rows => [...rows].sort((a, b) => (a.since || 0) - (b.since || 0) || a.name.localeCompare(b.name));

/** Trail lines written after `since`, across groups, oldest first: [{ name, lane, text, at, by? }]. */
export function changesSince(entries, since) {
  const out = [];
  for (const [name, e] of Object.entries(entries || {})) {
    for (const x of e?.trail || []) if (x.at > since) out.push({ name, ...x });
  }
  return out.sort((a, b) => a.at - b.at);
}

/** One line for the welcome-back strip: "Docs site moved to Test and Payments is done." Old verdict lines are skipped. */
export function changesLine(changes) {
  const last = new Map();
  for (const c of changes) if (!c.v) last.set(c.name, c); // only the latest move per task
  const say = c => (c.lane === 'done' ? 'is done' : `moved to ${LANE_LABEL[c.lane] || c.lane}`);
  const parts = [...last].map(([name, c]) => `${name} ${say(c)}`);
  if (!parts.length) return 'Nothing changed while you were away.';
  if (parts.length > 4) return `${parts.slice(0, 3).join(', ')} and ${parts.length - 3} more changed.`;
  return parts.length === 1 ? `${parts[0]}.` : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}.`;
}

/** How long the person was away, or 0 when it's less than AWAY_MS. */
export const awayFor = (lastActive, now = Date.now()) => (lastActive && now - lastActive >= AWAY_MS ? now - lastActive : 0);

/** Drop entries for groups not seen in FORGET_MS. Returns a new object. */
export function forgetOld(entries, now = Date.now()) {
  return Object.fromEntries(Object.entries(entries || {}).filter(([, e]) => now - (e?.seen || e?.noteAt || 0) < FORGET_MS));
}

/** "4m", "1h 5m", "3d": time in a lane. */
export function ageLabel(ms) {
  const m = Math.max(0, Math.floor(ms / 60000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return m % 60 && h < 10 ? `${h}h ${m % 60}m` : `${h}h`;
  return `${Math.floor(h / 24)}d`;
}

/** "2 h 10 m" for the welcome-back strip. */
export function awayLabel(ms) {
  const m = Math.round(ms / 60000);
  const h = Math.floor(m / 60);
  if (h >= 48) return `${Math.round(h / 24)} days`;
  return h ? `${h} h${m % 60 ? ` ${m % 60} m` : ''}` : `${m} m`;
}

setLanes(null);

/**
 * The state a task's card border shows, most urgent first:
 * 'ask' (orange) when an agent waits on your answer,
 * 'done' (green) when a watcher changed or an agent finished and you haven't looked yet,
 * 'agent' (purple) while an agent works on it, 'watch' (blue) while something is watched, else ''.
 */
export function cardState(watchers = [], runs = []) {
  if (runs.some(waitsForYou)) return 'ask';
  if (watchers.some(w => w.state === 'met' && !w.seen) || runs.some(r => r.status === 'done' && !r.seen)) return 'done';
  if (runs.some(r => r.status === 'starting' || r.status === 'running')) return 'agent';
  if (watchers.some(w => w.state === 'on')) return 'watch';
  return '';
}

/** True when this task card needs you: an agent waits on you, or a watcher changed / an agent finished and you haven't seen it. */
export function cardNeedsYou(watchers = [], runs = []) {
  return runs.some(waitsForYou)
    || watchers.some(w => w.state === 'met' && !w.seen)
    || runs.some(r => r.status === 'done' && !r.seen);
}

/** How many task cards need you right now (each card counts once). `cards` is [{ watchers, runs }]. */
export function needsYouCount(cards = []) {
  return cards.filter(c => cardNeedsYou(c && c.watchers, c && c.runs)).length;
}

/**
 * Moving a task from search. "webhook test" ends with the start of a stage's name, so it asks to move the
 * task whose name has the other words there: `stage` is set and that move comes first. Without a stage,
 * a search that finds only one or two tasks offers every stage for the first one.
 * @param tasks {{id, name, stage}[]} @param stages {{id, label}[]}
 * @returns {{stage: string, moves: {id, name, to, label}[]}}
 */
export function searchMoves(q, tasks, stages) {
  const words = String(q || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return { stage: '', moves: [] };
  const has = (name, ws) => ws.every(w => name.toLowerCase().includes(w));
  const movesOf = (t, to) => to.filter(s => s.id !== t.stage).map(s => ({ id: t.id, name: t.name, to: s.id, label: s.label }));
  const whole = tasks.filter(t => has(t.name, words));
  const target = !whole.length && words.length > 1 && stages.find(s => s.label.toLowerCase().startsWith(words.at(-1)));
  if (target) {
    const found = tasks.filter(t => has(t.name, words.slice(0, -1)));
    return { stage: target.id, moves: found.slice(0, 3).flatMap(t => movesOf(t, [target])) };
  }
  return { stage: '', moves: whole.length && whole.length < 3 ? movesOf(whole[0], stages) : [] };
}
