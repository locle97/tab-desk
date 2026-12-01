// The action board: every tab group once, in the lane of the next thing that has to happen.
// Lanes are ordered by who acts next: you first (Need action, Need review, Need test), then the
// agents (Agent working), then finished groups (Idle). A group you mark Done sits on one line below.
// Pure functions only, so they can be tested without Chrome; board-ui.js draws and stores.

import { rollupStatus, setStatuses } from './ai-core.js';
import { DEFAULT_LANES, cleanLanes, lanesSig, parkedLane } from './lanes.js';

// The current lanes (Settings › Board). setLanes() refills these in place, so importers see the current ones.
export const LANES = [];
export const LANE_LABEL = { done: 'Done' };
export const LANE_WHO = {};
export const LANE_COLOR = {};
export const LANE_WHY = {};
export const LANE_EMPTY = {};
export const LANE_BUTTONS = {};
/** What you can do from a group's resume card, per lane: [label, lane it moves to (or a command)]. */
export const MOVES = {};
/** Lanes from most to least urgent. Done is the least. */
const URGENCY = [];
let PARKED = 'idle';
let current = DEFAULT_LANES;

const WHY = { you: 'waiting on you', agent: 'no need to look', nobody: 'ready for a next task' };
const EMPTY = { you: 'Nothing here needs you.', agent: 'Nothing is running.', nobody: 'Drag a group here to park it.' };
const DEFAULT_WHY = { action: 'blocked on you', review: 'ready for you to check', test: 'try it yourself' };
const DEFAULT_EMPTY = { action: 'Nothing is blocked on you.', review: 'Nothing to review.', test: 'Nothing to test.', working: 'No agent is running.' };

/** Use a lane setup (checked with cleanLanes) for the board and for the statuses the AI picks from. */
export function setLanes(raw) {
  const lanes = cleanLanes(raw);
  current = lanes;
  LANES.length = 0; URGENCY.length = 0;
  for (const o of [LANE_LABEL, LANE_WHO, LANE_COLOR, LANE_WHY, LANE_EMPTY, LANE_BUTTONS, MOVES]) for (const k of Object.keys(o)) delete o[k];
  for (const l of lanes) {
    LANES.push(l.id); URGENCY.push(l.id);
    LANE_LABEL[l.id] = l.label; LANE_WHO[l.id] = l.who; LANE_COLOR[l.id] = l.color;
    LANE_WHY[l.id] = DEFAULT_WHY[l.id] && l.label === DEFAULT_LANES.find(d => d.id === l.id)?.label ? DEFAULT_WHY[l.id] : WHY[l.who];
    LANE_EMPTY[l.id] = DEFAULT_EMPTY[l.id] && l.label === DEFAULT_LANES.find(d => d.id === l.id)?.label ? DEFAULT_EMPTY[l.id] : EMPTY[l.who];
    LANE_BUTTONS[l.id] = l.buttons;
    MOVES[l.id] = l.moves.map(m => [m.label, m.to]);
  }
  LANE_LABEL.done = 'Done';
  MOVES.done = [['Not done yet', 'auto']];
  URGENCY.push('done');
  PARKED = parkedLane(lanes);
  setStatuses(lanes, lanesSig(lanes));
  return lanes;
}
export const currentLanes = () => current;
/** Lanes whose rows wait on you: loud, counted in "need you", with Acknowledge. */
export const isYouLane = lane => LANE_WHO[lane] === 'you';

export const SNOOZE_MS = 60 * 60 * 1000;
export const AWAY_MS = 30 * 60 * 1000;      // away this long → the board says what changed
export const NOTE_ASK_MS = 60 * 1000;       // in a group this long → leaving it asks for a note
export const TRAIL_MAX = 8;
export const FORGET_MS = 30 * 24 * 60 * 60 * 1000; // entries of groups not seen for 30 days are dropped

/** A tab status → the lane it puts its group in. Reference, unknown and no status go to the parked lane. */
export function laneOfStatus(s) {
  return LANES.includes(s) ? s : PARKED;
}

export const moreUrgent = (a, b) => URGENCY.indexOf(a) < URGENCY.indexOf(b);

/**
 * The lane a group is in.
 * A lane you set (by a move, a drag or Acknowledge) holds until something new happens: a tab status
 * written after your move that is more urgent than the lane you chose. Statuses the AI wrote before
 * your move are what you already dealt with, so they never pull the group back. (A re-read of an
 * unchanged page keeps its old status and time, so Triage all doesn't undo your move either.)
 * `writtenAt(t)` is when a tab's status was last written (0 when unknown).
 * `expired` tells the caller to forget the lane you set; `reason` is the tab status that ended it.
 * A snoozed group waits in Idle until the snooze ends.
 */
export function groupLane(tabs, statusOf, entry = {}, now = Date.now(), writtenAt = () => 0) {
  const auto = laneOfStatus(rollupStatus(tabs.map(statusOf)));
  // A lane you set that no longer exists (you deleted it) is forgotten.
  const o = entry.override && (LANES.includes(entry.override.lane) || entry.override.lane === 'done') ? entry.override : null;
  let manual = !!o, reason = null;
  if (o) {
    // Only statuses written after your move count, and only when they ask more of you than your lane.
    const fresh = tabs.filter(t => statusOf(t) && writtenAt(t) > (o.at || 0));
    const newer = laneOfStatus(rollupStatus(fresh.map(statusOf)));
    // A group you marked Done only comes back for work: a newer "finished" (Idle) doesn't reopen it.
    if (fresh.length && moreUrgent(newer, o.lane) && !(o.lane === 'done' && newer === 'idle')) { manual = false; reason = newer; }
  }
  const lane = manual ? o.lane : auto;
  const snoozed = !!entry.snoozeUntil && entry.snoozeUntil > now && lane !== 'done';
  return { lane: snoozed ? 'idle' : lane, auto, manual, snoozed, expired: !!entry.override && !manual, reason };
}

/** Where Acknowledge puts a group: the lane of a tab an agent is still working on, else the parked lane. */
export function ackLane(tabs, statusOf) {
  const running = LANES.find(l => LANE_WHO[l] === 'agent' && tabs.some(t => statusOf(t) === l));
  return running || PARKED;
}

/**
 * Note a move you made (a drag, a move button, Acknowledge) on the group's trail and put it in that
 * lane, so trackLane doesn't log the same change again. Returns a new entry.
 */
export function recordMove(entry = {}, lane, text, now = Date.now(), { kind = 'move', max = TRAIL_MAX } = {}) {
  const e = { ...entry, lane, since: now, seen: now };
  e.trail = [...(entry.trail || []), { at: now, lane, text: String(text || '').slice(0, 160), by: 'you' }].slice(-max);
  e.override = { lane, at: now, kind };
  return e;
}

/**
 * What the AI should know about your decisions on this group when it reads its tabs: your note and
 * your last moves, with how long ago. Empty when there is nothing.
 */
export function historyContext(entry, now = Date.now(), max = 3) {
  if (!entry) return '';
  const ago = at => { const m = Math.max(1, Math.round((now - at) / 60000)); return m < 90 ? `${m} min ago` : `${Math.round(m / 60)} h ago`; };
  const mine = (entry.trail || []).filter(x => x.by === 'you').slice(-max);
  const note = String(entry.note || '').replace(/\s+/g, ' ').trim();
  if (!mine.length && !note) return '';
  const lines = ['The person’s own decisions on this work (newer than the page state they saw then):'];
  for (const x of mine) lines.push(`- ${ago(x.at)}: ${x.text || `moved it to ${LANE_LABEL[x.lane] || x.lane}`} (now ${LANE_LABEL[x.lane] || x.lane})`);
  if (note) lines.push(`- Their note${entry.noteAt ? ` (${ago(entry.noteAt)})` : ''}: ${note.slice(0, 300)}`);
  lines.push('A request, question, review or test that was already on the page when they decided is handled. ' +
    'Choose Need action, Need review or Need test only for something new since then.');
  return lines.join('\n');
}

/**
 * The tab a row is about: the one whose status put the group in its lane, the most recently used
 * of those; otherwise the group's most recently used tab.
 */
export function leadTab(tabs, statusOf, lane) {
  const recent = list => list.reduce((a, t) => (!a || (t.lastAccessed || 0) > (a.lastAccessed || 0) ? t : a), null);
  return recent(tabs.filter(t => laneOfStatus(statusOf(t)) === lane && statusOf(t))) || recent(tabs);
}

/** A label read from the summary, for a "switch to the tab" button with no label: Answer, Fix or Open. */
export function autoLabel(text = '') {
  if (/\?|\bask|permission|approv|confirm|decid|answer|reply|choose|pick/i.test(text)) return 'Answer';
  if (/fail|error|conflict|broken|crash|red\b/i.test(text)) return 'Fix';
  return 'Open';
}

/** A row's buttons, from its lane's setup, with labels filled in: [{ label, action, to?, arg? }]. Main button first. */
export function rowButtons(lane, text = '') {
  if (lane === 'done') return [{ label: 'Save & close', action: 'saveClose' }];
  return (LANE_BUTTONS[lane] || [{ label: '', action: 'open' }]).map(b => ({ ...b, label: b.label || autoLabel(text) }));
}

/** The row's main button label. */
export const actionLabel = (lane, text = '') => rowButtons(lane, text)[0].label;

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
setLanes(DEFAULT_LANES);
