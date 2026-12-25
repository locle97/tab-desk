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
//            { id, type: 'agent-say', run, msg: { id, text, level, model, files, asks, allow } }  (a chat message: given to the agent while it works, or continues it)
//            { id, type: 'agent-answer', run, answer: { ask, say: 'once' | 'always' | 'no', wide } }  (the person's answer to a permission question)
//            { id, type: 'cloud-start', run: { id, folder, branch, push, pr, … } }  { id, type: 'cloud-branches', folder }  { id, type: 'cloud-push', folder, branch }   (see "Cloud agents")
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
import { mkdirSync, readFileSync, writeFileSync, rmSync, statSync, realpathSync, openSync, closeSync, appendFileSync, existsSync, renameSync, readdirSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, dirname, delimiter, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

export const VERSION = '1.17.0';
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
    else if (msg.type === 'agent-say') res = await agentSay(msg.run, msg.msg);
    else if (msg.type === 'agent-answer') res = agentAnswer(msg.run, msg.answer);
    else if (msg.type === 'agent-stop') res = agentStop(msg.run);
    else if (msg.type === 'agent-remove') res = await agentRemove(msg.run);
    else if (msg.type === 'agent-folder') res = await agentFolder(msg.folder);
    else if (msg.type === 'cloud-start') res = await cloudStart(msg.run);
    else if (msg.type === 'cloud-branches') res = await cloudBranches(msg.folder);
    else if (msg.type === 'cloud-push') res = await cloudPush(msg.folder, msg.branch);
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
//   run.json     what was asked (folder, model, effort, level, limits, session id)
//   system.txt   the agent's instructions, plus where it works (appended to Claude Code's own prompt)
//   prompt.txt   the task
//   files/       what came with the messages: pasted images, and a long chat as chat.md (see saveFiles)
//   inbox/       messages the person sent since, one file each. The runner gives them to the working session
//                (Claude Code reads one after its current step), or continues the session with them once it ended
//   answers/     the person's answers to its permission questions, one file each (see "Permission questions")
//   settings.json what the person always allows, as Claude Code settings
//   events.jsonl Claude Code's stream, as it printed it
//   state.json   what Tab Desk shows (see agentState)
//   stop         written by agent-stop, so the runner (or a later status) knows it was stopped on purpose
//
// A run works right in the folder you pick (no worktree or copy). Its instructions say which pull
// request branch the task is about, and which other agents work in the same folder right now, so it
// switches branches only on a clean checkout and leaves the others' changes alone. (Runs from before
// may have a work/ worktree; agent-remove still removes it.)

export const AGENT_LEVELS = ['read', 'edit', 'push'];
export const AGENT_STATUSES = ['starting', 'running', 'done', 'needs_you', 'failed', 'stopped'];
const LIVE = new Set(['starting', 'running']);
const RUN_ID_RE = /^[a-z0-9]{6,40}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_STEPS = 200;
const MAX_TASK = 40000;
const MAX_RESULT = 20000;
const MAX_ANSWERS = 3; // finished answers kept with their whole text; Tab Desk copies them into the card's chat
const ANSWER_STEPS = 40;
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
 * What the agent may do without asking, as Claude Code flags. asks: Tab Desk can show its questions, so
 * Claude Code asks us about anything else (see "Permission questions"); without it that is denied. What's
 * on --disallowedTools is refused either way, never asked, whatever the person always allows. Claude Code's
 * rules match commands as written: a guard against mistakes, not a sandbox.
 */
export function permissionArgs(level, asks = false) {
  const READ_CMDS = ['gh pr view *', 'gh pr diff *', 'gh pr checks *', 'gh pr list *', 'gh run view *', 'gh run list *', 'gh issue view *', 'gh issue list *',
    'git log *', 'git diff *', 'git show *', 'git status *', 'git branch *', 'git fetch *', 'git blame *', 'ls *', 'cat *', 'head *', 'tail *', 'wc *', 'find *', 'grep *', 'rg *'];
  const always = ['gh pr merge *', 'gh api */merge*', 'gh api *mergePullRequest*', 'gh repo delete *', 'gh release *', 'git push --force *', 'git push -f *', 'git push * --force*', 'git push * -f', 'git push * +*',
    'git push * main', 'git push * master', 'git push * HEAD:main', 'git push * HEAD:master', 'git push * *:main', 'git push * *:master', 'rm -rf /*', 'rm -rf ~*'];
  // Its own question tool has nobody behind it here: agents ask in their answer (NEEDS YOU).
  const ask = asks ? ['--permission-prompt-tool', 'stdio'] : [], no = asks ? ['AskUserQuestion'] : [];
  if (level === 'read') {
    const never = asks ? [...always, 'git push *', 'git push', 'git commit *', 'gh pr close *'].map(c => `Bash(${c})`) : [];
    return ['--permission-mode', asks ? 'default' : 'dontAsk', ...ask, '--allowedTools', ['Read', 'Grep', 'Glob', 'WebFetch', 'WebSearch', 'TodoWrite', ...READ_CMDS.map(c => `Bash(${c})`)].join(','),
      '--disallowedTools', ['Edit', 'Write', 'NotebookEdit', ...no, ...never].join(',')];
  }
  const deny = level === 'push' ? always : [...always, 'git push *', 'git push', 'gh pr close *'];
  return ['--permission-mode', 'acceptEdits', ...ask, '--allowedTools', 'Read,Grep,Glob,Edit,Write,NotebookEdit,WebFetch,WebSearch,TodoWrite,Task,Bash',
    '--disallowedTools', [...no, ...deny.map(c => `Bash(${c})`)].join(',')];
}

/* ---------- Permission questions ---------- */
// With --permission-prompt-tool stdio, Claude Code sends a "control_request" (can_use_tool) for a tool that isn't
// allowed yet, and waits. The runner puts it in state.json as an ask, Tab Desk shows it, and `agent-answer` leaves
// the person's answer in answers/. "Always" also counts for the rest of this session; Tab Desk keeps the list and
// sends it with every message (allow), and it goes to Claude Code as settings.json.

const EDIT_TOOLS = /^(?:Edit|MultiEdit|Write|NotebookEdit)$/;
/** A rule as Claude Code writes it: "Bash(npm test *)", "mcp__jira__search". '' when we don't let one be kept: every command, or every edit. */
export function ruleText({ toolName, ruleContent } = {}) {
  const t = String(toolName || '');
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(t) || EDIT_TOOLS.test(t)) return '';
  const c = ruleContent === undefined ? '' : String(ruleContent).trim();
  if (t === 'Bash' && /^[*:\s]*$/.test(c)) return '';
  if (c.length > 400 || /[\r\n\0]/.test(c)) return '';
  return c ? `${t}(${c.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)')})` : t;
}
const RULE_RE = /^([A-Za-z0-9_-]{1,200})(?:\(([^\r\n\0]{1,900})\))?$/;
/** The rules Tab Desk sent, without anything that isn't one we would have offered. */
export const cleanRules = list => [...new Set((Array.isArray(list) ? list : []).map(String))].filter(r => { const m = RULE_RE.exec(r); return m && !EDIT_TOOLS.test(m[1]) && !(m[1] === 'Bash' && /^[*:\s]*$/.test(m[2] || '')); }).slice(0, 500);

/**
 * A can_use_tool request as Tab Desk shows it: { id, tool, name, server, cmd | args: [[name, value]], rules (what "always" would allow;
 * none when Claude Code suggests nothing safe), serverRule (all of an MCP server), at }.
 */
export function askOf(id, q, now = Date.now()) {
  const input = q.input && typeof q.input === 'object' ? q.input : {}, tool = String(q.tool_name || '');
  const say = v => { const s = typeof v === 'string' ? v : JSON.stringify(v) ?? ''; return s.length > 600 ? `${s.slice(0, 600)}… (cut)` : s; };
  const all = (q.permission_suggestions || []).filter(s => s?.type === 'addRules' && s.behavior === 'allow').flatMap(s => s.rules || []);
  const rules = all.map(ruleText);
  const server = tool.startsWith('mcp__') ? String(q.mcp_server?.name || tool.split('__')[1] || '') : '';
  const own = `mcp__${server.replace(/[^A-Za-z0-9_-]/g, '_')}`, cmd = tool === 'Bash' ? String(input.command || '') : '';
  return { id: String(id), tool, name: String(q.display_name || tool).slice(0, 80), server: server.slice(0, 80), at: now,
    ...(tool === 'Bash' ? { cmd: cmd.length > 4000 ? `${cmd.slice(0, 4000)}… (cut, ${cmd.length} characters in all)` : cmd } : { args: Object.entries(input).slice(0, 12).map(([k, v]) => [k.slice(0, 60), say(v)]) }),
    // Part of it can't be kept: then "always" would still ask, so it isn't offered.
    rules: rules.every(Boolean) ? [...new Set(rules)].slice(0, 10) : [],
    serverRule: server && tool.startsWith(`${own}__`) ? own : '' };
}
/** What an answered question was about, for the steps. */
const askedFor = a => cut1(a.tool === 'Bash' ? a.cmd : a.server ? `${a.server}, ${a.name}` : a.name, 140);
const NOT_ALLOWED = 'Not allowed: the person said no to this. Go on without it, don’t look for a way around it, and say in your answer what you couldn’t do because of it.';
const WROTE_INSTEAD = 'Not allowed: instead of saying yes, the person wrote you a message. You get it next. Do what it says.';

/** The person's answer to a question of a working run. answer: { ask, say: 'once' | 'always' | 'no', wide (everything of its MCP server) }. */
export function agentAnswer(id, answer) {
  const st = readState(id);
  if (!st) return { ok: false, code: 'gone', message: 'The helper no longer has this run.' };
  const ask = String(answer?.ask || ''), say = answer?.say;
  if (!['once', 'always', 'no'].includes(say)) return { ok: false, code: 'bad-request', message: 'Bad answer.' };
  if (!LIVE.has(st.status) || !(st.asks || []).some(a => a.id === ask)) return { ok: false, code: 'answered', message: 'It isn’t waiting for this answer any more.' };
  const box = join(runDir(id), 'answers');
  mkdirSync(box, { recursive: true });
  writeJson(join(box, `${Date.now()}-${process.pid}-${said++}.json`), { ask, say, wide: !!answer.wide });
  return { ok: true, run: { ...st, asks: st.asks.filter(a => a.id !== ask) } };
}

/** The `claude` arguments for a run (first start) or a reply (resume). */
export function agentArgs({ model, effort, sessionId, resume = false, systemFile, budget = 0, name = '', level = 'edit', asks = false, settingsFile = '' }) {
  if (!EFFORTS.includes(effort)) effort = DEFAULT_EFFORT;
  const args = ['-p', '--model', model, '--effort', effort, '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--replay-user-messages',
    resume ? '--resume' : '--session-id', sessionId, '--append-system-prompt-file', systemFile, ...permissionArgs(level, asks)];
  if (settingsFile) args.push('--settings', settingsFile);
  if (budget > 0) args.push('--max-budget-usd', String(Math.round(budget * 100) / 100));
  if (name && !resume) args.push('--name', String(name).replace(/[\r\n"]/g, ' ').slice(0, 80));
  return args;
}

const cut1 = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
/** A path as the person reads it: relative to where the agent works. */
const relPath = (p, cwd) => { const s = String(p || ''); if (!cwd || !isAbsolute(s)) return s; const r = relative(cwd, s); return r && !r.startsWith('..') ? r.replace(/\\/g, '/') : s; };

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
    steps: [], now: '', files: [], result: '', question: '', error: '', costUsd: 0, turns: 0, denied: 0, level: run.level || '', answers: [], answered: 0, taken: [], turnAt: Date.now(), startedAt: Date.now(), endedAt: 0, updatedAt: Date.now(), ...patch };
}

const sumOf = (u, keys) => keys.reduce((n, k) => n + Math.max(0, +u?.[k] || 0), 0);
const inputOf = u => sumOf(u, ['input_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']);
const contextOf = u => inputOf(u) + sumOf(u, ['output_tokens']);
/** The size of the model's context, from a result's modelUsage (which also lists the small models Claude Code uses on the side). */
const windowOf = (models, model) => +(models?.[model] || Object.values(models || {}).sort((a, b) => (+b?.costUSD || 0) - (+a?.costUSD || 0))[0])?.contextWindow || 0;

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
    // A message that came in late starts another turn in the same process.
    if (s.final) { s.final = undefined; s.lastText = ''; s.turnAt = now; }
    return s;
  }
  if (ev.type === 'assistant' && ev.message && Array.isArray(ev.message.content)) {
    s.status = 'running';
    // What the model read for this message, and wrote: how much of the session's context is in use. (A helper agent has its own.)
    const read = ev.parent_tool_use_id ? 0 : contextOf(ev.message.usage);
    // The session's first input: all it started with. (One an older helper started is past that already.)
    if (read && !st.context) s.firstInput = inputOf(ev.message.usage);
    if (read) s.context = read;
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
    // Claude Code's total for a resumed session includes what came before (2.1.277 on); older versions count the reply alone.
    const cost = Math.max(0, +ev.total_cost_usd || 0), before = st.costBefore || 0;
    s.costUsd = cost >= before ? cost : cost + before;
    s.window = windowOf(ev.modelUsage, s.model) || st.window || 0;
    s.turns = s.turnsBefore = (+ev.num_turns || 0) + (st.turnsBefore || 0);
    const text = String(ev.result ?? s.lastText ?? '').slice(0, MAX_RESULT);
    s.result = text;
    addAnswer(s, text, now, '', Math.max(0, s.costUsd - before));
    s.final = { isError: !!ev.is_error, subtype: String(ev.subtype || ''), status: ev.api_error_status ?? null };
    return s;
  }
  return s;
}

/** Keep what the agent said at the end of a turn, whole, with the steps it took for it. */
function addAnswer(s, text, now, error = '', cost = 0) {
  const steps = (s.steps || []).filter(x => x.at >= (s.turnAt || 0) && x.kind !== 'you');
  // The last thing it said is the answer itself.
  if (steps.at(-1)?.kind === 'say' && cut1(text, 200) === steps.at(-1).text) steps.pop();
  s.answered = (s.answered || 0) + 1;
  s.answers = [...(s.answers || []), { n: s.answered, startedAt: s.turnAt || 0, at: now, text, error, cost, count: steps.length, level: s.level || '',
    steps: steps.slice(-ANSWER_STEPS).map(({ kind, text: t, failed, denied }) => ({ kind, text: t, ...(failed ? { failed } : {}), ...(denied ? { denied } : {}) })) }].slice(-MAX_ANSWERS);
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
    // The cloud agent goes on by itself: only its runner here is gone. Follow it again.
    if (st.cloud && !stopped && (st.revived || 0) < 5) {
      const next = { ...st, revived: (st.revived || 0) + 1, updatedAt: Date.now() };
      writeJson(join(dir, 'state.json'), next);
      next.pid = spawnRunner(dir);
      return next;
    }
    const out = { ...st, status: stopped ? 'stopped' : 'failed', error: stopped ? 'Stopped by you.' : 'The agent’s process ended unexpectedly (was the computer restarted?). Reply to continue it.', now: '', endedAt: Date.now(), pid: 0, asks: [] };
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

/**
 * Where the agent works, for its instructions: the folder, the pull request branch the task is about
 * (prBranch) and the other agents working in the same folder now (others: their names).
 */
export function whereText({ cwd, prBranch = '', others = [], level, cloudBranch = '' }) {
  const lines = ['', '# Where you work', `You work right in the person's own folder, ${cwd} (not a copy). Don't discard changes you didn't make: no git reset --hard, git checkout -- <file>, git clean or git stash.`];
  if (level === 'read') {
    lines.push('For now you may only look: reading and searching work, changing anything is refused. If the person wants a change, say what you would do; they can allow it in their next message.');
    if (prBranch) lines.push(`The task is about the pull request branch ${prBranch}. The folder may be on another branch: read that one with gh pr diff, or git fetch origin ${prBranch} and git show origin/${prBranch}:<path>.`);
  } else if (prBranch) {
    lines.push(`The task is about the pull request branch ${prBranch}. If the folder isn't on it, switch to it first (git fetch origin ${prBranch} && git checkout ${prBranch}), but only when git status shows no uncommitted changes; otherwise stop and ask.`);
    if (level === 'push') lines.push(`To update the pull request, commit on that branch and push with: git push origin HEAD:${prBranch}`);
  } else if (level === 'push') lines.push('To share your work, commit on a new branch and push it (git push -u origin <branch>), and say so in your summary. Don’t push to main or master.');
  // The same branch as the pull request's is dealt with above.
  if (cloudBranch) lines.push(`An agent in the cloud worked on this task too, and pushes its work to the branch ${cloudBranch} on GitHub. What you need of it, look at with git fetch origin ${cloudBranch} and git show origin/${cloudBranch}:<path>${level === 'read' ? '' : ', or merge it when git status shows no changes'}. If the branch isn't there yet, it hasn't pushed.`);
  const names = (others || []).map(n => String(n).slice(0, 60)).filter(Boolean).slice(0, 5);
  if (names.length) lines.push(`Other agents (${names.join(', ')}) are working in this same folder right now. Don't switch branches, and only touch the files your task needs: changes you didn't make are theirs.`);
  return lines.join('\n');
}

/* ---------- Cloud agents ---------- */
// A cloud agent is a Claude Code session at claude.ai/code. `claude --cloud "<prompt>"` starts it from what its folder has
// checked out, so it runs in an empty git worktree set to the newest commit of the branch: no files are copied, and the
// person's own checkout isn't touched. It refuses to run without a terminal, so it gets one from `script`.
// `claude -p --cloud <session>` sends a follow-up. Neither says what the agent answers: a runner (followCloud) reads that from
// the session's log, with Claude Code's own RemoteTrigger tool, and keeps state.json as for an agent on this computer.

const CLOUD_TIMEOUT_MS = Number(process.env.TABDESK_CLOUD_TIMEOUT_MS) || 90000;
const CLOUD_URL_RE = /https:\/\/claude\.ai\/code\/((?:session|cse)_[A-Za-z0-9]+)/;
const cloudError = (message, code = 'cloud') => ({ ok: false, code, message });
// Windows moves the cursor instead of printing line breaks and runs of spaces.
export const noColors = s => String(s).replace(/\x1b\[\d*(?:;\d*)?[Hf]/g, '\n').replace(/\x1b\[\d*C/g, ' ').replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?<>=]*[ -\/]*[@-~]|\x1b[()][A-Z0-9]|\x1b[=>78]/g, '').replace(/\r/g, '');
const NEXT_PART = ': next part';
const oneBranch = b => `+refs/heads/${b}:refs/remotes/origin/${b}`;

/** The top folder of the git checkout this folder is in, or ''. */
async function topOf(folder) { const r = await git(['rev-parse', '--show-toplevel'], folder, 20000); return r.code === 0 ? r.out.trim() : ''; }

/** The branches on GitHub, newest first as far as this clone knows, and what the folder itself is on and has that GitHub hasn't. */
export async function cloudBranches(folder) {
  const at = expandFolder(folder);
  if (!at || !isDir(at)) return { ok: false, code: 'folder', message: `The folder ${at || folder} doesn’t exist on this computer.` };
  const top = await topOf(at);
  if (!top) return cloudError('An agent in the cloud needs a git repository. This folder isn’t one.');
  // As written, or as git rewrites it (url.<base>.insteadOf).
  const [asIs, used] = [await git(['config', '--get', 'remote.origin.url'], top, 20000), await git(['remote', 'get-url', 'origin'], top, 20000)];
  const repo = repoOfRemote(asIs.out) || repoOfRemote(used.out);
  if (!repo) return cloudError('An agent in the cloud needs a repository on GitHub, as the remote “origin” of this folder.');
  const ls = await git(['ls-remote', '--symref', 'origin', 'HEAD', 'refs/heads/*'], top, 40000);
  if (ls.code !== 0) return cloudError(`Git couldn’t read the branches on GitHub: ${cut1(ls.err || ls.out, 200)}`);
  const there = [...ls.out.matchAll(/^[0-9a-f]+\trefs\/heads\/(.+)$/gm)].map(m => m[1]).filter(BRANCH_OK), has = new Set(there);
  const def = /^ref: refs\/heads\/(\S+)\tHEAD$/m.exec(ls.out)?.[1] || (has.has('main') ? 'main' : there[0] || '');
  const known = await git(['for-each-ref', '--sort=-committerdate', '--format=%(refname)', 'refs/remotes/origin'], top, 30000);
  const dated = known.out.split('\n').map(l => l.replace(/^refs\/remotes\/origin\//, '')).filter(b => has.has(b));
  const on = await git(['symbolic-ref', '--short', '-q', 'HEAD'], top, 20000), ahead = await git(['rev-list', '--count', 'HEAD', '--not', '--remotes=origin'], top, 30000), st = await git(['status', '--porcelain'], top, 60000);
  const here = { branch: on.code === 0 ? on.out.trim() : '', ahead: ahead.code === 0 ? +ahead.out.trim() || 0 : 0, dirty: st.code === 0 && !!st.out.trim() };
  return { ok: true, repo, def, branches: [...new Set([def, ...dated, ...there])].filter(Boolean).slice(0, 1000), here };
}

/** Push the branch the folder is on, because the person asked. Never forced, never the default branch. */
export async function cloudPush(folder, branch) {
  const info = await cloudBranches(folder);
  if (!info.ok) return info;
  if (!BRANCH_OK(branch) || branch === info.def || /^(main|master)$/.test(branch)) return cloudError('Tab Desk doesn’t push to the main branch.');
  if (info.here.branch !== branch) return cloudError(`The folder isn’t on ${branch} any more.`);
  const p = await git(['push', 'origin', `refs/heads/${branch}:refs/heads/${branch}`], expandFolder(folder), 120000);
  return p.code === 0 ? { ok: true, branch } : cloudError(`Git couldn’t push to ${branch}: ${cut1(p.err || p.out, 300)}`);
}

/** What a cloud agent may do with its work. to: the branch it pushes to; pr: that is a pull request's. */
function cloudRules({ to, pr, base, level }) {
  if (level === 'read') return 'Only look: read, search and run what changes nothing. Don’t commit or push. If the person wants a change, say what you would do.';
  return [`Commit your work and push it to the branch ${to}, and to no other: git push origin HEAD:refs/heads/${to}. This replaces any other branch you were told to use. Push before you finish, since what isn’t pushed is lost.`,
    pr ? 'That updates the pull request.' : `When there is something to review and ${to} has no pull request yet, open a draft one into ${base}.`,
    'Never push to main or master, never force-push, and never merge.'].join('\n');
}
/** Where a cloud agent works, at the end of its instructions, and how to write so that its answer gets through (see answerOf). */
export const cloudWhere = c => `# Where you work\nYou work in the cloud, in a fresh clone of ${c.repo} that starts from the newest commit of the branch ${c.branch}. Files, programs and sign-ins of the person’s own computer aren’t here.\n${cloudRules(c)}

# How the person reads your answer
The person reads your last message in Tab Desk, not here, so put all they need in it. It gets there through a log that drops line breaks and cuts a message after 2,000 characters. So in that message:
- End every line with ¶, also empty lines, table rows and the lines of code blocks. Write the spaces a line starts with as ·, one for each.
- Stay under 1,800 characters. When it can’t be shorter, send it in parts of up to 1,800: after each part but the last, run the command \`${NEXT_PART}\` and nothing else.
Don’t mention these marks.`;

/* A hidden terminal, which `claude --cloud` wants */

/** Quote an argument for a Windows command line, the way programs there read it back. */
export const winArg = a => (/^[^\s"]+$/.test(a) ? a : `"${String(a).replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`);

/** What a .cmd that npm made starts: [program, ...first arguments]. Through cmd.exe, a prompt would lose its lines. null: can't tell. */
export function behindShim(cmd) {
  if (!/\.(cmd|bat)$/i.test(cmd)) return [cmd];
  let text = '';
  try { text = readFileSync(cmd, 'utf8'); } catch { return null; }
  const m = /"%(?:~dp0|dp0%)\\?([^"%]+\.(exe|[cm]?js))"\s+%\*/i.exec(text);
  const to = m && join(dirname(cmd), ...m[1].split('\\'));
  return to && isFile(to) ? (m[2].toLowerCase() === 'exe' ? [to] : [process.execPath, to]) : null;
}

// Windows' own hidden terminal (ConPTY, in Windows 10 since 1809). Node can't open one, so PowerShell compiles and runs this.
const WIN_TERMINAL = `using System; using System.ComponentModel; using System.IO; using System.Runtime.InteropServices; using System.Threading; using Microsoft.Win32.SafeHandles;
public static class TabDeskTerminal {
  [StructLayout(LayoutKind.Sequential)] struct Size { public short X, Y; }
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct Startup {
    public int cb; public string reserved, desktop, title; public int x, y, xSize, ySize, xChars, yChars, fill, flags; public short show, cbReserved;
    public IntPtr reserved2, stdIn, stdOut, stdErr, attributes; }
  [StructLayout(LayoutKind.Sequential)] struct Started { public IntPtr process, thread; public int pid, tid; }
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CreatePipe(out SafeFileHandle read, out SafeFileHandle write, IntPtr security, int size);
  [DllImport("kernel32.dll")] static extern int CreatePseudoConsole(Size size, SafeFileHandle input, SafeFileHandle output, uint flags, out IntPtr console);
  [DllImport("kernel32.dll")] static extern void ClosePseudoConsole(IntPtr console);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, int flags, ref IntPtr size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returned);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcessW(string app, System.Text.StringBuilder line, IntPtr ps, IntPtr ts, bool inherit, uint flags, IntPtr env, string dir, ref Startup startup, out Started started);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr handle, uint ms);
  [DllImport("kernel32.dll")] static extern bool GetExitCodeProcess(IntPtr process, out int code);
  static void Check(bool ok) { if (!ok) throw new Win32Exception(Marshal.GetLastWin32Error()); }
  public static int Run(string line) {
    SafeFileHandle inRead, inWrite, outRead, outWrite; IntPtr console, size = IntPtr.Zero;
    Check(CreatePipe(out inRead, out inWrite, IntPtr.Zero, 0)); Check(CreatePipe(out outRead, out outWrite, IntPtr.Zero, 0));
    int hr = CreatePseudoConsole(new Size { X = 500, Y = 50 }, inRead, outWrite, 0, out console);
    if (hr != 0) Marshal.ThrowExceptionForHR(hr);
    inRead.Dispose(); outWrite.Dispose();
    InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref size);
    Startup s = new Startup(); s.cb = Marshal.SizeOf(typeof(Startup)); s.attributes = Marshal.AllocHGlobal(size);
    s.flags = 0x100; // no handles of ours, or it would print past the terminal
    Check(InitializeProcThreadAttributeList(s.attributes, 1, 0, ref size));
    Check(UpdateProcThreadAttribute(s.attributes, 0, (IntPtr)0x20016, console, (IntPtr)IntPtr.Size, IntPtr.Zero, IntPtr.Zero));
    Started p;
    Check(CreateProcessW(null, new System.Text.StringBuilder(line), IntPtr.Zero, IntPtr.Zero, false, 0x80000, IntPtr.Zero, null, ref s, out p));
    Thread reader = new Thread(delegate() {
      byte[] b = new byte[4096]; int n; Stream to = Console.OpenStandardOutput();
      try { using (FileStream from = new FileStream(outRead, FileAccess.Read)) while ((n = from.Read(b, 0, b.Length)) > 0) { to.Write(b, 0, n); to.Flush(); } } catch (IOException) { }
    });
    reader.IsBackground = true; reader.Start();
    WaitForSingleObject(p.process, 0xFFFFFFFF);
    int code; GetExitCodeProcess(p.process, out code);
    ClosePseudoConsole(console); reader.Join(5000); inWrite.Dispose();
    return code;
  }
}`;

/** Start a command in a hidden terminal; what it prints comes on stdout. dir: for this run's files. */
function openTerminal(argv, { cwd, dir }) {
  if (!WIN) {
    const sh = 'stty cols 500 rows 50 2>/dev/null; exec "$@"', quoted = argv.map(a => `'${String(a).replace(/'/g, `'\\''`)}'`).join(' ');
    const line = `set -- ${quoted}; ${sh}`, file = join(dir, 'start.sh');
    writeFileSync(file, line, 'utf8');
    const args = process.platform === 'darwin' ? ['-q', '/dev/null', '/bin/sh', file] : ['-qec', '/bin/sh "$TABDESK_START"', '/dev/null'];
    // No pipe for stdin: macOS's script wants a terminal or a file there.
    return spawn('script', args, { cwd, env: { ...childEnv(), TERM: 'xterm-256color', SHELL: '/bin/sh', CCR_FORCE_BUNDLE: '', TABDESK_START: file }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  }
  const code = join(dir, 'terminal.cs'), line = join(dir, 'line.txt');
  writeFileSync(code, WIN_TERMINAL, 'utf8');
  writeFileSync(line, argv.map(winArg).join(' '), 'utf8');
  const env = { ...childEnv(), CCR_FORCE_BUNDLE: '', TABDESK_TERMINAL: code, TABDESK_LINE: line };
  // Set by PowerShell 7, it makes Windows' own PowerShell load modules it can't use.
  for (const k of Object.keys(env)) if (k.toLowerCase() === 'psmodulepath') delete env[k];
  return spawn(join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', "$ErrorActionPreference = 'Stop'; Add-Type -TypeDefinition ([IO.File]::ReadAllText($env:TABDESK_TERMINAL)); exit [TabDeskTerminal]::Run([IO.File]::ReadAllText($env:TABDESK_LINE))"],
    { cwd, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
}

/** Run a command in a hidden terminal and return what it printed. stop(text): end it early. */
function inTerminal(argv, { cwd, dir, timeout, stop }) {
  return new Promise(done => {
    const child = openTerminal(argv, { cwd, dir });
    let out = '', timedOut = false, ended = false;
    const kill = () => {
      if (WIN) { try { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {}); } catch {} return; }
      killTree(child); setTimeout(() => { if (!ended) killTree(child, 'SIGKILL'); }, 3000).unref();
    };
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeout);
    const add = d => { if (out.length < 512 * 1024) out += d; if (stop(noColors(out))) kill(); };
    child.stdout.setEncoding('utf8'); child.stderr.setEncoding('utf8');
    child.stdout.on('data', add); child.stderr.on('data', add);
    child.on('error', error => { ended = true; clearTimeout(timer); done({ error, out: '' }); });
    child.on('close', code => { ended = true; clearTimeout(timer); done({ code, out: noColors(out), timedOut }); });
  });
}
const TRUST_RE = /trust\s*this\s*(?:repository|folder)/i, SIGNIN_RE = /select\s*login\s*method|claude\s*auth\s*login|run\s*\/login/i;

/**
 * Start a cloud agent. run: { id, folder, branch (on GitHub, to start from), push (the branch it pushes to), pr (that is a pull request's), model, effort,
 * level, system (its instructions), task, name }. Replies { ok, run: state }; the state's `cloud` is { id, url, repo, branch, commit, to, push ('' while it may only look), pr, base, sure }.
 */
export async function cloudStart(r) {
  if (!r || typeof r !== 'object' || !RUN_ID_RE.test(String(r.id || ''))) return { ok: false, code: 'bad-request', message: 'Bad agent run.' };
  const model = String(r.model || 'sonnet').trim(), task = String(r.task || '').trim(), effort = EFFORTS.includes(r.effort) ? r.effort : DEFAULT_EFFORT, level = AGENT_LEVELS.includes(r.level) ? r.level : 'edit';
  if (!MODEL_RE.test(model)) return { ok: false, code: 'model', message: 'That model name isn’t valid. Try “sonnet”.' };
  if (!task) return { ok: false, code: 'bad-request', message: 'Write a task for the agent.' };
  if (!BRANCH_OK(r.branch) || !BRANCH_OK(r.push) || /^(main|master)$/.test(r.push)) return { ok: false, code: 'bad-request', message: 'That branch name can’t be used.' };
  const folder = expandFolder(r.folder);
  const claude = findClaude();
  if (!claude) return { ok: false, ...NO_CLI };
  const bin = WIN ? behindShim(claude) : [claude];
  if (!bin) return cloudError(`Tab Desk can’t start a cloud session through ${claude}. Install Claude Code again from claude.com/claude-code, then run the helper’s install script.`);
  const dir = runDir(r.id);
  if (existsSync(dir)) return { ok: false, code: 'bad-request', message: 'That run already exists.' };
  const info = await cloudBranches(folder);
  if (!info.ok) return info;
  if (r.push === info.def) return cloudError(`An agent can’t push to ${info.def}.`);
  if (!info.branches.includes(r.branch)) return cloudError(`The branch ${r.branch} isn’t in ${info.repo} on GitHub. If it’s a fork’s, or was never pushed, pick another branch or an agent that runs on this computer.`);
  const place = { repo: info.repo, branch: r.branch, to: r.push, pr: !!r.pr, base: info.def };
  const text = [String(r.system || '').trim(), cloudWhere({ ...place, level }), `# The task\n${task}`].filter(Boolean).join('\n\n');
  const argv = [...bin, '--model', model, '--effort', effort, '--name', cut1(`${r.name || 'Agent'} · ${r.group || info.repo}`, 80), '--cloud', text];
  // Windows takes no longer command line than this.
  if (text.length > MAX_TASK || (WIN && argv.map(winArg).join(' ').length > 32000)) return { ok: false, code: 'bad-request', message: 'The task and instructions are too long.' };

  const top = await topOf(folder);
  const f = await git(['fetch', '--no-tags', 'origin', oneBranch(r.branch)], top, 120000);
  const c = f.code === 0 ? await git(['rev-parse', '--verify', `refs/remotes/origin/${r.branch}^{commit}`], top, 20000) : f;
  if (c.code !== 0) return cloudError(`Git couldn’t fetch ${r.branch}: ${cut1(c.err || c.out, 300)}`);
  const commit = c.out.trim(), at = join(dir, 'at');
  mkdirSync(dir, { recursive: true });
  const fail = res => { try { rmSync(dir, { recursive: true, force: true }); } catch {} return res; };
  let res;
  try {
    const w = await git(['-c', 'core.hooksPath=/dev/null', 'worktree', 'add', '--no-checkout', '--detach', at, commit], top, 60000);
    if (w.code !== 0) return fail(cloudError(`Git couldn’t get ${r.branch} ready: ${cut1(w.err || w.out, 300)}`));
    // Its files aren't there on purpose: git mustn't take them for deleted.
    // As an alias, so that Git runs it in the shell it brings along on Windows.
    const idx = await git(['-c', 'alias.tabdesk-empty=!git read-tree HEAD && git ls-files -z | git update-index -z --skip-worktree --stdin', 'tabdesk-empty'], at, 60000);
    if (idx.code !== 0) return fail(cloudError(`Git couldn’t get ${r.branch} ready: ${cut1(idx.err, 300)}`));
    res = await inTerminal(argv, { cwd: at, dir, timeout: CLOUD_TIMEOUT_MS, stop: t => !CLOUD_URL_RE.test(t) && (TRUST_RE.test(t) || SIGNIN_RE.test(t)) });
  } finally { await git(['worktree', 'remove', '--force', at], top, 60000); }
  const url = CLOUD_URL_RE.exec(res.out);
  if (!url) {
    if (res.error) return fail(cloudError(res.error.code === 'ENOENT' ? `Starting in the cloud needs ${WIN ? 'Windows PowerShell' : 'the `script` command'}, which this computer doesn’t have.` : `Claude Code didn’t start: ${res.error.message}`));
    if (TRUST_RE.test(res.out)) return fail(cloudError(`Claude Code asks once whether you trust this repository. Run \`claude\` in ${top} in a terminal, say yes, then try again.`));
    if (SIGNIN_RE.test(res.out)) return fail({ ok: false, ...classify('not logged in') });
    if (res.timedOut) return fail(cloudError('Claude Code didn’t say whether the cloud session started. Look at claude.ai/code before you try again, so it doesn’t run twice.'));
    const why = /^.*?Error: (.+)$/m.exec(res.out)?.[1] || res.out;
    return fail(/\b401\b|not logged in|sign in/i.test(why) ? { ok: false, ...classify('not logged in') } : cloudError(`Claude Code couldn’t start the cloud session: ${cut1(why, 300)}`));
  }
  // Claude Code names the commit it starts from. When it doesn't, say so instead of claiming the branch.
  const cloud = { ...place, id: url[1], url: url[0], commit, push: level === 'read' ? '' : r.push, sure: res.out.includes(commit.slice(0, 12)) };
  const rec = { id: r.id, folder, cwd: folder, model, effort, level, name: String(r.name || 'Agent').slice(0, 60), sessionId: '', createdAt: Date.now(), cloud };
  writeJson(join(dir, 'run.json'), rec);
  const st = agentState(rec, { model, cloud, awaiting: [{ id: '', head: headOf(text) }] });
  writeJson(join(dir, 'state.json'), st);
  const out = { ...st, pid: spawnRunner(dir) };
  writeJson(join(dir, 'state.json'), out);
  return { ok: true, run: out };
}

/** Send words to a cloud session. null when they got there, else what to reply. */
async function toCloud(id, text) {
  const claude = findClaude();
  if (!claude) return { ok: false, ...NO_CLI };
  const r = await run(claude, ['-p', '--cloud', id, '--output-format', 'json'], { input: text, timeout: 60000, cwd: workDir() });
  let j = null;
  try { j = JSON.parse(r.out.trim().split('\n').at(-1)); } catch {}
  if (j?.ok) return null;
  const why = String(j?.error || r.err || r.out || r.error?.message || (r.timedOut ? 'it took too long' : ''));
  if (/archived|not found/i.test(why)) return { ok: false, code: 'gone', message: 'Its cloud session is archived or gone.' };
  return /not logged in|sign in|\b401\b/i.test(why) ? { ok: false, ...classify('not logged in') } : cloudError(`The message didn’t reach the cloud session: ${cut1(why, 300)}`);
}

/** What to say to a cloud agent for a message. level: what it may do from now on; it's told when that changes. */
const cloudWords = (rec, said, level) => ((level === 'read') !== (rec.level === 'read') ? `${said}\n\n(What you may do changed. From now on:\n${cloudRules({ ...rec.cloud, level })})` : said);

/* What a cloud agent does and says, from its log */

// The log is text, a line for each event, oldest first: "[time] assistant: …", "[time] tool_use Bash: {…}", "[time] result: …".
// Claude Code drops the line breaks of what's said and cuts it after 2,000 characters.
const LOG_RE = /^\[(\d{4}-\d\d-\d\dT[^\]]+)\] (user|init|assistant|tool_use|tool_result|result)\b(.*)$/;
const CUT_RE = /… \[\+\d+ chars\]$/;
const CUT_SAYS = '*(Cut here: only the first 2,000 characters get to Tab Desk. The rest is at claude.ai.)*';
const headOf = t => String(t).replace(/\s+/g, ' ').trim().slice(0, 60);

/** What the agent wrote, with the lines it had (cloudWhere tells it to mark them). */
export function answerOf(text) {
  const cut = CUT_RE.test(text);
  let t = text.replace(CUT_RE, '');
  if (t.includes('¶')) t = t.replace(/[ \t]*¶ ?/g, '\n').replace(/^·+/gm, m => ' '.repeat(m.length)).trim();
  // It forgot the marks: at least the lines that Tab Desk looks for stand alone.
  else t = t.replace(/\s+(?=[*_]*(?:NEEDS YOU|NOT DONE|ASK NEXT|REMEMBER|CARD NOW):)/g, '\n\n');
  if (!cut) return t;
  return `${t}…${(t.match(/^\s*```/gm) || []).length % 2 ? '\n```' : ''}\n\n${CUT_SAYS}`;
}
/** A tool's input. The log may cut it: then as much of its fields as is there. */
function inputOfLog(text) {
  try { return JSON.parse(text); } catch {}
  const out = {};
  for (const [, k, v] of text.matchAll(/"(\w+)":"((?:[^"\\]|\\.)*)/g)) if (!(k in out)) try { out[k] = JSON.parse(`"${v.replace(CUT_RE, '…')}"`); } catch {}
  return out;
}

/** Fold a line of the log into the run's state, as foldEvent does for an agent on this computer. */
export function foldLog(st, line, now = Date.now()) {
  const m = LOG_RE.exec(line);
  if (!m) return st;
  const [, ts, kind, tail] = m, at = Math.max(st.turnAt || 0, Math.min(now, Date.parse(ts) || now));
  const text = tail.replace(/^[^:]*:\s*/, '');
  // Something after an answer: another turn.
  let s = st.final && kind !== 'result' ? { ...st, status: 'running', final: undefined, endedAt: 0, result: '', question: '', error: '', lastText: '', part: '', turnAt: at } : st;
  const say = content => foldEvent(s, { type: 'assistant', message: { content: [content] } }, at);
  if (kind === 'user') {
    const i = (s.awaiting || []).findIndex(w => headOf(text).startsWith(w.head));
    if (i < 0) return { ...s, updatedAt: now };
    const id = s.awaiting[i].id;
    return { ...s, status: 'running', updatedAt: now, awaiting: s.awaiting.filter((_, k) => k !== i), taken: id ? [...(s.taken || []), id].slice(-50) : s.taken };
  }
  if (kind === 'init') return { ...s, status: 'running', updatedAt: now, cwd: /\bcwd=(\/\S+)/.exec(text)?.[1] || s.cwd };
  if (kind === 'assistant') {
    // It thought: the log says only that, also between the parts of an answer.
    if (!text.trim() || text.trim() === '[thinking]') return s;
    const said = answerOf(text);
    // The parts of one answer count as one.
    if (s.part) s = { ...s, steps: s.steps.at(-1)?.kind === 'say' ? s.steps.slice(0, -1) : s.steps };
    const whole = [s.part, said].filter(Boolean).join('\n\n');
    return { ...say({ type: 'text', text: whole }), part: '' };
  }
  if (kind === 'tool_use') {
    const name = /^ ?([^:]*)/.exec(tail)[1].trim(), input = inputOfLog(text), uses = (s.uses || 0) + 1, id = `c${uses}`;
    if (name === 'Bash' && String(input.command || '').trim() === NEXT_PART) return { ...s, part: s.lastText || '', open: [...(s.open || []), ''], updatedAt: now };
    return { ...say({ type: 'tool_use', id, name, input }), uses, part: '', open: [...(s.open || []), id].slice(-50) };
  }
  if (kind === 'tool_result') {
    // Results come in the order of the calls, without their ids.
    const [id, ...open] = s.open || [];
    s = { ...s, open, updatedAt: now };
    return id && /^ ERROR/.test(tail) ? foldEvent(s, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: text }] } }, at) : s;
  }
  const bad = /\bis_error=true\b/.test(text), why = /\berrors=(\[.*)$/.exec(text)?.[1] || /— (.*)$/.exec(text)?.[1] || '';
  return { ...foldEvent(s, { type: 'result', subtype: /^\S+/.exec(text)?.[0] || '', is_error: bad, result: bad ? why : s.lastText || answerOf(why), num_turns: +/\bturns=(\d+)/.exec(text)?.[1] || 0 }, at), open: [], part: '' };
}

/** The lines of the log that weren't folded yet. mark: { ts, n } the newest time folded, and how many lines had it. */
export function newLines(lines, mark = null) {
  const out = [], next = { ts: mark?.ts || '', n: mark?.n || 0 };
  let same = 0;
  for (const l of lines) {
    const ts = LOG_RE.exec(l)?.[1] || /^\[(\d{4}-[^\]]+)\] /.exec(l)?.[1];
    if (!ts || ts < (mark?.ts || '')) continue;
    if (ts === mark?.ts && ++same <= mark.n) continue;
    out.push(l);
    if (ts > next.ts) { next.ts = ts; next.n = 1; } else next.n++;
  }
  return { lines: out, mark: next };
}

/** Reads the logs of cloud sessions through Claude Code (`claude mcp serve`), which uses its own sign-in. No model runs. */
function logReader() {
  let child = null, buf = '', n = 0, ready = null;
  const waits = new Map();
  const end = () => { for (const w of waits.values()) w({ gone: true }); waits.clear(); child = null; ready = null; buf = ''; };
  const ask = (method, params) => new Promise(done => {
    const id = ++n, timer = setTimeout(() => { waits.delete(id); done({ late: true }); }, 45000);
    waits.set(id, r => { clearTimeout(timer); done(r); });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
  const open = async () => {
    const mine = child = spawnStreaming(findClaude(), ['mcp', 'serve'], { cwd: workDir() });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', d => {
      buf += d;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) { let m = null; try { m = JSON.parse(buf.slice(0, nl)); } catch {} buf = buf.slice(nl + 1); if (m && waits.has(m.id)) { const w = waits.get(m.id); waits.delete(m.id); w(m); } }
    });
    child.stderr.resume();
    child.on('error', () => { if (child === mine) end(); }); child.on('close', () => { if (child === mine) end(); });
    const hi = await ask('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'tab-desk', version: VERSION } });
    if (!hi.result) return false;
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
    return true;
  };
  const page = async (session_id, cursor) => {
    if (!findClaude()) return { error: NO_CLI.message, final: true };
    if (!(await (ready ||= open()))) { killTree(child); ready = null; return { error: 'Claude Code didn’t start.' }; }
    const r = await ask('tools/call', { name: 'RemoteTrigger', arguments: { action: 'get_run_log', session_id, ...(cursor ? { cursor } : {}) } });
    const text = String(r.result?.content?.find(c => c?.type === 'text')?.text || r.error?.message || '');
    let j = null, about = null;
    try { j = JSON.parse(text); about = JSON.parse(j.json); } catch {}
    if (j?.status === 200 && typeof j.summary === 'string') {
      const lines = j.summary.split('\n').filter(l => /^\[\d{4}-/.test(l));
      return !lines.length && about?.events_shown > 0 ? { error: 'This version of Claude Code writes its log in a way Tab Desk can’t read yet.', final: true } : { lines, cursor: about?.next_cursor || '' };
    }
    if (j?.status === 401 || /not authenticated|not logged in|\/login/i.test(text)) return { error: classify('not logged in').message, final: true };
    if (/unknown tool|not found.*RemoteTrigger|RemoteTrigger.*(?:not found|not available|disabled|not enabled)/i.test(text) || (!j && /unavailable|disabled/i.test(text))) return { error: 'Claude Code doesn’t offer its cloud log here. Sign in with your Claude account (`claude auth login`) and run `claude update`.', final: true };
    return { error: r.late || r.gone ? 'Claude Code didn’t answer.' : cut1(about?.error?.message || text || 'no answer', 200) };
  };
  return {
    /** What's new since mark: { lines, mark }, or { error, final: trying again is no use }. */
    async read(session, mark) {
      let lines = [], cursor = '';
      for (let i = 0; i < 20; i++) {
        const p = await page(session, cursor);
        if (p.error) return p;
        lines = [...p.lines, ...lines];
        cursor = p.cursor;
        // The newest 200 come first: older ones only when they're new too.
        if (!cursor || !p.lines.length || (mark?.ts && /^\[([^\]]+)/.exec(p.lines[0])[1] < mark.ts)) break;
      }
      return newLines(lines, mark);
    },
    close() { const c = child; if (!c) return; end(); try { c.stdin.end(); } catch {} killTree(c); },
  };
}

const POLL_MS = Number(process.env.TABDESK_CLOUD_POLL_MS) || 4000;
const LINGER = 8 * POLL_MS;              // after an answer, how long a message that the log doesn't show yet may still start a turn
const QUIET_MS = 6 * 3600 * 1000;        // no news for so long: stop asking
/** The runner of a cloud agent: read its log until it has answered, keeping state.json up to date. */
async function followCloud(dir, rec) {
  const path = join(dir, 'state.json'), log = logReader();
  let st = { ...(readJson(path) || agentState(rec, { cloud: rec.cloud })), pid: process.pid, updatedAt: Date.now() };
  const save = () => writeJson(path, st);
  const nap = ms => new Promise(r => setTimeout(r, ms));
  let stopped = false, error = '', fails = 0, news = Date.now(), answeredAt = 0;
  const stop = () => { stopped = true; log.close(); };
  process.on('SIGTERM', stop); process.on('SIGINT', stop);
  save();
  for (;;) {
    for (const m of takeInbox(dir)) { st = { ...st, level: m.level || st.level, cloud: { ...st.cloud, push: m.push ?? st.cloud.push }, awaiting: [...(st.awaiting || []), { id: m.id, head: headOf(m.text) }] }; answeredAt = 0; news = Date.now(); }
    if (stopped || existsSync(join(dir, 'stop'))) { stopped = true; break; }
    const got = await log.read(rec.cloud.id, st.mark);
    if (got.error) {
      if (got.final || ++fails >= 8) { error = got.error; break; }
    } else {
      fails = 0;
      if (got.lines.length) { news = Date.now(); answeredAt = 0; }
      for (const l of got.lines) st = foldLog(st, l);
      st = { ...st, mark: got.mark, revived: 0, ...(st.status === 'starting' ? { now: 'Starting in the cloud' } : {}) };
      if (st.final && !answeredAt) answeredAt = Date.now();
    }
    st.updatedAt = Date.now();
    // It answered, and nothing it was told waits to be read.
    if (st.final && (!st.awaiting?.length || Date.now() - answeredAt > LINGER) && !readdirSafe(join(dir, 'inbox')).length) break;
    if (Date.now() - news > QUIET_MS) { error = 'Nothing new came from the cloud for 6 hours.'; break; }
    save();
    const quiet = Date.now() - news, wait = got.error ? Math.min(60000, POLL_MS * 2 ** fails) : quiet > 600000 ? POLL_MS * 7 : quiet > 120000 ? POLL_MS * 2.5 : POLL_MS;
    for (const end = Date.now() + wait; Date.now() < end && !stopped && !existsSync(join(dir, 'stop')) && !readdirSafe(join(dir, 'inbox')).length;) await nap(Math.min(300, wait));
  }
  log.close();
  let end;
  if (stopped) {
    st = { ...st, now: 'Stopping…', updatedAt: Date.now() }; save();
    // Nothing ends a turn in the cloud from here, but the agent reads this after its current step.
    const no = await toCloud(rec.cloud.id, 'Stop now. Don’t change, commit or push anything more, and don’t go on with the task.');
    end = { status: 'stopped', question: '', error: no ? `Tab Desk doesn’t follow it any more, but couldn’t tell it to stop: ${no.message} Stop it at claude.ai.` : 'Stopped by you. The cloud agent was told to stop after its current step.' };
  } else if (error) end = { status: 'failed', question: '', error: `Tab Desk couldn’t get its answer. ${error} It may still be working: look at claude.ai.` };
  else end = settle(st);
  st = { ...st, ...end, now: '', awaiting: (stopped || error) ? [] : st.awaiting, taken: [...(st.taken || []), ...(st.awaiting || []).map(w => w.id).filter(Boolean)].slice(-50), endedAt: Date.now(), updatedAt: Date.now(), pid: 0 };
  if (!st.final) addAnswer(st, st.lastText || '', Date.now(), end.error);
  else if (end.status === 'failed') st.answers = st.answers.map((a, i, l) => (i === l.length - 1 ? { ...a, text: st.final.isError ? '' : a.text, error: end.error } : a));
  save();
}
const readdirSafe = p => { try { return readdirSync(p).filter(f => f.endsWith('.json')); } catch { return []; } };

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

/** Write a run's setup and its instructions (which say what it may do, so they change with its level). */
function writeRun(dir, rec) {
  writeJson(join(dir, 'run.json'), rec);
  if (rec.system !== undefined) writeFileSync(join(dir, 'system.txt'), `${rec.system}\n${whereText(rec)}\n`, 'utf8');
}

const FILE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,60}\.(png|jpg|gif|webp|md)$/;
const IMAGE_TYPES = { png: 'image/png', jpg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };
const MAX_FILES = 20, MAX_FILE = 8 * 1024 * 1024;
/**
 * Save the files that came with a message in the run's files/ folder, so the agent can open them.
 * files: [{ name, data (base64) | text, show }]. "tabdesk-file:<name>" in the text becomes the file's path.
 * Returns { text, images }: the names of the images to show the model with the message itself.
 */
export function saveFiles(dir, text, files) {
  const images = [];
  const list = (Array.isArray(files) ? files : []).filter(f => FILE_RE.test(String(f?.name || ''))).slice(0, MAX_FILES);
  const box = join(dir, 'files');
  if (list.length) mkdirSync(box, { recursive: true });
  for (const f of list) {
    const isText = f.name.endsWith('.md');
    const body = isText ? Buffer.from(String(f.text || ''), 'utf8') : Buffer.from(String(f.data || ''), 'base64');
    if (!body.length || body.length > MAX_FILE) continue;
    writeFileSync(join(box, f.name), body);
    if (f.show && !isText) images.push(f.name);
    text = text.replaceAll(`tabdesk-file:${f.name}`, join(box, f.name));
  }
  return { text, images };
}

/** What waits in a run's inbox/ (messages) or answers/, oldest first, taken out of it. */
function takeFrom(dir, name) {
  const box = join(dir, name);
  let names = [];
  try { names = readdirSync(box).filter(f => f.endsWith('.json')).sort(); } catch {}
  return names.map(f => { const m = readJson(join(box, f)); rmSync(join(box, f), { force: true }); return m; }).filter(Boolean);
}
const takeInbox = dir => takeFrom(dir, 'inbox').filter(m => m.text);

/**
 * Start a run. run: { id, folder, model, effort, level, branch (the PR's), others (agents in the same folder), system, task, minutes, usd, name,
 * asks (Tab Desk can show its permission questions), allow (the rules the person always allows) }.
 * Writes the run's files and starts the runner in the folder. Replies { ok, run: state }.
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

  const cwd = folder;
  const prBranch = BRANCH_OK(r.branch) ? r.branch : '';
  const others = Array.isArray(r.others) ? r.others.map(String) : [];
  const sessionId = randomUUID();
  const minutes = Math.min(24 * 60, Math.max(1, Math.round(+r.minutes || 60)));
  const usd = Math.min(1000, Math.max(0, +r.usd || 0));
  const effort = EFFORTS.includes(r.effort) ? r.effort : DEFAULT_EFFORT;
  const rec = { id: r.id, folder, cwd, prBranch, model, effort, level, minutes, usd, name: String(r.name || 'Agent').slice(0, 60), sessionId, createdAt: Date.now(), system: String(r.system || ''), others, asks: !!r.asks, allow: cleanRules(r.allow), cloudBranch: BRANCH_OK(r.cloudBranch) ? r.cloudBranch : '' };
  writeRun(dir, rec);
  const first = saveFiles(dir, task, r.files);
  writeFileSync(join(dir, 'prompt.txt'), first.text, 'utf8');
  if (first.images.length) writeJson(join(dir, 'prompt-images.json'), first.images);
  const st = agentState(rec, { model });
  writeJson(join(dir, 'state.json'), st);
  const pid = spawnRunner(dir);
  const out = { ...st, pid };
  writeJson(join(dir, 'state.json'), out);
  return { ok: true, run: out };
}

/** Continue a run that isn't running, with the person's reply (claude --resume). */
export async function agentReply(id, text) {
  const st = String(text || '').trim() && readState(id);
  if (st && LIVE.has(st.status)) return { ok: false, code: 'busy', message: 'The agent is still working. Stop it first, or wait for it.' };
  return agentSay(id, { text });
}

let said = 0;
/**
 * Something the person says to an agent. msg: { id, text, level }. A working agent gets it after its current
 * step; otherwise its session continues with it. level: what it may do from now on (only when it isn't working).
 * others: the agents working in the folder now. files: images and longer texts that go with it (saveFiles).
 * asks, allow: as for agentStart; they count from its next answer on.
 */
export async function agentSay(id, msg) {
  const t = String(msg?.text || '').trim();
  if (!t) return { ok: false, code: 'bad-request', message: 'Write a message first.' };
  if (t.length > MAX_TASK) return { ok: false, code: 'bad-request', message: 'That message is too long.' };
  let st = readState(id);
  if (!st) return { ok: false, code: 'gone', message: 'The helper no longer has this run.' };
  const dir = runDir(id);
  const rec = readJson(join(dir, 'run.json'));
  if (!rec || (!rec.cloud && !UUID_RE.test(String(st.sessionId || rec.sessionId)))) return { ok: false, code: 'gone', message: 'This run can’t be continued.' };
  if (!rec.cloud && !isDir(rec.cwd)) return { ok: false, code: 'folder', message: `Its folder ${rec.cwd} is gone, so it can’t continue.` };
  const level = AGENT_LEVELS.includes(msg.level) ? msg.level : rec.level;
  if (!rec.cloud && LIVE.has(st.status) && level !== rec.level) return { ok: false, code: 'busy', message: 'What an agent may do can only change between two answers. Wait for this one.' };
  const model = String(msg.model || rec.model).trim();
  if (!MODEL_RE.test(model)) return { ok: false, code: 'model', message: 'That model name isn’t valid. Try “sonnet”.' };
  if (LIVE.has(st.status) && model !== rec.model) return { ok: false, code: 'busy', message: 'An agent’s model can only change between two answers. Wait for this one.' };
  let words = t;
  if (rec.cloud) {
    words = cloudWords(rec, t, level);
    const no = await toCloud(rec.cloud.id, words);
    if (no) return no;
    rec.cloud = { ...rec.cloud, push: level === 'read' ? '' : rec.cloud.to };
    if (level !== rec.level) writeJson(join(dir, 'run.json'), { ...rec, level });
    st = readState(id) || st;
  }
  const file = join(dir, 'inbox', `${Date.now()}-${String(said++).padStart(4, '0')}-${process.pid}.json`);
  mkdirSync(join(dir, 'inbox'), { recursive: true });
  writeJson(file, { id: String(msg.id || '').slice(0, 60), ...(rec.cloud ? { text: words, level, push: rec.cloud.push } : saveFiles(dir, t, msg.files)) });
  // The runner takes it within a moment. When the run ends right now instead, its session is continued below.
  for (const end = Date.now() + 3000; LIVE.has(st.status) && existsSync(file) && Date.now() < end;) { await new Promise(r => setTimeout(r, 100)); st = readState(id) || st; }
  if (LIVE.has(st.status) || !existsSync(file)) return { ok: true, run: readState(id) || st, joined: true };
  // One start at a time: a second message sent this very moment is in the inbox, so the first one's start takes it along.
  const lock = join(dir, 'continue.lock');
  try { if (Date.now() - statSync(lock).mtimeMs > 10000) rmSync(lock, { recursive: true, force: true }); } catch {}
  try { mkdirSync(lock); } catch { return { ok: true, run: st, joined: true }; }
  try { rmSync(join(dir, 'stop'), { force: true }); } catch {}
  writeRun(dir, { ...rec, cloudBranch: BRANCH_OK(msg.cloudBranch) ? msg.cloudBranch : '', level, model, asks: msg.asks === undefined ? !!rec.asks : !!msg.asks, allow: msg.allow ? cleanRules(msg.allow) : rec.allow, others: Array.isArray(msg.others) ? msg.others.map(String) : rec.others });
  const now = Date.now();
  const next = { ...st, status: 'starting', now: '', error: '', question: '', final: undefined, asks: [], level, ...(rec.cloud ? { cloud: rec.cloud, lastText: '', part: '', open: [] } : {}), endedAt: 0, updatedAt: now, turnAt: now, costBefore: st.costUsd || 0, turnsBefore: st.turns || 0,
    steps: [...(st.steps || []), { at: now, kind: 'you', text: cut1(t, 200) }].slice(-MAX_STEPS) };
  writeJson(join(dir, 'state.json'), next);
  const pid = spawnRunner(dir, { reply: true });
  const out = { ...next, pid };
  writeJson(join(dir, 'state.json'), out);
  rmSync(lock, { recursive: true, force: true });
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
 * Forget a run: its files. A run from before worktrees were removed may have one: it's removed too (never
 * forced, so uncommitted work stays and the reply says where); its branch tabdesk/<id> stays.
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
    if (kept) { for (const f of ['run.json', 'system.txt', 'prompt.txt', 'events.jsonl', 'state.json', 'stop', 'runner.log', 'prompt-images.json', 'files', 'inbox', 'answers', 'settings.json']) rmSync(join(dir, f), { recursive: true, force: true }); }
    else rmSync(dir, { recursive: true, force: true });
  } catch {}
  return { ok: true, kept, branch: rec?.branch || '' };
}

/** Start claude for the runner, streaming both ways. Same Windows shim handling as run(). */
function spawnStreaming(cmd, args, { cwd }) {
  const shell = WIN && /\.(cmd|bat)$/i.test(cmd);
  const child = shell
    ? spawn(winQuote(cmd), args.map(winQuote), { cwd, env: childEnv(), shell: true, windowsHide: true })
    : spawn(cmd, args, { cwd, env: childEnv(), windowsHide: true, detached: !WIN });
  child.stdin.on('error', () => {});
  return child;
}
/** A message for claude's input: its words, and the images the person pasted with it. */
function userLine(dir, { text, images = [] }) {
  const shown = images.flatMap(name => {
    try { return [{ type: 'image', source: { type: 'base64', media_type: IMAGE_TYPES[name.split('.').pop()], data: readFileSync(join(dir, 'files', name)).toString('base64') } }]; } catch { return []; }
  });
  return `${JSON.stringify({ type: 'user', message: { role: 'user', content: shown.length ? [{ type: 'text', text }, ...shown] : text } })}\n`;
}
/** Is this one of our messages, repeated by Claude Code when it reads it? (A tool's result is a "user" event too.) */
const isOurs = ev => ev.type === 'user' && (typeof ev.message?.content === 'string' || (Array.isArray(ev.message?.content) && !ev.parent_tool_use_id && ev.isReplay === true && !ev.message.content.some(c => c?.type === 'tool_result')));
/** An event for events.jsonl, without the bytes of its images (they are in files/). */
const lean = line => line.replace(/"data":"[A-Za-z0-9+\/=]{1000,}"/g, '"data":""');
function killTree(child, sig = 'SIGTERM') {
  if (!child?.pid) return;
  try { if (!WIN) process.kill(-child.pid, sig); else child.kill(sig); } catch { try { child.kill(sig); } catch {} }
}

/** The runner: run claude for one run (or one reply) to the end, keeping state.json up to date. */
export async function runAgent(dir, { reply = false } = {}) {
  const rec = readJson(join(dir, 'run.json'));
  if (!rec) { process.exitCode = 1; return; }
  if (rec.cloud) return followCloud(dir, rec);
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
  let child = null, stopped = '', code = 0, err = '';
  const stop = why => {
    if (stopped) return;
    stopped = why;
    st = { ...st, now: 'Stopping…' }; save(true);
    killTree(child, 'SIGTERM');
    setTimeout(() => killTree(child, 'SIGKILL'), 5000).unref();
  };
  process.on('SIGTERM', () => stop('Stopped by you.'));
  process.on('SIGINT', () => stop('Stopped by you.'));
  const events = join(dir, 'events.jsonl');
  const taken = ids => { st = { ...st, taken: [...(st.taken || []), ...ids.filter(Boolean)].slice(-50) }; };

  /** One claude process: the first messages, then whatever comes in while it works. Ends once it has answered. */
  const session = async (first, resume) => {
    err = '';
    const allow = rec.asks ? cleanRules(rec.allow) : [], settingsFile = allow.length ? join(dir, 'settings.json') : '';
    if (settingsFile) writeJson(settingsFile, { permissions: { allow } });
    const args = agentArgs({ model: rec.model, effort: rec.effort, sessionId: st.sessionId || rec.sessionId, resume, systemFile: join(dir, 'system.txt'), budget: rec.usd, name: `Tab Desk · ${rec.name}`, level: rec.level, asks: !!rec.asks, settingsFile });
    child = spawnStreaming(claude, args, { cwd: rec.cwd });
    st = { ...st, claudePid: child.pid || 0 };
    const waiting = []; // messages it was given and hasn't read yet, in order
    let open = true, closing = null;
    const give = m => { waiting.push(m.id); child.stdin.write(userLine(dir, m)); };
    give({ id: '', ...first });
    if (stopped) killTree(child);
    const asking = new Map(); // questions it waits on: request id → { input, ask }
    const setAsks = (p = {}) => { st = { ...st, ...p, asks: [...asking.values()].map(a => a.ask), updatedAt: Date.now() }; save(true); };
    const answer = (id, say, wide, why = NOT_ALLOWED) => {
      const q = asking.get(id);
      if (!q) return;
      asking.delete(id);
      const { ask } = q, rules = say !== 'always' ? [] : wide && ask.serverRule ? [{ toolName: ask.serverRule }] : q.rules;
      const response = say === 'no' ? { behavior: 'deny', message: why }
        : { behavior: 'allow', updatedInput: q.input, ...(rules.length ? { updatedPermissions: [{ type: 'addRules', rules, behavior: 'allow', destination: 'session' }] } : {}) };
      child.stdin.write(`${JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: id, response } })}\n`);
      const text = `${say === 'no' ? 'You said no' : say === 'always' ? 'You always allow this' : 'You allowed it once'}: ${askedFor(ask)}`;
      setAsks({ steps: [...(st.steps || []), { at: Date.now(), kind: say === 'no' ? 'no' : 'ok', text }].slice(-MAX_STEPS) });
    };
    /** Claude Code asks whether it may use a tool, or takes a question back. Anything else it asks us, we can't do. */
    const onControl = ev => {
      if (ev.type === 'control_cancel_request') { if (asking.delete(String(ev.request_id))) setAsks(); return; }
      const id = String(ev.request_id), q = ev.request || {};
      if (q.subtype !== 'can_use_tool') { child.stdin.write(`${JSON.stringify({ type: 'control_response', response: { subtype: 'error', request_id: id, error: 'Not supported' } })}\n`); return; }
      const ask = askOf(id, q);
      const rules = ask.rules.length ? q.permission_suggestions.filter(s => s?.type === 'addRules' && s.behavior === 'allow').flatMap(s => s.rules || []) : [];
      asking.set(id, { input: q.input || {}, ask, rules });
      setAsks();
    };
    // Its time limit doesn't run while it waits for the person, or while the computer sleeps.
    let left = rec.minutes * 60000, last = Date.now();
    // A stop request written while we were starting, and messages sent meanwhile.
    const poll = setInterval(() => {
      const now = Date.now();
      if (!asking.size) left -= Math.min(5000, now - last);
      last = now;
      if (existsSync(join(dir, 'stop'))) stop('Stopped by you.');
      else if (left <= 0) stop(`It reached its ${rec.minutes} min limit and was stopped.`);
      if (!open || stopped) return;
      for (const a of takeFrom(dir, 'answers')) answer(a.ask, a.say, a.wide);
      // A message instead of an answer: it says what to do, so what it asked for is off.
      const more = takeInbox(dir);
      // The message first, so the agent reads it together with that.
      more.forEach(give);
      if (more.length) for (const id of [...asking.keys()]) answer(id, 'no', false, WROTE_INSTEAD);
    }, 300);
    const onEvent = ev => {
      if (/^control_/.test(ev?.type)) { if (ev.type !== 'control_response') onControl(ev); return; }
      // Claude Code repeats each of our messages at the moment it reads it.
      if (isOurs(ev) && waiting.length) { taken([waiting.shift()]); st = { ...st, updatedAt: Date.now() }; save(true); }
      st = foldEvent(st, ev);
      // It answered. Close its input, and it ends. Later messages continue the session. A message it was given and hasn't
      // read yet gets a turn of its own first, which may need the input for a question.
      clearTimeout(closing);
      const close = () => { if (open) { open = false; child.stdin.end(); } };
      if (ev.type === 'result') { if (waiting.length) closing = setTimeout(close, 10000); else close(); }
      save(ev.type === 'result');
    };
    let buf = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', text => {
      buf += text;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try { appendFileSync(events, `${lean(line)}\n`); } catch {}
        let ev = null;
        try { ev = JSON.parse(line); } catch { continue; }
        onEvent(ev);
      }
    });
    child.stderr.on('data', d => { if (err.length < 64 * 1024) err += d; });
    code = await new Promise(res => { child.on('close', c => res(c)); child.on('error', e => { err += String(e.message || e); res(-1); }); });
    if (buf.trim()) { try { appendFileSync(events, `${lean(buf.trim())}\n`); } catch {} try { onEvent(JSON.parse(buf.trim())); } catch {} }
    clearInterval(poll); clearTimeout(closing);
    st = { ...st, asks: [] };
    rmSync(join(dir, 'answers'), { recursive: true, force: true });
    taken(waiting);
  };

  const inbox = () => takeInbox(dir);
  let next = reply ? inbox() : [{ id: '', text: readFileSync(join(dir, 'prompt.txt'), 'utf8'), images: readJson(join(dir, 'prompt-images.json')) || [] }];
  for (let resume = reply; next.length; resume = true) {
    taken(next.map(m => m.id));
    try { await session({ text: next.map(m => m.text).join('\n\n'), images: next.flatMap(m => m.images || []) }, resume); } catch (e) { code = -1; err += ` ${e.message || e}`; }
    if (!stopped && existsSync(join(dir, 'stop'))) stopped = 'Stopped by you.';
    // Messages that came in too late for that process: go on with them.
    next = !stopped && st.final && !st.final.isError ? inbox() : [];
    if (next.length) st = { ...st, status: 'starting', final: undefined, lastText: '', turnAt: Date.now(), costBefore: st.costUsd || 0 };
  }
  clearTimeout(pendingWrite);
  const end = settle(st, { stopped, code, stderr: err });
  st = { ...st, ...end, now: '', endedAt: Date.now(), updatedAt: Date.now(), pid: 0, claudePid: 0 };
  // A turn that never got to its answer, or whose answer is an error, says why in the chat too.
  if (!st.final) addAnswer(st, st.lastText || '', Date.now(), end.error);
  else if (end.status === 'failed') st.answers = st.answers.map((a, i, l) => (i === l.length - 1 ? { ...a, text: st.final.isError ? '' : a.text, error: end.error } : a));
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
