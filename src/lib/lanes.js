// Your lane setup: the statuses the AI picks from and the lanes of the board, in one list.
// Each lane is a status you define: its name, color, who acts on it, when the AI should put a tab
// there, the row's buttons and the moves of its resume card. The order is the urgency: a group sits
// in the lane of its most urgent tab. Done is always there, as the line under the board.
// Pure data and checks only (no Chrome), so they can be tested; board-ui.js loads and applies it.

export const LANES_KEY = 'boardLanes';
export const MAX_LANES = 8;
export const MAX_BUTTONS = 2;
export const MAX_MOVES = 4;
export const COLORS = ['red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'purple', 'pink', 'grey'];
export const WHO = { you: 'You', agent: 'Agent', nobody: 'Nobody' };
export const WHO_HINT = {
  you: 'Stands out on the board, counts in “need you”, and its rows get Acknowledge.',
  agent: 'Quiet: something else is working on it, no need to look.',
  nobody: 'Parked: finished, or waiting for a next task. Tabs with no clear status go to the first such lane.',
};
/** What a row button can do. */
export const ACTIONS = {
  open: 'Switch to the tab',
  openMove: 'Switch to the tab, then move to…',
  move: 'Move to…',
  link: 'Open a link…',
  copy: 'Copy text…',
  summarize: 'Summarize again',
};
/** Words a lane id can't be: other statuses and board commands. */
const RESERVED = new Set(['info', 'unknown', 'done', 'auto', 'snooze', 'ack', 'none', 'ai', 'reference']);

const lane = (id, label, color, who, hint, buttons, moves) => ({ id, label, color, who, hint, buttons, moves });

/** Today's board. A button with no label on Need action reads the summary: Answer, Fix or Open. */
export const DEFAULT_LANES = [
  lane('action', 'Need action', 'red', 'you', 'Blocked on you: answer a question, approve, reply, fix a failure or decide.',
    [{ label: '', action: 'open' }], [{ label: 'Handed back to agent', to: 'working' }, { label: 'Snooze 1 h', to: 'snooze' }]),
  lane('review', 'Need review', 'purple', 'you', 'Finished work for you to check: a pull request or diff waiting for your review, an agent’s finished result, a draft.',
    [{ label: 'Review', action: 'open' }], [{ label: 'Approved, needs test', to: 'test' }, { label: 'Asked for changes', to: 'working' }, { label: 'Done', to: 'done' }]),
  lane('test', 'Need test', 'cyan', 'you', 'Built or deployed, waiting for you to try it: a preview, a staging deploy, a change to verify by hand.',
    [{ label: 'Test', action: 'open' }], [{ label: 'Works, mark done', to: 'done' }, { label: 'Found a bug', to: 'action' }]),
  lane('working', 'Agent working', 'blue', 'agent', 'Running or being worked on: a task in progress, a build, an agent, a draft, or waiting on others.',
    [{ label: 'Peek', action: 'open' }], [{ label: 'Needs me now', to: 'action' }, { label: 'Park in Idle', to: 'idle' }]),
  lane('idle', 'Idle', 'green', 'nobody', 'Nothing running: finished, merged, closed or sent, and waiting for you to give it a next task.',
    [{ label: 'Next task', action: 'open' }], [{ label: 'Mark done', to: 'done' }]),
];

export const PRESETS = {
  agents: { name: 'Coding agents (default)', lanes: DEFAULT_LANES },
  simple: {
    name: 'Simple',
    lanes: [
      lane('needs-me', 'Needs me', 'red', 'you', 'Anything waiting for me to do, check or decide.', [{ label: 'Open', action: 'open' }], [{ label: 'Snooze 1 h', to: 'snooze' }]),
      lane('running', 'Running', 'blue', 'agent', 'An agent, a build or another person is working on it.', [{ label: 'Peek', action: 'open' }], [{ label: 'Needs me now', to: 'needs-me' }]),
      lane('finished', 'Finished', 'green', 'nobody', 'Nothing left to do: finished, merged, closed or sent.', [{ label: 'Close', action: 'move', to: 'done' }], []),
    ],
  },
  pr: {
    name: 'Pull requests',
    lanes: [
      lane('fix-my-pr', 'Fix my PR', 'red', 'you', 'My own pull request has failing checks, conflicts or changes requested.', [{ label: 'Fix', action: 'open' }], [{ label: 'Pushed a fix', to: 'waiting' }]),
      lane('review-requested', 'Review requested', 'purple', 'you', 'A pull request where my review is requested.', [{ label: 'Review', action: 'open' }], [{ label: 'Reviewed', to: 'waiting' }]),
      lane('ready-to-merge', 'Ready to merge', 'green', 'you', 'My pull request is approved and its checks pass.', [{ label: 'Merge', action: 'openMove', to: 'done' }], []),
      lane('waiting', 'Waiting on CI or others', 'blue', 'agent', 'Checks are running, or it waits for someone else’s review.', [{ label: 'Peek', action: 'open' }], []),
      lane('merged', 'Merged', 'grey', 'nobody', 'Merged or closed.', [{ label: 'Copy link', action: 'copy', arg: '{url}' }], [{ label: 'Mark done', to: 'done' }]),
    ],
  },
  research: {
    name: 'Reading and writing',
    lanes: [
      lane('to-read', 'To read', 'orange', 'you', 'An article, paper or doc I haven’t read yet.', [{ label: 'Read', action: 'open' }], [{ label: 'Read it', to: 'later' }]),
      lane('writing', 'Writing', 'purple', 'you', 'A draft or doc I’m writing.', [{ label: 'Continue', action: 'open' }], [{ label: 'Done', to: 'done' }]),
      lane('later', 'Look up later', 'grey', 'nobody', 'Something to look up later, with no task.', [{ label: 'Open', action: 'open' }], []),
    ],
  },
};

const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

/** A lane id from its name: "Fix my PR" → "fix-my-pr". Unique among `taken`, never a reserved word. */
export function slug(label, taken = []) {
  const used = new Set(taken);
  let base = String(label || '').toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_]+/g, '-').replace(/-+/g, '-').slice(0, 24) || 'lane';
  if (RESERVED.has(base)) base = `${base}-lane`;
  let id = base, n = 2;
  while (used.has(id) || RESERVED.has(id)) id = `${base}-${n++}`;
  return id;
}

/**
 * Check a lane setup, keeping what is valid: unique ids, known colors and roles, at most MAX_LANES
 * lanes, buttons and moves that point at lanes that exist. Returns the default lanes when nothing
 * valid is left.
 */
export function cleanLanes(raw) {
  if (!Array.isArray(raw)) return DEFAULT_LANES;
  const out = [];
  const ids = [];
  for (const l of raw.slice(0, MAX_LANES)) {
    if (!l || typeof l !== 'object') continue;
    const label = clip(l.label, 40);
    if (!label) continue;
    let id = /^[a-z0-9][a-z0-9-]{0,31}$/.test(l.id || '') && !RESERVED.has(l.id) && !ids.includes(l.id) ? l.id : slug(label, ids);
    ids.push(id);
    out.push({
      id, label,
      color: COLORS.includes(l.color) ? l.color : 'grey',
      who: l.who in WHO ? l.who : 'you',
      hint: clip(l.hint, 300),
      buttons: Array.isArray(l.buttons) ? l.buttons : [],
      moves: Array.isArray(l.moves) ? l.moves : [],
    });
  }
  if (!out.length) return DEFAULT_LANES;
  const target = (to, self) => to === 'done' || (to !== self && ids.includes(to));
  for (const l of out) {
    l.buttons = l.buttons.filter(b => b && b.action in ACTIONS).slice(0, MAX_BUTTONS).map(b => {
      const x = { label: clip(b.label, 24), action: b.action };
      if (b.action === 'move' || b.action === 'openMove') x.to = b.to;
      if (b.action === 'link' || b.action === 'copy') x.arg = String(b.arg ?? '').trim().slice(0, 500);
      return x;
    }).filter(b => (b.to === undefined || target(b.to, l.id)) && (b.arg === undefined || b.arg) && (b.label || b.action === 'open'));
    if (!l.buttons.length) l.buttons = [{ label: 'Open', action: 'open' }];
    l.moves = l.moves.filter(m => m && clip(m.label, 40) && (m.to === 'snooze' || target(m.to, l.id)))
      .slice(0, MAX_MOVES).map(m => ({ label: clip(m.label, 40), to: m.to }));
  }
  return out;
}

/** True when the lanes are today's defaults as far as the AI is concerned (same statuses, names and meanings). */
export function isDefaultLanes(lanes) {
  return lanes.length === DEFAULT_LANES.length &&
    lanes.every((l, i) => l.id === DEFAULT_LANES[i].id && l.label === DEFAULT_LANES[i].label && l.hint === DEFAULT_LANES[i].hint);
}

/** What the AI prompt depends on, so saved summaries are redone once when it changes. Empty for the defaults. */
export function lanesSig(lanes) {
  return isDefaultLanes(lanes) ? '' : JSON.stringify(lanes.map(l => [l.id, l.label, l.hint, l.who]));
}

/** The lane tabs with no clear status go to: the first lane nobody acts on, else the last lane. */
export const parkedLane = lanes => (lanes.find(l => l.who === 'nobody') || lanes.at(-1)).id;

/**
 * Fill a button's link or text: {url}, {title}, {group}, {summary}. In a link, a value is URL-encoded
 * unless it starts the link (so "{url}" alone opens the tab's own address).
 */
export function fillTemplate(tpl, vars, { link = false } = {}) {
  return String(tpl || '').replace(/\{(\w+)\}/g, (m, k, at) => {
    if (!(k in vars)) return m;
    const v = String(vars[k] ?? '');
    return link && at > 0 ? encodeURIComponent(v) : v;
  });
}

/** A filled link that is safe to open: http(s) only. Null otherwise. */
export function safeLink(url) {
  const u = String(url || '').trim();
  return /^https?:\/\/[^\s]+$/i.test(u) ? u : null;
}

/** Plain copy of a setup, for editing. */
export const cloneLanes = lanes => JSON.parse(JSON.stringify(lanes));
