// The action board: every tab group once, in the lane of the next thing that has to happen.
// Lanes are ordered by who acts next: you first (Need action, Need review, Need test), then the
// agents (Agent working), then finished groups (Idle). A group you mark Done sits on one line below.
// Pure functions only, so they can be tested without Chrome; board-ui.js draws and stores.

import { rollupStatus } from './ai-core.js';

export const LANES = ['action', 'review', 'test', 'working', 'idle'];
export const LANE_LABEL = {
  action: 'Need action', review: 'Need review', test: 'Need test', working: 'Agent working', idle: 'Idle', done: 'Done',
};
export const LANE_WHY = {
  action: 'blocked on you', review: 'ready for you to check', test: 'try it yourself', working: 'no need to look', idle: 'ready for a next task',
};
export const LANE_EMPTY = {
  action: 'Nothing is blocked on you.', review: 'Nothing to review.', test: 'Nothing to test.', working: 'No agent is running.', idle: 'Drag a group here to park it.',
};
/** What you can do from a group's resume card, per lane: [label, lane it moves to (or a command)]. */
export const MOVES = {
  action: [['Handed back to agent', 'working'], ['Snooze 1 h', 'snooze']],
  review: [['Approved, needs test', 'test'], ['Asked for changes', 'working'], ['Done', 'done']],
  test: [['Works, mark done', 'done'], ['Found a bug', 'action']],
  working: [['Needs me now', 'action'], ['Park in Idle', 'idle']],
  idle: [['Mark done', 'done']],
  done: [['Not done yet', 'auto']],
};
export const SNOOZE_MS = 60 * 60 * 1000;
export const AWAY_MS = 30 * 60 * 1000;      // away this long → the board says what changed
export const NOTE_ASK_MS = 60 * 1000;       // in a group this long → leaving it asks for a note
export const TRAIL_MAX = 8;
export const FORGET_MS = 30 * 24 * 60 * 60 * 1000; // entries of groups not seen for 30 days are dropped

/** A tab status → the lane it puts its group in. Reference, unknown and no status count as Idle. */
export function laneOfStatus(s) {
  return s === 'action' || s === 'review' || s === 'test' || s === 'working' ? s : 'idle';
}

/** Fingerprint of a group's tabs and their statuses, to tell when "its tabs changed". */
export function statusSig(tabs, statusOf) {
  return tabs.map(t => `${t.url || t.pendingUrl || ''}=${statusOf(t) || ''}`).sort().join('|');
}

/**
 * The lane a group is in. A lane you set wins while the group's tabs and their statuses are the same
 * as when you set it; once they change, the tabs decide again (`expired` tells the caller to forget it).
 * A snoozed group waits in Idle until the snooze ends.
 */
export function groupLane(tabs, statusOf, entry = {}, now = Date.now()) {
  const sig = statusSig(tabs, statusOf);
  const auto = laneOfStatus(rollupStatus(tabs.map(statusOf)));
  const o = entry.override;
  const manual = !!o && o.sig === sig;
  const lane = manual ? o.lane : auto;
  const snoozed = !!entry.snoozeUntil && entry.snoozeUntil > now && lane !== 'done';
  return { lane: snoozed ? 'idle' : lane, auto, manual, snoozed, sig, expired: !!o && !manual };
}

/**
 * The tab a row is about: the one whose status put the group in its lane, the most recently used
 * of those; otherwise the group's most recently used tab.
 */
export function leadTab(tabs, statusOf, lane) {
  const recent = list => list.reduce((a, t) => (!a || (t.lastAccessed || 0) > (a.lastAccessed || 0) ? t : a), null);
  return recent(tabs.filter(t => laneOfStatus(statusOf(t)) === lane && statusOf(t))) || recent(tabs);
}

/** The row's one button. Need action reads the summary to pick Answer, Fix or Open. */
export function actionLabel(lane, text = '') {
  if (lane === 'action') {
    if (/\?|\bask|permission|approv|confirm|decid|answer|reply|choose|pick/i.test(text)) return 'Answer';
    if (/fail|error|conflict|broken|crash|red\b/i.test(text)) return 'Fix';
    return 'Open';
  }
  return { review: 'Review', test: 'Test', working: 'Peek', idle: 'Next task', done: 'Save & close' }[lane] || 'Open';
}

/**
 * Note a group's lane. When it changed, adds a line to the group's trail ("since you last looked")
 * and restarts its clock. The first time a group is seen it only starts the clock.
 * Returns { entry, changed } with a new entry object.
 */
export function trackLane(entry = {}, lane, text, now = Date.now(), max = TRAIL_MAX) {
  if (entry.lane === lane) return { entry, changed: false };
  const e = { ...entry, lane, since: now, seen: now };
  if (entry.lane) e.trail = [...(entry.trail || []), { at: now, lane, text: String(text || '').slice(0, 160) }].slice(-max);
  return { entry: e, changed: true };
}

/** Oldest waiting first. */
export const sortRows = rows => [...rows].sort((a, b) => (a.since || 0) - (b.since || 0) || a.name.localeCompare(b.name));

/** Trail lines written after `since`, across groups, oldest first: [{ name, lane, text, at }]. */
export function changesSince(entries, since) {
  const out = [];
  for (const [name, e] of Object.entries(entries || {})) {
    for (const x of e?.trail || []) if (x.at > since) out.push({ name, ...x });
  }
  return out.sort((a, b) => a.at - b.at);
}

/** One line for the welcome-back strip: "Docs site is ready for review, and Payments needs you." */
export function changesLine(changes) {
  const last = new Map();
  for (const c of changes) last.set(c.name, c.lane); // only where each group ended up
  const verb = { action: 'needs you', review: 'is ready for review', test: 'is ready to test', working: 'went back to work', idle: 'finished', done: 'is done' };
  const parts = [...last].map(([name, lane]) => `${name} ${verb[lane] || 'changed'}`);
  if (!parts.length) return 'Nothing changed while you were away.';
  if (parts.length > 4) return `${parts.slice(0, 3).join(', ')} and ${parts.length - 3} more changed.`;
  return parts.length === 1 ? `${parts[0]}.` : `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}.`;
}

/** Leaving a group asks for a note when you were in it a while and haven't written one since you came in. */
export function needsNote(entry, enteredAt, now = Date.now()) {
  if (!enteredAt || now - enteredAt < NOTE_ASK_MS) return false;
  return !entry?.note || (entry.noteAt || 0) < enteredAt;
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
