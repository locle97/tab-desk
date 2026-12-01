// The board: every tab group is one task on a production line of stages (lib/lanes.js). A task moves
// one stage forward at a time, or back to any earlier stage, and Done ends the line. For each task the
// AI answers "is it ready for the next stage?" (ready, not yet, needs you); that verdict is shown on the
// row and never moves a task by itself, unless the stage says to move on automatically.
// Pure functions only, so they can be tested without Chrome; board-ui.js draws and stores.

import { cleanLanes, DEFAULT_STAGES } from './lanes.js';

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
export const NOTE_ASK_MS = 60 * 1000;       // in a group this long → leaving it asks for a note
export const TRAIL_MAX = 8;
export const FORGET_MS = 30 * 24 * 60 * 60 * 1000; // entries of groups not seen for 30 days are dropped

/** The stage a task is in: its saved stage while that still exists, else the first stage. */
export const stageOf = (entry = {}) => (entry.stage === 'done' || LANES.includes(entry.stage) ? entry.stage : LANES[0]);
/** The stage after this one ('done' after the last). */
export const nextOf = id => (id === 'done' ? null : LANES[LANES.indexOf(id) + 1] || 'done');
/** A task nobody has moved yet can be placed in any stage; after that it moves one step at a time. */
export const isPlaced = (entry = {}) => !!entry.placed && (entry.stage === 'done' || LANES.includes(entry.stage));

/**
 * Whether a task in `from` may go to `to`: the next stage, or back to any earlier stage. From Done it
 * can go back to the last stage. A task you haven't placed yet can go anywhere.
 */
export function canMove(from, to, placed = true) {
  if (from === to || !(to === 'done' || LANES.includes(to))) return false;
  if (!placed) return true;
  if (from === 'done') return to === LANES.at(-1);
  if (to === nextOf(from)) return true;
  return to !== 'done' && LANES.indexOf(to) < LANES.indexOf(from);
}
/** 'next', 'back', 'place' or null: the kind of move from → to. */
export function moveKind(from, to, placed = true) {
  if (!canMove(from, to, placed)) return null;
  if (!placed) return 'place';
  return to === nextOf(from) ? 'next' : 'back';
}

/**
 * Move a task and note it on its trail ("since you last looked"). by: 'you' or 'auto' (a stage that
 * moves on by itself). Returns a new entry.
 */
export function recordMove(entry = {}, to, text, now = Date.now(), { by = 'you', max = TRAIL_MAX } = {}) {
  const e = { ...entry, stage: to, placed: true, since: now, seen: now };
  e.trail = [...(entry.trail || []), { at: now, lane: to, text: String(text || '').slice(0, 160), by }].slice(-max);
  return e;
}

/** The verdict that applies to a task now: one given for its current stage, or null. */
export const verdictFor = (entry, v) => (v && v.stage === stageOf(entry) ? v : null);

/**
 * Note a new verdict on the trail when it changed (ready / needs you), so the welcome-back strip can say
 * so. Returns { entry, changed }.
 */
export function trackVerdict(entry = {}, v, now = Date.now(), max = TRAIL_MAX) {
  const key = v ? `${v.stage}:${v.verdict}` : '';
  if (!v || entry.lastVerdict === key) return { entry, changed: false };
  const e = { ...entry, lastVerdict: key };
  if (v.verdict !== 'not_yet') e.trail = [...(entry.trail || []), { at: now, lane: v.stage, v: v.verdict, text: String(v.reason || '').slice(0, 160) }].slice(-max);
  return { entry: e, changed: true };
}

/**
 * What the AI should know about your decisions on this task when it checks it: your note and your
 * last moves, with how long ago. Empty when there is nothing.
 */
export function historyContext(entry, now = Date.now(), max = 3) {
  if (!entry) return '';
  const ago = at => { const m = Math.max(1, Math.round((now - at) / 60000)); return m < 90 ? `${m} min ago` : `${Math.round(m / 60)} h ago`; };
  const mine = (entry.trail || []).filter(x => x.by === 'you').slice(-max);
  const note = String(entry.note || '').replace(/\s+/g, ' ').trim();
  if (!mine.length && !note) return '';
  const lines = ['The person’s own decisions on this task (newer than the page state they saw then):'];
  for (const x of mine) lines.push(`- ${ago(x.at)}: ${x.text || `moved it to ${LANE_LABEL[x.lane] || x.lane}`} (now in ${LANE_LABEL[x.lane] || x.lane})`);
  if (note) lines.push(`- Their note${entry.noteAt ? ` (${ago(entry.noteAt)})` : ''}: ${note.slice(0, 300)}`);
  lines.push('Something that was already on the pages when they decided is dealt with. Say needs_you only for something new since then.');
  return lines.join('\n');
}

/** The tab a row is about: the most recently used tab that needs action, else the most recently used tab. */
export function leadTab(tabs, statusOf) {
  const recent = list => list.reduce((a, t) => (!a || (t.lastAccessed || 0) > (a.lastAccessed || 0) ? t : a), null);
  return recent(tabs.filter(t => statusOf(t) === 'action')) || recent(tabs);
}

/** A label read from the text, for the button of a task that needs you: Answer, Fix or Open. */
export function autoLabel(text = '') {
  if (/\?|\bask|permission|approv|confirm|decid|answer|reply|choose|pick/i.test(text)) return 'Answer';
  if (/fail|error|conflict|broken|crash|red\b/i.test(text)) return 'Fix';
  return 'Open';
}

/**
 * A row's buttons, main one first: [{ label, action, arg?, to?, on? }]. The main button sets up a watcher
 * (or shows the one running); without AI it switches to the tab. A task that needs you also gets a
 * button to its tab (Answer, Fix or Open). The stage's own buttons follow. Moving a task is a drag.
 */
export function rowButtons(stage, verdict = null, text = '', { watching = false, canWatch = true } = {}) {
  if (stage === 'done') return [{ label: 'Save & close', action: 'saveClose' }];
  const next = nextOf(stage);
  const out = [canWatch ? { label: 'Watch', action: 'watch', on: watching } : { label: 'Open', action: 'open' }];
  if (verdict?.verdict === 'needs_you' && !verdict.ack) {
    const label = autoLabel(verdict.reason || text);
    if (canWatch || label !== 'Open') out.push({ label, action: 'open' });
  }
  return [...out, ...(STAGE[stage]?.buttons || []).map(b => (b.action === 'openNext' ? { ...b, to: next } : { ...b }))];
}

/** Oldest waiting first. */
export const sortRows = rows => [...rows].sort((a, b) => (a.since || 0) - (b.since || 0) || a.name.localeCompare(b.name));

/** Trail lines written after `since`, across groups, oldest first: [{ name, lane, text, at, v?, by? }]. */
export function changesSince(entries, since) {
  const out = [];
  for (const [name, e] of Object.entries(entries || {})) {
    for (const x of e?.trail || []) if (x.at > since) out.push({ name, ...x });
  }
  return out.sort((a, b) => a.at - b.at);
}

/** One line for the welcome-back strip: "Docs site is ready for Test and Payments needs you." */
export function changesLine(changes) {
  const last = new Map();
  for (const c of changes) last.set(c.name, c); // only the latest per task
  const say = c => {
    if (c.v === 'ready') return `is ready for ${LANE_LABEL[nextOf(c.lane)] || 'the next stage'}`;
    if (c.v === 'needs_you') return 'needs you';
    return c.lane === 'done' ? 'is done' : `moved to ${LANE_LABEL[c.lane] || c.lane}`;
  };
  const parts = [...last].map(([name, c]) => `${name} ${say(c)}`);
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

setLanes(null);
