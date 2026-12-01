// Your stages: the production line every task (tab group) moves along, one stage at a time.
// Each stage has a name, a color, who works in it, the rule for moving on ("ready for the next stage
// when…"), whether a ready task moves on by itself, an optional watcher for every task in it, and up
// to two extra row buttons. Done is always the end of the line.
// Tab statuses (Need action, Working, Idle…) stay the built-in ones below: they describe a page; the
// stage describes the task.
// Pure data and checks only (no Chrome), so they can be tested; board-ui.js loads and applies it.

export const LANES_KEY = 'boardLanes';
export const MAX_LANES = 8;
export const MAX_BUTTONS = 2;
export const COLORS = ['red', 'orange', 'yellow', 'green', 'cyan', 'blue', 'purple', 'pink', 'grey'];
export const WHO = { you: 'You', agent: 'Agent' };
export const WHO_HINT = {
  you: 'You do the work of this stage. A task here stands out and counts in “need you” when it’s ready or blocked.',
  agent: 'An agent, a pipeline or someone else works on it. Quiet until it’s ready or needs you.',
};
/** What an extra row button can do. The main button is always the stage move (or Answer when blocked). */
export const ACTIONS = {
  open: 'Switch to the tab',
  openNext: 'Switch to the tab, then move to the next stage',
  link: 'Open a link…',
  copy: 'Copy text…',
  summarize: 'Read the tabs again',
};
/** Words a stage id can't be: tab statuses and board commands. */
const RESERVED = new Set(['info', 'unknown', 'done', 'auto', 'snooze', 'ack', 'none', 'ai', 'reference', 'next', 'back']);

/* ---------- the built-in tab statuses (what the AI says about one page) ---------- */
const status = (id, label, who, hint) => ({ id, label, who, hint });
export const DEFAULT_LANES = [
  status('action', 'Need action', 'you', 'Blocked on you: answer a question, approve, reply, fix a failure or decide.'),
  status('review', 'Need review', 'you', 'Finished work for you to check: a pull request or diff waiting for your review, an agent’s finished result, a draft.'),
  status('test', 'Need test', 'you', 'Built or deployed, waiting for you to try it: a preview, a staging deploy, a change to verify by hand.'),
  status('working', 'Agent working', 'agent', 'Running or being worked on: a task in progress, a build, an agent, a draft, or waiting on others.'),
  status('idle', 'Idle', 'nobody', 'Nothing running: finished, merged, closed or sent, and waiting for you to give it a next task.'),
];

/* ---------- stages ---------- */
const stage = (id, label, color, who, exit, extra = {}) => ({ id, label, color, who, exit, auto: false, watch: '', buttons: [], ...extra });

export const DEFAULT_STAGES = [
  stage('plan', 'Plan', 'orange', 'you', 'The task is written down with what “done” means, and an agent has been given it.'),
  stage('build', 'Build', 'blue', 'agent', 'The agent finished the change (it is no longer running) and opened a pull request or shows a result to check.', { watch: 'ready' }),
  stage('review', 'Review', 'purple', 'you', 'The pull request is approved and its checks pass.'),
  stage('test', 'Test', 'cyan', 'you', 'A preview or staging deploy is live and the change works there.'),
  stage('ship', 'Ship', 'green', 'you', 'It is merged and deployed to production.', { buttons: [{ label: 'Merge', action: 'openNext' }] }),
];

export const PRESETS = {
  software: { name: 'Software task (default)', lanes: DEFAULT_STAGES },
  pr: {
    name: 'Pull request',
    lanes: [
      stage('draft', 'Draft', 'orange', 'agent', 'The pull request is open and ready for review (not a draft) with checks running.', { watch: 'ready' }),
      stage('checks', 'Checks', 'blue', 'agent', 'Every check on the pull request has passed.', { watch: 'ready' }),
      stage('review', 'Review', 'purple', 'you', 'The pull request is approved.'),
      stage('merge', 'Merge', 'green', 'you', 'The pull request is merged.', { buttons: [{ label: 'Copy link', action: 'copy', arg: '{url}' }] }),
    ],
  },
  content: {
    name: 'Writing',
    lanes: [
      stage('outline', 'Outline', 'orange', 'you', 'There is an outline with every section named.'),
      stage('draft', 'Draft', 'blue', 'agent', 'Every section has a full draft.'),
      stage('edit', 'Edit', 'purple', 'you', 'The draft has been read through and the comments are resolved.'),
      stage('publish', 'Publish', 'green', 'you', 'It is published and the link works.'),
    ],
  },
  simple: {
    name: 'Simple',
    lanes: [
      stage('doing', 'Doing', 'blue', 'agent', 'The work is finished.', { watch: 'ready' }),
      stage('check', 'Check', 'purple', 'you', 'You checked the result and it is good.'),
    ],
  },
};

const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

/** A stage id from its name: "Fix my PR" → "fix-my-pr". Unique among `taken`, never a reserved word. */
export function slug(label, taken = []) {
  const used = new Set(taken);
  let base = String(label || '').toLowerCase().normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_]+/g, '-').replace(/-+/g, '-').slice(0, 24) || 'stage';
  if (RESERVED.has(base)) base = `${base}-stage`;
  let id = base, n = 2;
  while (used.has(id) || RESERVED.has(id)) id = `${base}-${n++}`;
  return id;
}

/**
 * Check a stage setup, keeping what is valid: unique ids, known colors and roles, at most MAX_LANES
 * stages, at most MAX_BUTTONS extra buttons each. Setups saved by the lanes version (with `hint`
 * and `moves`) become stages in the same order. Returns the default stages when nothing valid is left.
 */
export function cleanLanes(raw) {
  if (!Array.isArray(raw)) return DEFAULT_STAGES;
  const out = [];
  const ids = [];
  for (const l of raw.slice(0, MAX_LANES)) {
    if (!l || typeof l !== 'object') continue;
    const label = clip(l.label, 40);
    if (!label) continue;
    const id = /^[a-z0-9][a-z0-9-]{0,31}$/.test(l.id || '') && !RESERVED.has(l.id) && !ids.includes(l.id) ? l.id : slug(label, ids);
    ids.push(id);
    const watch = l.watch === 'ready' ? 'ready' : clip(l.watch, 400);
    out.push({
      id, label,
      color: COLORS.includes(l.color) ? l.color : 'grey',
      who: l.who === 'agent' ? 'agent' : 'you',
      exit: clip(l.exit ?? l.hint, 300) || 'The work of this stage is finished.',
      auto: l.auto === true,
      watch,
      buttons: (Array.isArray(l.buttons) ? l.buttons : []).filter(b => b && b.action in ACTIONS).slice(0, MAX_BUTTONS).map(b => {
        const x = { label: clip(b.label, 24), action: b.action };
        if (b.action === 'link' || b.action === 'copy') x.arg = String(b.arg ?? '').trim().slice(0, 500);
        return x;
      }).filter(b => b.label && (b.arg === undefined || b.arg)),
    });
  }
  return out.length ? out : DEFAULT_STAGES;
}

/** Plain copy of a setup, for editing. */
export const cloneLanes = lanes => JSON.parse(JSON.stringify(lanes));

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
