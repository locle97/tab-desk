// Agents: what you set up once (name, instructions, model, folder, what it may do) and hand a task to.
// A run is one Claude Code session on this computer, started by the helper in the background (see
// native-host/ "Agents"). Pure: no chrome.* here, so it can be unit tested in Node. Storage, the helper
// calls and notifications live in agent-runs.js; drawing in ../agents-ui.js.
//
// Stored in chrome.storage.local:
//   agents:       [agent]  your agents (Settings › Agents); missing means the starter agents below
//   agentRuns:    [run]    the newest runs, the running ones first to be kept
//   agentFolders: { 'owner/name': folder }  the folder you last used for a GitHub repo

import { CLAUDE_EFFORTS } from './ai-core.js';
import { withoutFacts } from './guide.js';
import { takeContext, withoutContext } from './context.js';
import { plain } from './markdown.js';
import { askWords } from './allowed.js';

export const AGENTS_KEY = 'agents';
export const RUNS_KEY = 'agentRuns';
export const FOLDERS_KEY = 'agentFolders';
export const MAX_AGENTS = 12;
export const MAX_RUNS = 40;
export const MAX_RUNNING = 5;
export const MAX_INSTRUCTIONS = 4000;
export const MAX_TASK = 8000;
export const MAX_MESSAGE = 8000;
export const MODELS = ['sonnet', 'opus', 'haiku'];
/** What each is good for, in the chat's model picker (cheapest first). */
export const MODEL_SUBS = { haiku: 'Fastest and cheapest. Good for quick questions.', sonnet: 'Good for most work.', opus: 'The strongest of the three. Costs the most.' };
/** A model as you read it: "Sonnet", or a full name without its "claude-". */
export const modelName = m => (MODELS.includes(m) ? m[0].toUpperCase() + m.slice(1) : String(m || '').replace(/^claude-/, ''));
export const MODEL_RE = /^[A-Za-z0-9._:\[\]-]{1,80}$/;
export const COLORS = ['ink', 'purple', 'cyan', 'green', 'orange', 'blue', 'pink', 'red', 'yellow'];
export const LIVE = new Set(['starting', 'running']);
export const SETTLED = ['done', 'needs_you', 'failed', 'stopped'];
/** What a working agent waits for: its first permission question (see allowed.js), or null. */
export const askOf = r => (LIVE.has(r?.status) && r.asks?.[0]) || null;
/** Does it wait for you, with a question in its answer or a permission question? */
export const waitsForYou = r => r?.status === 'needs_you' || !!askOf(r);
export const LEVELS = {
  read: { label: 'Read only', sub: 'Read files, search, and run gh and git commands that only read. Good for “find out why…”.' },
  edit: { label: 'Edit and run', sub: 'Also edit files and run any command (tests, builds), and commit. It can’t push.' },
  push: { label: 'Edit, run, commit and push', sub: 'Everything above, plus git push to a branch. Never to main or master, never with --force, never merges.' },
};
/** Where an agent's sessions run. In the cloud it's a session at claude.ai/code, from a branch on GitHub. */
export const PLACES = { local: 'This computer', cloud: 'The cloud (claude.ai/code)' };
export const inCloud = a => a?.where === 'cloud';
export const LEVEL_SHORT = { read: 'read only', edit: 'edit and run, no push', push: 'edit, run, commit and push' };
export const MINUTES = [15, 30, 45, 60, 120, 240];

export const DEFAULT_AGENTS = [
  { id: 'assistant', name: 'Assistant', model: 'sonnet', level: 'push', minutes: 60, usd: 5, color: 'ink',
    instructions: 'You help with whatever the card is about: answer questions, look into problems, compare options, and do the work when asked. Read the pull requests, runs, tickets and code yourself before you answer. Say what you checked, with links and file names, and how sure you are. When a question can be read in two ways, say how you read it and answer that.' },
  { id: 'ci-fixer', name: 'CI fixer', model: 'sonnet', level: 'push', minutes: 45, usd: 3, color: 'purple',
    instructions: 'You fix failing CI on a pull request. Read the failed run with `gh run view <id> --log-failed`, reproduce the failure locally, make the smallest fix, and run the related tests. Then commit with a clear message and push to the pull request’s branch. If the failure is flaky or not caused by the pull request, don’t change code: say so and stop.' },
  { id: 'review-answerer', name: 'Review answerer', model: 'sonnet', level: 'push', minutes: 45, usd: 3, color: 'cyan',
    instructions: 'You answer review comments on a pull request. Read the unresolved review threads (`gh pr view <n> --comments`, or `gh api` for review threads). For each one, make the change the reviewer asked for, or explain why not. Run the related tests, then commit and push to the pull request’s branch. List each comment and what you did about it in your summary.' },
  { id: 'pr-babysitter', name: 'PR babysitter', model: 'sonnet', level: 'push', minutes: 120, usd: 5, color: 'blue',
    instructions: 'You look after a pull request until it’s ready to merge. Loop: wait for its checks (`gh pr checks <n> --watch`), read any failed run (`gh run view <id> --log-failed`) and fix failures the pull request caused; read unresolved review threads and make the change asked for, or reply on the thread when you disagree. Run the related tests, commit with a clear message and push to the pull request’s branch, then wait for the checks again. Don’t change code for a flaky or unrelated failure: re-run it once (`gh run rerun <id> --failed`) and say so. Stop when every check passes and no review thread is unresolved. Never merge.' },
  { id: 'investigator', name: 'Investigator', model: 'sonnet', level: 'read', minutes: 30, usd: 2, color: 'green',
    instructions: 'You find out why something happens, without changing anything. Read the code, the logs and the pull request or run you are given, and explain the cause in a few sentences with the files and lines that matter, then suggest the fix.' },
  { id: 'deployer', name: 'Deployer', model: 'sonnet', level: 'edit', minutes: 45, usd: 2, color: 'orange',
    instructions: 'You put a branch on the test environment. Find how this project deploys to test in its README, docs, scripts and workflows. Never touch production. Deploying needs the person’s yes: before you run anything that deploys, stop and ask with the exact command, the branch and the environment. Once they say yes, run exactly that, wait for it to finish, and check that the environment answers with the new version. If you can’t find a documented way to deploy to test, ask instead of guessing.' },
  { id: 'reproducer', name: 'Reproducer', model: 'sonnet', level: 'edit', minutes: 45, usd: 3, color: 'pink',
    instructions: 'You find out whether a reported problem really happens. Run the app or its tests on this computer, or call its API. You can’t click in a browser. Try the reported steps first, then vary one thing at a time. Stop when you have seen it twice with the same steps, or after five honest attempts. Report the numbered steps, what you saw and what you expected. “Could not reproduce”, with what you tried, is a good answer. Don’t fix anything, and undo test files you made.' },
];

const str = (v, n) => String(v ?? '').trim().slice(0, n);
const num = (v, lo, hi, d) => { const x = +v; return Number.isFinite(x) ? Math.min(hi, Math.max(lo, x)) : d; };
const slug = s => String(s).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'agent';

/** One agent, cleaned. Effort '' means the Claude Code effort from Settings › General. */
export function cleanAgent(a, i = 0) {
  const name = str(a?.name, 40);
  const model = str(a?.model, 80);
  return {
    id: str(a?.id, 40) || `${slug(name)}-${i}`,
    name,
    instructions: str(a?.instructions, MAX_INSTRUCTIONS),
    model: MODEL_RE.test(model) ? model : 'sonnet',
    effort: CLAUDE_EFFORTS.includes(a?.effort) ? a.effort : '',
    folder: str(a?.folder, 500),
    where: inCloud(a) ? 'cloud' : 'local',
    level: LEVELS[a?.level] ? a.level : 'edit',
    minutes: Math.round(num(a?.minutes, 1, 24 * 60, 45)),
    usd: Math.round(num(a?.usd, 0, 1000, 3) * 100) / 100,
    color: COLORS.includes(a?.color) ? a.color : COLORS[i % COLORS.length],
  };
}

/** Your agents, cleaned: names unique, ids unique. Nothing stored yet gives the starter agents; an empty list stays empty. */
export function cleanAgents(raw) {
  const list = Array.isArray(raw) ? raw : DEFAULT_AGENTS;
  const names = new Set(), ids = new Set();
  const out = [];
  list.forEach((a, i) => {
    const c = cleanAgent(a, i);
    if (!c.name || names.has(c.name.toLowerCase())) return;
    while (ids.has(c.id)) c.id = `${c.id}-${i}`;
    names.add(c.name.toLowerCase()); ids.add(c.id);
    out.push(c);
  });
  return out.slice(0, MAX_AGENTS);
}

const lineOf = name => new RegExp(`^[ \\t>*_-]*${name}:?[*_]*:?[ \\t]*(.+)$`, 'im');
const NOTE_RE = lineOf('NOTE FOR THE TEAM'), NOT_DONE_RE = lineOf('NOT DONE');
/** What a finished run's last message says: { summary, notDone (why it isn't finished, or '') }. */
export function finishOf(text) {
  const t = withoutFacts(withoutContext(text));
  const pick = re => (re.exec(t)?.[1] || '').replace(/[*_]+$/, '').trim();
  const summary = t.replace(/^\s*ASK NEXT:.*$/gim, '').replace(NOTE_RE, '').replace(NOT_DONE_RE, '').replace(/\n{3,}/g, '\n\n').trim();
  return { summary, notDone: pick(NOT_DONE_RE) };
}

/**
 * What the agent gets from the task's tabs, as lines for the prompt. Addresses and facts, not page text:
 * the agent reads them itself. items: [{ kind: 'pr'|'run'|'tab'|'link'|'summary', about (what you said the page is for), … }].
 */
export function contextLines(items) {
  const out = [];
  const add = (it, line) => out.push(`- ${line}${it.about ? `. What it’s for: ${it.about}` : ''}`);
  for (const it of items || []) {
    if (it.kind === 'pr') add(it, `Pull request #${it.number} in ${it.repo}: ${it.url}${it.head ? ` (branch ${it.head}${it.base ? ` into ${it.base}` : ''})` : ''}${it.title ? `, “${it.title}”` : ''}`);
    else if (it.kind === 'run') add(it, `GitHub Actions ${it.run ? `run ${it.run}` : `workflow ${it.file}${it.branch ? ` on ${it.branch}` : ''}`} in ${it.repo}: ${it.url}`);
    else if (it.kind === 'tab') add(it, `A tab: ${it.title ? `“${it.title}” ` : ''}${it.url}`);
    else if (it.kind === 'link') add(it, `A link in the task: ${it.url}`);
    else if (it.kind === 'summary') out.push(`- Tab Desk’s summary of “${it.title}”: ${it.summary}`);
  }
  return out;
}

/** The prompt: your task, then what Tab Desk knows about the task (its name and tabs). */
export function buildTask(task, { group = '', items = [] } = {}) {
  const lines = contextLines(items);
  return [String(task || '').trim(), ...(group || lines.length ? ['', `From Tab Desk${group ? `, task “${group}”` : ''}:`, ...lines] : [])].join('\n').trim();
}

/** A run id the helper accepts: lowercase letters and digits. */
export const newRunId = (now = Date.now()) => `${now.toString(36)}${Math.random().toString(36).slice(2, 8)}`.replace(/[^a-z0-9]/g, '').slice(0, 24);

/** The fields of a helper state kept on a run in storage (steps capped, so storage stays small). */
export function mergeState(run, st) {
  if (!st) return run;
  const pick = ['status', 'sessionId', 'cwd', 'tree', 'treeFailed', 'cloud', 'worktree', 'branch', 'now', 'files', 'result', 'question', 'error', 'costUsd', 'context', 'firstInput', 'window', 'turns', 'denied', 'startedAt', 'endedAt', 'updatedAt', 'note', 'level', 'answers', 'answered', 'taken'];
  const out = { ...run };
  for (const k of pick) if (st[k] !== undefined) out[k] = st[k];
  out.asks = st.asks || [];
  if (!st.level) out.level = run.level; // an older helper doesn't say
  if (Array.isArray(st.steps)) out.steps = st.steps.slice(-80).map(s => ({ at: s.at, kind: s.kind, text: String(s.text || '').slice(0, 200), ...(s.failed ? { failed: true } : {}), ...(s.denied ? { denied: true } : {}) }));
  return out;
}

/** Keep the newest runs, never dropping a running one for a finished one. */
export function trimRuns(list) {
  const out = [...list].sort((a, b) => (b.created || 0) - (a.created || 0));
  while (out.length > MAX_RUNS) { const i = out.map(r => LIVE.has(r.status)).lastIndexOf(false); out.splice(i < 0 ? out.length - 1 : i, 1); }
  return out;
}

const RANK = { needs_you: 0, starting: 1, running: 1, cloud: 1.5, failed: 2, done: 3, stopped: 4 };
const rank = r => (askOf(r) ? 0 : RANK[r.status] ?? 5);
/** You resolved it, and it hasn't worked since: its card says nothing about it any more. Going on with it brings it back by itself. */
export const isResolved = r => !!r.resolvedAt && !LIVE.has(r.status) && (r.endedAt || 0) <= r.resolvedAt;

/** A task's runs, several at once: the ones that need you first, then the working ones, then the rest; newest first within each. */
export function runsOfGroup(runs, group) {
  return (runs || []).filter(r => r.group === group)
    .sort((a, b) => rank(a) - rank(b) || (b.created || 0) - (a.created || 0));
}

/** One line for a card with several runs: what waits for you first, then "2 agents working", else the latest. */
export function groupChipText(list) {
  if (!list?.length) return '';
  const working = list.filter(r => LIVE.has(r.status)).length;
  return LIVE.has(list[0].status) && !askOf(list[0]) && working > 1 ? `${working} agents working` : chipText(list[0]);
}

/** The same in a few words, for a narrow card: what the agent is doing, or how it ended. */
export function groupChipShort(list) {
  if (!list?.length) return '';
  const working = list.filter(r => LIVE.has(r.status)).length;
  const head = list[0];
  if (askOf(head)) return 'Needs your OK';
  if (LIVE.has(head.status)) return working > 1 ? `${working} agents working` : doingOf(head);
  return { needs_you: 'Needs you', done: head.talk ? 'Answered' : 'Done', cloud: 'In the cloud', failed: 'Failed', limit: 'Hit its limit', stopped: 'Stopped' }[head.status] || STATUS_LABEL[head.status] || '';
}

/** The working runs (of any task) in this folder now, or in this worktree of it (tree: its name). Agents share one checkout there, so the sheet says so and each is told. */
export function folderBusy(runs, folder, tree = '') {
  const norm = p => String(p || '').trim().replace(/[\\/]+$/, '');
  const f = norm(folder);
  if (!f) return [];
  return (runs || []).filter(r => LIVE.has(r.status) && !r.worktree && (r.tree || '') === (tree || '') && (norm(r.folder) === f || norm(r.cwd) === f));
}

/** A command to take the session over in a terminal. */
export function terminalCommand(run, os = 'mac') {
  if (run?.cloud) return os === 'win' ? `cd /d "${run.folder}" && claude --teleport ${run.cloud.id}` : `cd '${String(run.folder).replace(/'/g, `'\\''`)}' && claude --teleport ${run.cloud.id}`;
  if (!run?.sessionId || !run?.cwd) return '';
  if (os === 'win') return `cd /d "${run.cwd}" && claude --resume ${run.sessionId}`;
  return `cd '${String(run.cwd).replace(/'/g, `'\\''`)}' && claude --resume ${run.sessionId}`;
}

export const STATUS_LABEL = { starting: 'Starting', running: 'Working', done: 'Done', needs_you: 'Needs you', failed: 'Failed', stopped: 'Stopped', cloud: 'In the cloud' };

const mins = ms => { const m = Math.max(0, Math.round(ms / 60000)); return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`; };
export const money = v => (v > 0 ? (v < 0.01 ? '<$0.01' : `$${v.toFixed(2)}`) : '');

/** A token count, short: "<1k", "48k", "1M", "1.3M". */
export const tokens = n => { const k = Math.round(n / 1000); return !n ? '0' : k < 1 ? '<1k' : k < 1000 ? `${k}k` : `${Math.round(n / 1e5) / 10}M`; };

/** One line about where a run is: "Working for 12 min · $0.41", "Finished 4 min ago · 14 min · $0.63". */
export function runMeta(run, now = Date.now()) {
  const cost = money(run.costUsd);
  if (LIVE.has(run.status)) return [run.status === 'starting' ? 'Starting' : `Working for ${mins(now - (run.created ?? run.startedAt ?? now))}`, cost && `${cost} so far`].filter(Boolean).join(' · ');
  const ago = run.endedAt ? `${mins(now - run.endedAt)} ago` : '';
  const took = run.endedAt && !run.cloud ? mins(run.endedAt - (run.created ?? run.startedAt ?? run.endedAt)) : '';
  const head = { done: 'Finished', needs_you: 'Stopped with a question', failed: 'Failed', stopped: 'Stopped', cloud: 'Last message to the cloud' }[run.status] || 'Ended';
  return [ago ? `${head} ${ago}` : head, took, cost].filter(Boolean).join(' · ');
}

// What a command is for, by the word it starts with.
const COMMANDS = [
  [/^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:test|smoke|e2e)|npx\s+(?:vitest|jest|playwright|mocha)|vitest|jest|pytest|python3?\s+-m\s+(?:pytest|unittest)|node\s+--test|go\s+test|cargo\s+test|(?:\.\/)?(?:mvnw?|gradlew?)\s+.*\b(?:test|verify|check)|dotnet\s+test|make\s+(?:test|check)|rspec|phpunit)\b/, 'Running tests'],
  [/^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:lint|typecheck|type-check|format)|npx\s+(?:eslint|tsc|prettier)|eslint|tsc|prettier|ruff|mypy)\b/, 'Checking the code'],
  [/^(?:(?:npm|pnpm|yarn|bun)\s+(?:i|ci|install|add)|yarn$|pip3?\s+install|bundle\s+install|poetry\s+install|go\s+mod)\b/, 'Installing packages'],
  [/^(?:(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?build|npx\s+(?:vite|webpack|next)\s+build|go\s+build|cargo\s+build|(?:\.\/)?(?:mvnw?|gradlew?)|dotnet\s+build|docker\s+build|make)\b/, 'Building'],
  [/^git\s+push\b/, 'Pushing changes'],
  [/^git\s+commit\b/, 'Committing changes'],
  [/^git\b/, 'Checking git'],
  [/^gh\b/, 'Checking GitHub'],
  [/^(?:rg|grep|find|fd|ag)\b/, 'Searching files'],
  [/^(?:ls|cat|head|tail|sed\s+-n|wc|tree|less|jq|stat|pwd)\b/, 'Reading files'],
  [/^(?:curl|wget)\b/, 'Reading the web'],
];
/** A command in two or three words. What comes first counts, after moving to a folder or setting variables. */
function commandWord(cmd) {
  const parts = String(cmd).split(/&&|\|\||[;|\n]/).map(p => p.trim().replace(/^(?:\w+=\S*\s+)+/, '')).filter(p => p && !/^(?:cd|export|source|set|echo|sleep|timeout)\b/.test(p));
  return COMMANDS.find(([re]) => re.test(parts[0] || ''))?.[1] || 'Running a command';
}
/** "mcp__claude_ai_Jira__search_issues" → "Using Jira"; a tool of Claude Code's own has no server. */
function toolWord(name) {
  const server = /^mcp__(.+?)__/.exec(name)?.[1];
  if (!server) return /^(?:Task|Todo)/.test(name) ? 'Planning' : 'Working';
  const n = server.replace(/^(?:claude_ai|plugin)_/, '').replace(/[_-]+/g, ' ').replace(/\bmcp\b/gi, '').trim() || server;
  return `Using ${n[0].toUpperCase()}${n.slice(1)}`;
}
/** The latest step of the turn a run is in: a tool it used, not its words or yours. */
function stepNow(run) {
  const from = run.answers?.at(-1)?.at || 0;
  return (run.steps || []).findLast(x => x.at > from && !['you', 'say', 'ok', 'no'].includes(x.kind));
}
/**
 * What a working agent is doing, in a few words: "Running tests", "Editing retry.ts", "Using Jira".
 * It keeps saying so while the agent thinks between two steps of its turn; '' when it isn't working.
 */
export function doingOf(run) {
  if (!LIVE.has(run?.status)) return '';
  if (/^Stopping/.test(run.now || '')) return 'Stopping';
  if (run.status === 'starting') return /worktree/.test(run.now || '') ? 'Making its worktree' : 'Starting';
  if (askOf(run)) return 'Waiting for your OK';
  const s = stepNow(run);
  if (!s) return 'Thinking';
  const text = String(s.text || '');
  switch (s.kind) {
    case 'read': return 'Reading files';
    case 'search': return 'Searching files';
    case 'edit': { const f = text.replace(/^\w+ /, '').split(/[\\/]/).at(-1); return f && f.length <= 24 ? `Editing ${f}` : 'Editing files'; }
    case 'run': return commandWord(text.replace(/^Ran /, ''));
    case 'web': return /^Searched/.test(text) ? 'Searching the web' : 'Reading the web';
    case 'plan': return 'Planning';
    default: return /^Asked a helper/.test(text) ? 'Asking a helper' : toolWord(text.replace(/^Used /, ''));
  }
}

/** What goes beside doingOf: the command, the file, the words it searches for, or the tool. */
export function doingDetail(run) {
  const s = LIVE.has(run?.status) && stepNow(run);
  if (!s) return '';
  const text = String(s.text || '').replace(/^(?:Read|Edited|Wrote|Ran|Opened|Searched for|Looked for files|Searched the web for|Asked a helper agent:|Working on:|Used) /, '');
  const tool = /^mcp__.+?__(.+)$/.exec(text)?.[1];
  // “Editing retry.ts” already says the file.
  return tool ? tool.replace(/[_-]+/g, ' ') : doingOf(run).endsWith(` ${text}`) ? '' : text;
}

const lower = s => s[0].toLowerCase() + s.slice(1);
/** The row chip's words: "CI fixer · running tests", "CI fixer needs you". */
export function chipText(run) {
  const n = run.name || 'Agent';
  if (askOf(run)) return `${n} needs your OK`;
  if (LIVE.has(run.status)) return `${n} · ${lower(doingOf(run))}`;
  return { done: run.talk ? `${n} answered` : `${n} done`, needs_you: `${n} needs you`, failed: `${n} failed`, stopped: `${n} stopped`, cloud: `${n} in the cloud` }[run.status] || n;
}

/** What an answer that only wrote to the card's context says in a notification. */
const savedLine = text => { const n = takeContext(text).ops.find(o => o.op === 'note'); return n ? `Saved to context: ${n.title}` : ''; };

/** A notification's title and message for a run that settled. */
export function notification(run) {
  const where = run.group ? ` · ${run.group}` : '', ask = askOf(run);
  if (ask) return { title: `${run.name} needs your OK${where}`.slice(0, 120), message: askWords(ask, run.name).line.slice(0, 300) };
  const notDone = run.status === 'done' ? finishOf(run.result).notDone : '';
  if (notDone) return { title: `${run.name} couldn’t finish${where}`.slice(0, 120), message: notDone.slice(0, 300) };
  const title = { done: `${run.name} ${run.talk ? 'answered' : 'finished'}${where}`, needs_you: `${run.name} needs you${where}`, failed: `${run.name} failed${where}`, stopped: `${run.name} stopped${where}` }[run.status] || `${run.name}${where}`;
  const first = s => plain(withoutFacts(withoutContext(s)).replace(/\n?NEEDS YOU:.*$/is, '').replace(/^\s*ASK NEXT:.*$/gim, ''));
  const message = run.status === 'needs_you' ? plain(run.question) : run.status === 'done' ? first(run.result) || savedLine(run.result) : run.error || first(run.result);
  return { title: title.slice(0, 120), message: String(message || '').slice(0, 300) };
}
