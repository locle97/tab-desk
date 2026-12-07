#!/usr/bin/env node
// Tab Desk's Claude Code helper: a Chrome native messaging host.
//
// Chrome starts this script when Tab Desk asks for it and talks to it over stdin/stdout (each message
// is a 4-byte little-endian length followed by UTF-8 JSON). For each prompt it runs the Claude Code
// CLI once, non-interactively (`claude -p`), with the user's existing Claude Code sign-in, and sends
// back the answer. It never reads Claude Code's credentials; it only runs the `claude` command.
//
// Requests:  { id, type: 'ping' }
//            { id, type: 'prompt', model, system, user, effort }   effort: low | medium | high | xhigh | max
//            { id, type: 'gh', kind: 'pr', repo: 'owner/name', number }   (a pull request, through the GitHub CLI)
//            { id, type: 'gh', kind: 'run', repo: 'owner/name', run }     (an Actions run, with the failed log's tail)
//            { id, type: 'gh', kind: 'badge', repo: 'owner/name', number } (a PR's checks, Sonar and review threads, for its badge)
//            { id, type: 'gh', kind: 'workflow', repo, file: 'ci.yml', branch? }  (a workflow's latest run, read like a run)
//            { id, type: 'agent-start', run }  (start an agent: a long Claude Code session with tools, in the background)
//            { id, type: 'agent-status', ids }  { id, type: 'agent-reply', id, text }  { id, type: 'agent-stop', run }
//            { id, type: 'agent-remove', run }  { id, type: 'agent-folder', folder }   (see "Agents" below)
// Responses: { id, ok: true, version, claude: { path, version }, gh: { path, version } | null }  (ping)
//            { id, ok: true, data }                                        (gh: what `gh … --json` printed, trimmed)
//            { id, ok: true, text, model, usage }                          (prompt)
//              usage: { input, output, cacheRead, cacheWrite, costUsd, ms } as Claude Code reports them
//            { id, ok: true, run } | { id, ok: true, runs }                 (agents: a run's state, see agentState)
//            { id, ok: false, code, message }   code: no-cli | auth | model | rate | timeout | bad-request | other
//                                               gh: no-gh | gh-auth | gh-not-found
//
// No dependencies beyond Node.js 18+.

import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, rmSync, statSync, realpathSync, openSync, closeSync, appendFileSync, existsSync, renameSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, dirname, delimiter, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

export const VERSION = '1.5.0';
const HERE = dirname(fileURLToPath(import.meta.url));
const WIN = process.platform === 'win32';
const TIMEOUT_MS = Number(process.env.TABDESK_CLAUDE_TIMEOUT_MS) || 120000;
const MAX_TEXT = 200000;            // characters of prompt text we accept
const MAX_REPLY = 512 * 1024;       // Chrome refuses host messages over 1 MB
const MODEL_RE = /^[A-Za-z0-9._:\[\]-]{1,80}$/;
const children = new Set();

/* ---------- finding claude ---------- */

function readConfig() {
  try { return JSON.parse(readFileSync(join(HERE, 'config.json'), 'utf8')) || {}; } catch { return {}; }
}

const isFile = p => { try { return statSync(p).isFile(); } catch { return false; } };

/** Where `claude` is: $TABDESK_CLAUDE, then the path the installer saved, then PATH and the usual install folders. */
export function findClaude(env = process.env, config = readConfig()) {
  return findCommand('claude', [env.TABDESK_CLAUDE, config.claude], env);
}

/** Where `gh` (the GitHub CLI) is: $TABDESK_GH, then the path the installer saved, then PATH and the usual folders. */
export function findGh(env = process.env, config = readConfig()) {
  return findCommand('gh', [env.TABDESK_GH, config.gh], env);
}

function findCommand(name, first, env) {
  for (const p of first) if (p && isFile(p)) return p;
  const names = WIN ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`] : [name];
  for (const dir of searchDirs(env)) for (const n of names) { const p = join(dir, n); if (isFile(p)) return p; }
  return null;
}

/** PATH plus the folders Claude Code and Node usually live in. Chrome starts hosts with a short PATH, mostly on macOS. */
function searchDirs(env) {
  const home = homedir();
  const extra = WIN
    ? [join(home, '.local', 'bin'), join(env.APPDATA || join(home, 'AppData', 'Roaming'), 'npm'), join(home, '.claude', 'local'),
      join(env.ProgramFiles || 'C:\\Program Files', 'GitHub CLI'), join(env.ProgramFiles || 'C:\\Program Files', 'Git', 'cmd')]
    : [join(home, '.local', 'bin'), join(home, '.claude', 'local'), join(home, '.npm-global', 'bin'), join(home, '.volta', 'bin'),
      join(home, '.bun', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'];
  return [...String(env.PATH || env.Path || '').split(delimiter).filter(Boolean), ...extra];
}

/** The environment for claude: ours, with this Node's folder and the usual folders on PATH (the npm `claude` needs `node`). */
function childEnv() {
  const env = { ...process.env };
  const key = WIN ? Object.keys(env).find(k => k.toLowerCase() === 'path') || 'Path' : 'PATH';
  const dirs = [dirname(process.execPath), ...searchDirs(env)];
  env[key] = [...new Set(dirs)].join(delimiter);
  return env;
}

/* ---------- running claude ---------- */

// cmd.exe quoting for a .cmd/.bat shim (Node can only start those through a shell). Our arguments are
// flags, a checked model name and a temp file path, so double quotes around each are enough.
const winQuote = a => `"${String(a).replace(/"/g, '')}"`;

function run(cmd, args, { input = '', timeout = TIMEOUT_MS, cwd } = {}) {
  return new Promise(resolve => {
    const shell = WIN && /\.(cmd|bat)$/i.test(cmd);
    let child;
    try {
      child = shell
        ? spawn(winQuote(cmd), args.map(winQuote), { cwd, env: childEnv(), shell: true, windowsHide: true })
        : spawn(cmd, args, { cwd, env: childEnv(), windowsHide: true });
    } catch (e) {
      resolve({ error: e });
      return;
    }
    children.add(child);
    let out = '', err = '', timedOut = false;
    const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeout);
    child.stdout.on('data', d => { if (out.length < 4 * MAX_REPLY) out += d; });
    child.stderr.on('data', d => { if (err.length < 64 * 1024) err += d; });
    child.on('error', e => { clearTimeout(timer); children.delete(child); resolve({ error: e }); });
    child.on('close', code => { clearTimeout(timer); children.delete(child); resolve({ code, out, err, timedOut }); });
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

/** Turn what claude printed into a short, plain error. */
export function classify(text, status) {
  const t = String(text || '');
  if (status === 401 || status === 403 || /not logged in|please run \/login|\/login|invalid api key|authenticat|oauth|credentials?/i.test(t)) {
    return { code: 'auth', message: 'Claude Code isn’t signed in on this computer. Run `claude` in a terminal, sign in, then try again.' };
  }
  if (status === 404 || /issue with the selected model|model.*(not exist|not found|access)|unrecognized_model/i.test(t)) {
    return { code: 'model', message: 'Claude Code doesn’t know that model, or your account can’t use it. Try “haiku” in Settings.' };
  }
  if (status === 429 || /usage limit|rate limit|limit reached|too many requests/i.test(t)) {
    return { code: 'rate', message: 'Claude Code hit a usage or rate limit. Try again later.' };
  }
  if (status === 529 || /overloaded/i.test(t)) return { code: 'rate', message: 'Claude is busy right now. Try again in a moment.' };
  const line = t.replace(/\s+/g, ' ').trim().slice(0, 300);
  return { code: 'other', message: line ? `Claude Code: ${line}` : 'Claude Code failed without saying why.' };
}

export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const DEFAULT_EFFORT = 'medium';

/** The `claude -p` arguments for one prompt. No tools, no MCP servers, no saved session: just an answer. */
export function claudeArgs({ model, systemFile, effort = DEFAULT_EFFORT }) {
  // --effort comes from Tab Desk's settings (medium unless changed). Low was too shallow for watch checks.
  if (!EFFORTS.includes(effort)) effort = DEFAULT_EFFORT;
  return ['-p', '--model', model, '--effort', effort, '--output-format', 'json', '--tools', '', '--strict-mcp-config', '--no-session-persistence',
    '--system-prompt-file', systemFile];
}

const workDir = () => {
  // An empty folder, so no project's CLAUDE.md or files are in reach.
  const d = join(tmpdir(), 'tab-desk-claude');
  mkdirSync(d, { recursive: true });
  return d;
};

const NO_CLI = { code: 'no-cli', message: 'The helper can’t find Claude Code (the `claude` command). Install Claude Code, then run the helper’s install script again.' };

async function ping() {
  const claude = findClaude();
  const gh = await ghVersion();
  if (!claude) return { ok: false, ...NO_CLI, gh };
  const r = await run(claude, ['--version'], { timeout: 30000, cwd: workDir() });
  if (r.error) return { ok: false, ...NO_CLI, message: `${NO_CLI.message} (${r.error.code || r.error.message})`, gh };
  if (r.timedOut) return { ok: false, code: 'timeout', message: 'Claude Code didn’t answer `claude --version` in time.', gh };
  if (r.code !== 0) return { ok: false, ...classify(r.err || r.out), gh };
  return { ok: true, version: VERSION, agents: true, claude: { path: claude, version: r.out.trim().split('\n')[0] }, gh };
}

/* ---------- GitHub CLI ---------- */
// Only these fixed, read-only commands run, with a checked repository name and number: never arguments
// from the request as they are.

const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
const WORKFLOW_FILE_RE = /^[A-Za-z0-9_.-]{1,100}\.ya?ml$/i;
const BRANCH_RE = /^[A-Za-z0-9_./-]{1,200}$/;
const GH_TIMEOUT_MS = 40000;
export const PR_FIELDS = ['number', 'title', 'url', 'state', 'isDraft', 'author', 'baseRefName', 'headRefName', 'mergeable', 'mergeStateStatus',
  'reviewDecision', 'reviewRequests', 'latestReviews', 'statusCheckRollup', 'comments', 'labels', 'mergedAt', 'mergedBy', 'closedAt', 'updatedAt',
  'autoMergeRequest', 'additions', 'deletions', 'changedFiles'];
export const RUN_FIELDS = ['databaseId', 'number', 'attempt', 'name', 'workflowName', 'displayTitle', 'event', 'headBranch', 'headSha', 'status',
  'conclusion', 'createdAt', 'updatedAt', 'url', 'jobs'];
// One GraphQL call for a PR's badge: its checks (with each check run's summary, where Sonar writes its
// numbers), its review threads (only GraphQL knows which are resolved) and its last comments (Sonar's bot).
// One line with no double quotes, so it passes through cmd.exe quoting unchanged.
export const PR_BADGE_QUERY = [
  'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){',
  'number title url state isDraft headRefName baseRefName reviewDecision author{login}',
  ' reviewThreads(first:100){totalCount nodes{isResolved isOutdated path line originalLine comments(first:1){nodes{author{login} body url createdAt}}}}',
  ' comments(last:30){nodes{author{login} body url}}',
  ' commits(last:1){nodes{commit{oid statusCheckRollup{state contexts(first:100){nodes{__typename',
  ' ... on CheckRun{name status conclusion detailsUrl title summary checkSuite{app{slug} workflowRun{workflow{name}}}}',
  ' ... on StatusContext{context state targetUrl description}}}}}}}}}}',
].join('');
const NO_GH = { code: 'no-gh', message: 'The helper can’t find the GitHub CLI (the `gh` command). Install it from cli.github.com and run `gh auth login`.' };

/** The gh arguments for one request, or null when the request isn't one we run. */
export function ghArgs(msg) {
  const repo = String(msg?.repo || '');
  if (!REPO_RE.test(repo) || repo.includes('..')) return null;
  if (msg.kind === 'pr' && /^\d{1,10}$/.test(String(msg.number))) return ['pr', 'view', String(msg.number), '-R', repo, '--json', PR_FIELDS.join(',')];
  if (msg.kind === 'badge' && /^\d{1,10}$/.test(String(msg.number))) {
    const [owner, name] = repo.split('/');
    return ['api', 'graphql', '-f', `query=${PR_BADGE_QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`, '-F', `number=${Number(msg.number)}`];
  }
  if (msg.kind === 'workflow' && WORKFLOW_FILE_RE.test(String(msg.file))) {
    const branch = String(msg.branch || '');
    if (branch && (!BRANCH_RE.test(branch) || branch.includes('..') || branch.startsWith('-'))) return null;
    return ['run', 'list', '-R', repo, '--workflow', String(msg.file), ...(branch ? ['--branch', branch] : []), '--limit', '1', '--json', 'databaseId'];
  }
  if (msg.kind === 'run' && /^\d{1,20}$/.test(String(msg.run))) return ['run', 'view', String(msg.run), '-R', repo, '--json', RUN_FIELDS.join(',')];
  return null;
}

/** Turn what gh printed on failure into a short, plain error. */
export function classifyGh(text) {
  const t = String(text || '');
  if (/gh auth login|not logged in|authentication|HTTP 401|bad credentials/i.test(t)) return { code: 'gh-auth', message: 'The GitHub CLI isn’t signed in on this computer. Run `gh auth login` in a terminal.' };
  if (/could not resolve|not found|HTTP 404|no pull requests? found|could not find/i.test(t)) return { code: 'gh-not-found', message: 'GitHub says that pull request or run doesn’t exist, or your gh account can’t see it.' };
  if (/rate limit|HTTP 403|HTTP 429/i.test(t)) return { code: 'rate', message: 'GitHub refused or rate limited the request. Try again later.' };
  const line = t.replace(/\s+/g, ' ').trim().slice(0, 300);
  return { code: 'other', message: line ? `gh: ${line}` : 'gh failed without saying why.' };
}

const cut = (s, n) => { const t = String(s ?? ''); return t.length > n ? `${t.slice(0, n)}…` : t; };

/** Keep what a check needs, so the reply stays well under Chrome's 1 MB message limit. */
export function trimGh(kind, d) {
  if (!d || typeof d !== 'object') return {};
  if (kind === 'badge') {
    const pr = d.data?.repository?.pullRequest;
    if (!pr) return d;
    const commit = pr.commits?.nodes?.[0]?.commit;
    const nodes = commit?.statusCheckRollup?.contexts?.nodes || [];
    return { data: { repository: { pullRequest: {
      ...pr,
      reviewThreads: { totalCount: pr.reviewThreads?.totalCount || 0, nodes: (pr.reviewThreads?.nodes || []).map(t => ({ ...t,
        comments: { nodes: (t.comments?.nodes || []).slice(0, 1).map(c => ({ ...c, body: cut(c.body, 400) })) } })) },
      // Only Sonar's bot comments are read (for its numbers when it has no check run).
      comments: { nodes: (pr.comments?.nodes || []).filter(c => /sonar/i.test(c?.author?.login || '')).slice(-2).map(c => ({ ...c, body: cut(c.body, 4000) })) },
      commits: { nodes: commit ? [{ commit: { ...commit, statusCheckRollup: commit.statusCheckRollup && { ...commit.statusCheckRollup,
        contexts: { nodes: nodes.slice(0, 100).map(c => ('summary' in c ? { ...c, summary: /sonar/i.test(`${c.name} ${c.checkSuite?.app?.slug || ''}`) ? cut(c.summary, 4000) : '', title: cut(c.title, 200) } : { ...c, description: cut(c.description, 300) })) } } } }] : [] },
    } } } };
  }
  if (kind === 'pr') {
    return {
      ...d,
      comments: (d.comments || []).slice(-10).map(c => ({ author: c.author, createdAt: c.createdAt, body: cut(c.body, 1000) })),
      latestReviews: (d.latestReviews || []).slice(0, 20).map(r => ({ author: r.author, state: r.state, submittedAt: r.submittedAt, body: cut(r.body, 1000) })),
      statusCheckRollup: (d.statusCheckRollup || []).slice(0, 150).map(c => ({ __typename: c.__typename, name: c.name, workflowName: c.workflowName, status: c.status, conclusion: c.conclusion, context: c.context, state: c.state })),
    };
  }
  return {
    ...d,
    jobs: (d.jobs || []).slice(0, 60).map(j => ({ databaseId: j.databaseId, name: j.name, status: j.status, conclusion: j.conclusion,
      steps: (j.steps || []).map(x => ({ name: x.name, status: x.status, conclusion: x.conclusion })) })),
  };
}

/** The last lines of `gh run view --log-failed`, without the job/step/timestamp columns. */
export function logTail(text, lines = 80) {
  return String(text || '').split(/\r?\n/).filter(Boolean).slice(-lines)
    .map(l => l.replace(/^[^\t]*\t[^\t]*\t/, '').replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, '').replace(/\x1b\[[0-9;]*m/g, ''))
    .join('\n').slice(-6000);
}

async function ghVersion() {
  const gh = findGh();
  if (!gh) return null;
  const r = await run(gh, ['--version'], { timeout: 15000, cwd: workDir() });
  return r.code === 0 ? { path: gh, version: r.out.trim().split('\n')[0] } : null;
}

async function ghRead(msg) {
  const args = ghArgs(msg);
  if (!args) return { ok: false, code: 'bad-request', message: 'That isn’t a pull request or an Actions run.' };
  const gh = findGh();
  if (!gh) return { ok: false, ...NO_GH };
  const cwd = workDir();
  const r = await run(gh, args, { timeout: GH_TIMEOUT_MS, cwd });
  if (r.error) return { ok: false, ...NO_GH, message: `${NO_GH.message} (${r.error.code || r.error.message})` };
  if (r.timedOut) return { ok: false, code: 'timeout', message: 'gh didn’t answer in time.' };
  if (r.code !== 0) return { ok: false, ...classifyGh(r.err || r.out) };
  let d;
  try { d = JSON.parse(r.out); } catch { return { ok: false, code: 'other', message: 'gh printed something that isn’t JSON.' }; }
  // A workflow page shows its latest run: read that run like any other.
  if (msg.kind === 'workflow') {
    const id = Array.isArray(d) ? d[0]?.databaseId : null;
    if (!id) return { ok: false, code: 'gh-not-found', message: 'This workflow has no runs yet.' };
    return ghRead({ kind: 'run', repo: msg.repo, run: String(id) });
  }
  const data = trimGh(msg.kind, d);
  if (msg.kind === 'run' && /failure|timed_out/i.test(String(d.conclusion || ''))) {
    const log = await run(gh, ['run', 'view', String(msg.run), '-R', String(msg.repo), '--log-failed'], { timeout: GH_TIMEOUT_MS, cwd });
    if (log.code === 0) data.failedLog = logTail(log.out);
  }
  return { ok: true, data };
}

async function prompt(msg) {
  const model = String(msg.model || 'haiku').trim();
  if (!MODEL_RE.test(model)) return { ok: false, code: 'model', message: 'That model name isn’t valid. Try “haiku”.' };
  const system = String(msg.system || '');
  const user = String(msg.user || '');
  if (!user.trim()) return { ok: false, code: 'bad-request', message: 'Nothing to send.' };
  if (system.length + user.length > MAX_TEXT) return { ok: false, code: 'bad-request', message: 'The page text is too long.' };
  const claude = findClaude();
  if (!claude) return { ok: false, ...NO_CLI };
  const cwd = workDir();
  // The system prompt goes in a file, not on the command line: it can be long, and Windows limits command lines.
  const systemFile = join(cwd, `system-${randomUUID()}.txt`);
  writeFileSync(systemFile, system || 'Follow the instructions in the message.', 'utf8');
  try {
    const r = await run(claude, claudeArgs({ model, systemFile, effort: msg.effort }), { input: user, cwd });
    if (r.error) return { ok: false, ...NO_CLI, message: `${NO_CLI.message} (${r.error.code || r.error.message})` };
    if (r.timedOut) return { ok: false, code: 'timeout', message: `Claude Code took longer than ${Math.round(TIMEOUT_MS / 1000)} seconds.` };
    let j = null;
    try { j = JSON.parse(r.out.trim().split('\n').filter(Boolean).at(-1)); } catch {}
    if (!j) return { ok: false, ...classify(r.err || r.out) };
    if (j.is_error) return { ok: false, ...classify(j.result || r.err, j.api_error_status) };
    const text = String(j.result ?? '');
    if (!text.trim()) return { ok: false, code: 'other', message: 'Claude Code returned an empty answer.' };
    const used = Object.keys(j.modelUsage || {})[0];
    return { ok: true, text: text.slice(0, MAX_REPLY / 2), model: used || model, usage: usageOf(j) };
  } finally {
    try { rmSync(systemFile, { force: true }); } catch {}
  }
}

/**
 * Tokens, cost and time from `claude -p --output-format json`. costUsd is Claude Code's own figure: what
 * the call would cost at API prices. On a Claude plan you aren't billed per call; it counts toward limits.
 */
export function usageOf(j) {
  const u = j?.usage || {};
  const n = v => (Number.isFinite(+v) && +v > 0 ? Math.round(+v) : 0);
  return {
    input: n(u.input_tokens), output: n(u.output_tokens),
    cacheRead: n(u.cache_read_input_tokens), cacheWrite: n(u.cache_creation_input_tokens),
    costUsd: Number.isFinite(+j?.total_cost_usd) ? Math.max(0, +j.total_cost_usd) : 0,
    ms: n(j?.duration_ms),
  };
}

export async function handle(msg) {
  const id = msg && typeof msg === 'object' ? msg.id : undefined;
  let res;
  try {
    if (!msg || typeof msg !== 'object') res = { ok: false, code: 'bad-request', message: 'Bad request.' };
    else if (msg.type === 'ping') res = await ping();
    else if (msg.type === 'prompt') res = await prompt(msg);
    else if (msg.type === 'gh') res = await ghRead(msg);
    else if (msg.type === 'agent-start') res = await agentStart(msg.run);
    else if (msg.type === 'agent-status') res = agentStatus(msg.ids);
    else if (msg.type === 'agent-reply') res = await agentReply(msg.run, msg.text);
    else if (msg.type === 'agent-stop') res = agentStop(msg.run);
    else if (msg.type === 'agent-remove') res = await agentRemove(msg.run);
    else if (msg.type === 'agent-folder') res = await agentFolder(msg.folder);
    else res = { ok: false, code: 'bad-request', message: `Unknown request “${String(msg.type).slice(0, 40)}”.` };
  } catch (e) {
    res = { ok: false, code: 'other', message: `The helper failed: ${e?.message || e}` };
  }
  return id === undefined ? res : { id, ...res };
}

/* ---------- Agents ---------- */
// An agent run is one Claude Code session with tools, working on a task the person delegated from Tab
// Desk. It must outlive this helper (Chrome starts the helper per message and ends it when Tab Desk
// disconnects), so `agent-start` starts a *runner*: this same script with --agent-run <dir>, detached from
// Chrome, which runs `claude -p` with the stream-json output, turns the stream into short steps, and
// writes them to state.json. Tab Desk reads state.json with `agent-status`.
//
// A run's folder, <helper folder>/agents/<id>/ (TABDESK_AGENTS_DIR overrides it):
//   run.json     what was asked (folder, model, effort, level, limits, session id, worktree)
//   system.txt   the agent's instructions, plus where it works (appended to Claude Code's own prompt)
//   prompt.txt   the task; reply.txt the person's last reply
//   events.jsonl Claude Code's stream, as it printed it
//   state.json   what Tab Desk shows (see agentState)
//   stop         written by agent-stop, so the runner (or a later status) knows it was stopped on purpose
//   work/        the git worktree the run works in
//
// The person's own checkout is never touched: each run gets a worktree on a new branch tabdesk/<id>,
// from the pull request's branch when the task has one, else from the folder's current commit.

export const AGENT_LEVELS = ['read', 'edit', 'push'];
export const AGENT_STATUSES = ['starting', 'running', 'done', 'needs_you', 'failed', 'stopped'];
const LIVE = new Set(['starting', 'running']);
const RUN_ID_RE = /^[a-z0-9]{6,40}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_STEPS = 200;
const MAX_TASK = 40000;
const MAX_RESULT = 12000;
export const NEEDS_YOU_RE = /^\s*\**NEEDS YOU:?\**:?\s*(.+)$/im;

export const agentsDir = (env = process.env) => env.TABDESK_AGENTS_DIR || join(HERE, 'agents');
const runDir = id => join(agentsDir(), id);
const readJson = p => { try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; } };
/** Write a file whole: to a temp file, then renamed, so a reader never sees half of it. */
function writeJson(p, obj) {
  const tmp = `${p}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(obj), 'utf8');
  try { renameSync(tmp, p); } catch { writeFileSync(p, JSON.stringify(obj), 'utf8'); try { rmSync(tmp, { force: true }); } catch {} }
}

/** "~/code/x" and "~" become absolute paths; anything relative is refused (Chrome starts us in an odd folder). */
export function expandFolder(f, home = homedir()) {
  let p = String(f || '').trim();
  if (!p) return '';
  if (p === '~') p = home;
  else if (p.startsWith('~/') || p.startsWith('~\\')) p = join(home, p.slice(2));
  return isAbsolute(p) ? resolve(p) : '';
}
const isDir = p => { try { return statSync(p).isDirectory(); } catch { return false; } };

/**
 * What the agent may do without asking, as Claude Code flags. Print mode can't ask, so anything not
 * allowed is denied and shows up as a denied step. Claude Code's rules match commands as written: a
 * guard against mistakes, not a sandbox.
 */
export function permissionArgs(level) {
  const READ_CMDS = ['gh pr view *', 'gh pr diff *', 'gh pr checks *', 'gh pr list *', 'gh run view *', 'gh run list *', 'gh issue view *', 'gh issue list *',
    'git log *', 'git diff *', 'git show *', 'git status *', 'git branch *', 'git fetch *', 'git blame *', 'ls *', 'cat *', 'head *', 'tail *', 'wc *', 'find *', 'grep *', 'rg *'];
  if (level === 'read') {
    return ['--permission-mode', 'dontAsk', '--allowedTools', ['Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch', 'TodoWrite', ...READ_CMDS.map(c => `Bash(${c})`)].join(','),
      '--disallowedTools', 'Edit,Write,NotebookEdit'];
  }
  const always = ['gh pr merge *', 'gh repo delete *', 'gh release *', 'git push --force *', 'git push -f *', 'git push * --force*', 'git push * -f', 'git push * +*',
    'git push * main', 'git push * master', 'git push * HEAD:main', 'git push * HEAD:master', 'git push * *:main', 'git push * *:master', 'rm -rf /*', 'rm -rf ~*'];
  const deny = level === 'push' ? always : [...always, 'git push *', 'git push', 'gh pr close *'];
  return ['--permission-mode', 'acceptEdits', '--allowedTools', 'Read,Grep,Glob,Edit,Write,NotebookEdit,WebFetch,WebSearch,TodoWrite,Task,Bash',
    '--disallowedTools', deny.map(c => `Bash(${c})`).join(',')];
}

/** The `claude` arguments for a run (first start) or a reply (resume). */
export function agentArgs({ model, effort, sessionId, resume = false, systemFile, budget = 0, name = '', level = 'edit' }) {
  if (!EFFORTS.includes(effort)) effort = DEFAULT_EFFORT;
  const args = ['-p', '--model', model, '--effort', effort, '--output-format', 'stream-json', '--verbose',
    resume ? '--resume' : '--session-id', sessionId, '--append-system-prompt-file', systemFile, ...permissionArgs(level)];
  if (budget > 0) args.push('--max-budget-usd', String(Math.round(budget * 100) / 100));
  if (name && !resume) args.push('--name', String(name).replace(/[\r\n"]/g, ' ').slice(0, 80));
  return args;
}

const cut1 = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
/** A path as the person reads it: relative to where the agent works. */
const relPath = (p, cwd) => { const s = String(p || ''); if (!cwd || !isAbsolute(s)) return s; const r = relative(cwd, s); return r && !r.startsWith('..') ? r : s; };

/** One tool call as a step: { kind, text }. */
export function stepOfTool(name, input = {}, cwd = '') {
  const i = input || {};
  switch (name) {
    case 'Read': return { kind: 'read', text: `Read ${relPath(i.file_path, cwd)}` };
    case 'Edit': case 'MultiEdit': return { kind: 'edit', text: `Edited ${relPath(i.file_path, cwd)}`, file: relPath(i.file_path, cwd) };
    case 'Write': return { kind: 'edit', text: `Wrote ${relPath(i.file_path, cwd)}`, file: relPath(i.file_path, cwd) };
    case 'NotebookEdit': return { kind: 'edit', text: `Edited ${relPath(i.notebook_path, cwd)}`, file: relPath(i.notebook_path, cwd) };
    case 'Bash': return { kind: 'run', text: `Ran ${cut1(i.command, 160)}`, cmd: cut1(i.command, 160) };
    case 'Grep': return { kind: 'search', text: `Searched for “${cut1(i.pattern, 60)}”${i.path ? ` in ${relPath(i.path, cwd)}` : ''}` };
    case 'Glob': return { kind: 'search', text: `Looked for files ${cut1(i.pattern, 60)}` };
    case 'WebFetch': return { kind: 'web', text: `Opened ${cut1(i.url, 120)}` };
    case 'WebSearch': return { kind: 'web', text: `Searched the web for “${cut1(i.query, 80)}”` };
    case 'TodoWrite': {
      const todos = Array.isArray(i.todos) ? i.todos : [];
      const now = todos.find(t => t.status === 'in_progress');
      return { kind: 'plan', text: now ? `Working on: ${cut1(now.content || now.activeForm, 120)}` : `Planned ${todos.length} ${todos.length === 1 ? 'step' : 'steps'}` };
    }
    case 'Task': case 'Agent': return { kind: 'other', text: `Asked a helper agent: ${cut1(i.description || i.prompt, 100)}` };
    default: return { kind: 'other', text: `Used ${cut1(name, 40)}` };
  }
}

/** The question in an agent's last message ("NEEDS YOU: …"), or ''. */
export function needsYouOf(text) { return (NEEDS_YOU_RE.exec(String(text || ''))?.[1] || '').trim().slice(0, 1000); }

/** A fresh state for a run. */
export function agentState(run, patch = {}) {
  return { id: run.id, status: 'starting', sessionId: run.sessionId, cwd: run.cwd, folder: run.folder, worktree: run.worktree || '', branch: run.branch || '',
    steps: [], now: '', files: [], result: '', question: '', error: '', costUsd: 0, turns: 0, denied: 0, startedAt: Date.now(), endedAt: 0, updatedAt: Date.now(), ...patch };
}

/**
 * Fold one stream-json event into the run's state (returns a new state). Tool calls become steps; a tool
 * result marks its step failed when it errored; the final `result` gives the summary, cost and turns.
 */
export function foldEvent(st, ev, now = Date.now()) {
  if (!ev || typeof ev !== 'object') return st;
  const s = { ...st, updatedAt: now };
  const push = step => {
    s.steps = [...s.steps, { at: now, ...step }].slice(-MAX_STEPS);
  };
  if (ev.type === 'system' && ev.subtype === 'init') {
    if (ev.session_id) s.sessionId = ev.session_id;
    if (ev.model) s.model = ev.model;
    s.status = 'running';
    return s;
  }
  if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
    s.status = 'running';
    for (const c of ev.message.content) {
      if (c?.type === 'tool_use') {
        const step = stepOfTool(c.name, c.input, s.cwd);
        if (step.file && !s.files.includes(step.file)) s.files = [...s.files, step.file].slice(-100);
        push({ kind: step.kind, text: cut1(step.text, 200), tool: c.id || '' });
        s.now = cut1(step.kind === 'run' ? `Running ${step.cmd}` : step.text, 200);
      } else if (c?.type === 'text' && String(c.text || '').trim()) {
        s.lastText = String(c.text).slice(0, MAX_RESULT);
        push({ kind: 'say', text: cut1(c.text, 200) });
        s.now = 'Thinking…';
      }
    }
    return s;
  }
  if (ev.type === 'user' && ev.message && Array.isArray(ev.message.content)) {
    for (const c of ev.message.content) {
      if (c?.type !== 'tool_result' || !c.tool_use_id) continue;
      const denied = /permission|denied|not allowed|requires approval/i.test(typeof c.content === 'string' ? c.content : JSON.stringify(c.content || ''));
      if (!c.is_error) continue;
      s.steps = s.steps.map(x => (x.tool === c.tool_use_id ? { ...x, failed: true, denied: denied || undefined } : x));
      if (denied) s.denied = (s.denied || 0) + 1;
    }
    s.now = 'Thinking…';
    return s;
  }
  if (ev.type === 'result' || ('result' in ev && 'num_turns' in ev && 'session_id' in ev)) {
    s.costUsd = Math.max(0, +ev.total_cost_usd || 0) + (st.costBefore || 0);
    s.turns = (+ev.num_turns || 0) + (st.turnsBefore || 0);
    const text = String(ev.result ?? s.lastText ?? '').slice(0, MAX_RESULT);
    s.result = text;
    s.final = { isError: !!ev.is_error, subtype: String(ev.subtype || ''), status: ev.api_error_status ?? null };
    return s;
  }
  return s;
}

/** How a finished run ended, from its final state: { status, error, question }. */
export function settle(st, { stopped = '', code = 0, stderr = '' } = {}) {
  if (stopped) return { status: 'stopped', error: stopped, question: '' };
  const f = st.final;
  if (!f) {
    const why = classify(stderr || st.result).message;
    return { status: 'failed', error: code ? why : `Claude Code ended without a result. ${why}`.trim(), question: '' };
  }
  if (/max_budget|budget/i.test(f.subtype)) return { status: 'failed', error: 'It hit its usage limit and stopped.', question: '' };
  if (/max_turns/i.test(f.subtype)) return { status: 'failed', error: 'It hit its turn limit and stopped.', question: '' };
  if (f.isError) return { status: 'failed', error: classify(st.result, f.status).message, question: '' };
  const q = needsYouOf(st.result);
  return q ? { status: 'needs_you', error: '', question: q } : { status: 'done', error: '', question: '' };
}

const alive = pid => { if (!pid) return false; try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** A run's state for Tab Desk. A run whose runner died without saying so (a crash, a restart) is settled here. */
function readState(id) {
  if (!RUN_ID_RE.test(String(id || ''))) return null;
  const dir = runDir(id);
  const st = readJson(join(dir, 'state.json'));
  if (!st) return null;
  if (LIVE.has(st.status) && !alive(st.pid) && Date.now() - (st.updatedAt || 0) > 5000) {
    const stopped = existsSync(join(dir, 'stop'));
    const out = { ...st, status: stopped ? 'stopped' : 'failed', error: stopped ? 'Stopped by you.' : 'The agent’s process ended unexpectedly (was the computer restarted?). Reply to continue it.', now: '', endedAt: Date.now(), pid: 0 };
    writeJson(join(dir, 'state.json'), out);
    return out;
  }
  return st;
}

export function agentStatus(ids) {
  const runs = {};
  for (const id of (Array.isArray(ids) ? ids : []).slice(0, 50)) runs[String(id)] = readState(id);
  return { ok: true, runs };
}

async function git(args, cwd, timeout = 60000) {
  const g = findCommand('git', [process.env.TABDESK_GIT], process.env);
  if (!g) return { code: -1, out: '', err: 'git not found' };
  const r = await run(g, args, { cwd, timeout });
  return r.error ? { code: -1, out: '', err: String(r.error.message || r.error) } : r;
}

/** owner/name from a GitHub remote address, or ''. */
export function repoOfRemote(url) {
  const m = /github\.com[:/]([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100}?)(?:\.git)?\/?$/.exec(String(url || '').trim());
  return m ? `${m[1]}/${m[2]}` : '';
}

/** Is `folder` there, a git repo, and which GitHub repo is it? */
export async function agentFolder(folder) {
  const p = expandFolder(folder);
  if (!p) return { ok: true, exists: false, path: '', message: 'Use a full path, like ~/code/app or /Users/you/code/app.' };
  if (!isDir(p)) return { ok: true, exists: false, path: p, message: 'That folder doesn’t exist on this computer.' };
  const top = await git(['rev-parse', '--show-toplevel'], p, 20000);
  if (top.code !== 0) return { ok: true, exists: true, path: p, git: false, repo: '' };
  const remote = await git(['remote', 'get-url', 'origin'], p, 20000);
  const branch = await git(['rev-parse', '--abbrev-ref', 'HEAD'], p, 20000);
  return { ok: true, exists: true, path: p, git: true, top: top.out.trim(), repo: remote.code === 0 ? repoOfRemote(remote.out) : '', branch: branch.code === 0 ? branch.out.trim() : '' };
}

/** Where the agent works, for its instructions. */
export function whereText({ cwd, worktree, branch, base, top, level }) {
  const lines = ['', '# Where you work'];
  if (worktree) {
    lines.push(`You work in a separate git worktree at ${cwd}, on a new branch ${branch}, made from ${base}. The person's own checkout is at ${top}: don't change anything there.`);
    if (/^origin\//.test(base)) {
      const pr = base.slice(7);
      lines.push(level === 'push' ? `This is the pull request's branch. To update the pull request, commit and push with: git push origin HEAD:${pr}` : `This is the pull request's branch. Commit your changes here; you can't push.`);
    } else if (level === 'push') lines.push(`To share your work, push this branch (git push -u origin ${branch}) and say so in your summary. Don't push to main or master.`);
    lines.push('Dependencies (like node_modules or a virtualenv) aren’t installed in a new worktree. Install them first if you need to build or test.');
  } else lines.push(`You work in ${cwd}.`);
  return lines.join('\n');
}

const BRANCH_OK = b => typeof b === 'string' && /^[A-Za-z0-9_./-]{1,200}$/.test(b) && !b.includes('..') && !b.startsWith('-') && !b.endsWith('.lock');

/** Spawn the runner for run `dir`, detached from Chrome and from this helper. Returns its pid. */
function spawnRunner(dir, { reply = false } = {}) {
  const out = openSync(join(dir, 'runner.log'), 'a');
  try {
    const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--agent-run', dir, ...(reply ? ['--reply'] : [])],
      { cwd: dir, env: childEnv(), detached: true, stdio: ['ignore', out, out], windowsHide: true });
    child.unref();
    return child.pid || 0;
  } finally { closeSync(out); }
}

/**
 * Start a run. run: { id, folder, model, effort, level, worktree, branch, system, task, minutes, usd, name }.
 * Makes the worktree, writes the run's files and starts the runner. Replies { ok, run: state }.
 */
export async function agentStart(r) {
  if (!r || typeof r !== 'object' || !RUN_ID_RE.test(String(r.id || ''))) return { ok: false, code: 'bad-request', message: 'Bad agent run.' };
  const model = String(r.model || 'sonnet').trim();
  if (!MODEL_RE.test(model)) return { ok: false, code: 'model', message: 'That model name isn’t valid. Try “sonnet”.' };
  const level = AGENT_LEVELS.includes(r.level) ? r.level : 'edit';
  const task = String(r.task || '').trim();
  if (!task) return { ok: false, code: 'bad-request', message: 'Write a task for the agent.' };
  if (task.length + String(r.system || '').length > MAX_TASK) return { ok: false, code: 'bad-request', message: 'The task and instructions are too long.' };
  const folder = expandFolder(r.folder);
  if (!folder || !isDir(folder)) return { ok: false, code: 'folder', message: folder ? `The folder ${folder} doesn’t exist on this computer.` : 'Pick a folder for the agent to work in (a full path, like ~/code/app).' };
  if (!findClaude()) return { ok: false, ...NO_CLI };
  const dir = runDir(r.id);
  if (existsSync(dir)) return { ok: false, code: 'bad-request', message: 'That run already exists.' };
  mkdirSync(dir, { recursive: true });

  let cwd = folder, worktree = '', branch = '', base = '', top = '', note = '';
  if (r.worktree !== false) {
    const t = await git(['rev-parse', '--show-toplevel'], folder, 20000);
    if (t.code === 0) {
      top = t.out.trim();
      base = 'HEAD';
      if (BRANCH_OK(r.branch)) {
        const f = await git(['fetch', 'origin', r.branch], top, 90000);
        if (f.code === 0) base = `origin/${r.branch}`;
        else note = `Couldn’t fetch the branch ${r.branch} (${cut1(f.err || f.out, 160)}), so the worktree starts from your current commit.`;
      }
      branch = `tabdesk/${r.id}`;
      worktree = join(dir, 'work');
      const w = await git(['worktree', 'add', '-b', branch, worktree, base], top, 120000);
      if (w.code !== 0) {
        try { rmSync(dir, { recursive: true, force: true }); } catch {}
        return { ok: false, code: 'git', message: `Couldn’t make a worktree for the agent: ${cut1(w.err || w.out, 300)}` };
      }
      // Work in the same subfolder of the worktree as the folder you picked.
      const sub = relative(top, folder);
      cwd = sub && !sub.startsWith('..') ? join(worktree, sub) : worktree;
    }
  }
  const sessionId = randomUUID();
  const minutes = Math.min(24 * 60, Math.max(1, Math.round(+r.minutes || 60)));
  const usd = Math.min(1000, Math.max(0, +r.usd || 0));
  const effort = EFFORTS.includes(r.effort) ? r.effort : DEFAULT_EFFORT;
  const rec = { id: r.id, folder, top, cwd, worktree, branch, base, model, effort, level, minutes, usd, name: String(r.name || 'Agent').slice(0, 60), sessionId, createdAt: Date.now() };
  writeJson(join(dir, 'run.json'), rec);
  writeFileSync(join(dir, 'system.txt'), `${String(r.system || '')}\n${whereText(rec)}\n`, 'utf8');
  writeFileSync(join(dir, 'prompt.txt'), task, 'utf8');
  const st = agentState(rec, { model, note });
  writeJson(join(dir, 'state.json'), st);
  const pid = spawnRunner(dir);
  const out = { ...st, pid };
  writeJson(join(dir, 'state.json'), out);
  return { ok: true, run: out };
}

/** Continue a run that isn't running, with the person's reply (claude --resume). */
export async function agentReply(id, text) {
  const t = String(text || '').trim();
  if (!t) return { ok: false, code: 'bad-request', message: 'Write a reply first.' };
  if (t.length > MAX_TASK) return { ok: false, code: 'bad-request', message: 'That reply is too long.' };
  const st = readState(id);
  if (!st) return { ok: false, code: 'gone', message: 'The helper no longer has this run.' };
  if (LIVE.has(st.status)) return { ok: false, code: 'busy', message: 'The agent is still working. Stop it first, or wait for it.' };
  const dir = runDir(id);
  const rec = readJson(join(dir, 'run.json'));
  if (!rec || !UUID_RE.test(String(st.sessionId || rec.sessionId))) return { ok: false, code: 'gone', message: 'This run can’t be continued.' };
  if (!isDir(rec.cwd)) return { ok: false, code: 'folder', message: `Its folder ${rec.cwd} is gone, so it can’t continue.` };
  writeFileSync(join(dir, 'reply.txt'), t, 'utf8');
  try { rmSync(join(dir, 'stop'), { force: true }); } catch {}
  const next = { ...st, status: 'starting', now: '', error: '', question: '', final: undefined, endedAt: 0, updatedAt: Date.now(), costBefore: st.costUsd || 0, turnsBefore: st.turns || 0,
    steps: [...(st.steps || []), { at: Date.now(), kind: 'you', text: cut1(t, 200) }].slice(-MAX_STEPS) };
  writeJson(join(dir, 'state.json'), next);
  const pid = spawnRunner(dir, { reply: true });
  const out = { ...next, pid };
  writeJson(join(dir, 'state.json'), out);
  return { ok: true, run: out };
}

/** Stop a run: mark it stopped on purpose, then signal its runner (which stops claude). */
export function agentStop(id) {
  if (!RUN_ID_RE.test(String(id || ''))) return { ok: false, code: 'bad-request', message: 'Bad agent run.' };
  const dir = runDir(id);
  const st = readJson(join(dir, 'state.json'));
  if (!st) return { ok: false, code: 'gone', message: 'The helper no longer has this run.' };
  writeFileSync(join(dir, 'stop'), String(Date.now()), 'utf8');
  if (LIVE.has(st.status) && st.pid) {
    // Windows has no signals a process can catch: end the runner and everything it started.
    if (WIN) { try { spawn('taskkill', ['/pid', String(st.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {}); } catch {} }
    else { try { process.kill(st.pid, 'SIGTERM'); } catch {} }
  }
  return { ok: true, run: readState(id) || st };
}

/**
 * Forget a run: remove its worktree (never forced, so uncommitted work stays and the reply says where)
 * and its files. The branch tabdesk/<id> stays, with any commits on it.
 */
export async function agentRemove(id) {
  if (!RUN_ID_RE.test(String(id || ''))) return { ok: false, code: 'bad-request', message: 'Bad agent run.' };
  const dir = runDir(id);
  const st = readState(id);
  if (st && LIVE.has(st.status)) return { ok: false, code: 'busy', message: 'Stop the agent before removing it.' };
  const rec = readJson(join(dir, 'run.json'));
  let kept = '';
  if (rec?.worktree && isDir(rec.worktree)) {
    const w = await git(['worktree', 'remove', rec.worktree], rec.top || rec.folder, 60000);
    if (w.code !== 0) kept = rec.worktree;
  }
  try {
    if (kept) { for (const f of ['run.json', 'system.txt', 'prompt.txt', 'reply.txt', 'events.jsonl', 'state.json', 'stop', 'runner.log']) rmSync(join(dir, f), { force: true }); }
    else rmSync(dir, { recursive: true, force: true });
  } catch {}
  return { ok: true, kept, branch: rec?.branch || '' };
}

/** Start claude for the runner, streaming. Same Windows shim handling as run(). */
function spawnStreaming(cmd, args, { cwd, input }) {
  const shell = WIN && /\.(cmd|bat)$/i.test(cmd);
  const child = shell
    ? spawn(winQuote(cmd), args.map(winQuote), { cwd, env: childEnv(), shell: true, windowsHide: true })
    : spawn(cmd, args, { cwd, env: childEnv(), windowsHide: true, detached: !WIN });
  child.stdin.on('error', () => {});
  child.stdin.end(input);
  return child;
}
function killTree(child, sig = 'SIGTERM') {
  if (!child?.pid) return;
  try { if (!WIN) process.kill(-child.pid, sig); else child.kill(sig); } catch { try { child.kill(sig); } catch {} }
}

/** The runner: run claude for one run (or one reply) to the end, keeping state.json up to date. */
export async function runAgent(dir, { reply = false } = {}) {
  const rec = readJson(join(dir, 'run.json'));
  if (!rec) { process.exitCode = 1; return; }
  const statePath = join(dir, 'state.json');
  let st = readJson(statePath) || agentState(rec);
  st = { ...st, pid: process.pid, status: 'starting', updatedAt: Date.now() };
  let lastWrite = 0, pendingWrite = null;
  const save = (force = false) => {
    const now = Date.now();
    if (!force && now - lastWrite < 1000) { if (!pendingWrite) pendingWrite = setTimeout(() => { pendingWrite = null; save(true); }, 1000); return; }
    lastWrite = now;
    writeJson(statePath, st);
  };
  save(true);
  const claude = findClaude();
  if (!claude) { st = { ...st, status: 'failed', error: NO_CLI.message, endedAt: Date.now(), pid: 0 }; save(true); return; }
  const input = readFileSync(join(dir, reply ? 'reply.txt' : 'prompt.txt'), 'utf8');
  const args = agentArgs({ model: rec.model, effort: rec.effort, sessionId: st.sessionId || rec.sessionId, resume: reply, systemFile: join(dir, 'system.txt'), budget: rec.usd, name: `Tab Desk · ${rec.name}`, level: rec.level });
  let child;
  try { child = spawnStreaming(claude, args, { cwd: rec.cwd, input }); } catch (e) {
    st = { ...st, status: 'failed', error: `${NO_CLI.message} (${e.code || e.message})`, endedAt: Date.now(), pid: 0 }; save(true); return;
  }
  st = { ...st, claudePid: child.pid || 0 };
  let stopped = '';
  const stop = why => {
    if (stopped) return;
    stopped = why;
    st = { ...st, now: 'Stopping…' }; save(true);
    killTree(child, 'SIGTERM');
    setTimeout(() => killTree(child, 'SIGKILL'), 5000).unref();
  };
  process.on('SIGTERM', () => stop('Stopped by you.'));
  process.on('SIGINT', () => stop('Stopped by you.'));
  const limit = setTimeout(() => stop(`It reached its ${rec.minutes} min limit and was stopped.`), rec.minutes * 60000);
  limit.unref();
  // A stop request written while we were starting.
  const poll = setInterval(() => { if (existsSync(join(dir, 'stop'))) stop('Stopped by you.'); }, 2000);
  poll.unref();
  let buf = '', err = '';
  const events = join(dir, 'events.jsonl');
  child.stdout.on('data', d => {
    const text = String(d);
    try { appendFileSync(events, text); } catch {}
    buf += text;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let ev = null;
      try { ev = JSON.parse(line); } catch { continue; }
      st = foldEvent(st, ev);
      save();
    }
  });
  child.stderr.on('data', d => { if (err.length < 64 * 1024) err += d; });
  const code = await new Promise(res => { child.on('close', c => res(c)); child.on('error', e => { err += String(e.message || e); res(-1); }); });
  if (buf.trim()) { try { st = foldEvent(st, JSON.parse(buf.trim())); } catch {} }
  clearTimeout(limit); clearInterval(poll); clearTimeout(pendingWrite);
  if (!stopped && existsSync(join(dir, 'stop'))) stopped = 'Stopped by you.';
  const end = settle(st, { stopped, code, stderr: err });
  st = { ...st, ...end, now: '', endedAt: Date.now(), updatedAt: Date.now(), pid: 0, claudePid: 0 };
  delete st.lastText;
  save(true);
}

/* ---------- native messaging framing ---------- */

export function encode(obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
}

/** Split stdin bytes into messages. Returns { messages, rest }. */
export function decode(buf) {
  const messages = [];
  let off = 0;
  while (buf.length - off >= 4) {
    const len = buf.readUInt32LE(off);
    if (buf.length - off - 4 < len) break;
    const raw = buf.subarray(off + 4, off + 4 + len).toString('utf8');
    off += 4 + len;
    try { messages.push(JSON.parse(raw)); } catch { messages.push(null); }
  }
  return { messages, rest: buf.subarray(off) };
}

function main() {
  process.stdout.on('error', () => process.exit(0)); // Chrome went away
  let buf = Buffer.alloc(0);
  let pending = 0, ended = false;
  const done = () => { if (ended && pending === 0) process.exit(0); };
  process.stdin.on('data', chunk => {
    const r = decode(Buffer.concat([buf, chunk]));
    buf = r.rest;
    for (const m of r.messages) {
      pending++;
      handle(m).then(res => process.stdout.write(encode(res))).finally(() => { pending--; done(); });
    }
  });
  // Chrome closes stdin when Tab Desk disconnects (the summary was stopped, or the page closed): stop claude too.
  process.stdin.on('end', () => {
    ended = true;
    for (const c of children) { try { c.kill(); } catch {} }
    done();
  });
}

const isMain = (() => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) {
  const at = process.argv.indexOf('--agent-run');
  if (at > 0) runAgent(process.argv[at + 1], { reply: process.argv.includes('--reply') });
  else main();
}
