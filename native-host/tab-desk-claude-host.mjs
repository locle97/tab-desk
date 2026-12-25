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
//            { id, type: 'cloud-start', run: { id, folder, branch, push, pr, … } }  { id, type: 'cloud-branches', folder, tree }  { id, type: 'cloud-push', folder, tree, branch }   (see "Cloud agents")
//            { id, type: 'agent-remove', run }  { id, type: 'agent-folder', folder }   (see "Agents" below)
//            { id, type: 'tree-remove', folder, name }  (a card's worktree: see "Worktrees" below)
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
import { mkdirSync, readFileSync, writeFileSync, rmSync, statSync, realpathSync, openSync, closeSync, appendFileSync, existsSync, renameSync, readdirSync, lstatSync, readlinkSync, unlinkSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, dirname, delimiter, isAbsolute, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID, createHash } from 'node:crypto';

export const VERSION = '1.15.0';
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
  const tree = /Error creating worktree:[^\r\n]*/.exec(t); // may name git's own sign-in problems
  if (tree) return { code: 'tree', message: `Claude Code: ${tree[0].slice(0, 400)}` };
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
    else if (msg.type === 'cloud-branches') res = await cloudBranches(msg.folder, msg.tree);
    else if (msg.type === 'cloud-push') res = await cloudPush(msg.folder, msg.tree, msg.branch);
    else if (msg.type === 'tree-remove') res = await treeRemove(msg.folder, msg.name);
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
// A run works in its card's git worktree, which Claude Code makes and enters itself (`claude --worktree`, see
// "Worktrees"), or right in the folder you pick: when it isn't a git repo, or when you want it there. Its
// instructions say where it is, which pull request branch the task is about, and which other agents work in
// the same place right now. (Runs from long before may have a work/ worktree; agent-remove still removes it.)

export const AGENT_LEVELS = ['read', 'edit', 'push'];
export const AGENT_STATUSES = ['starting', 'running', 'done', 'needs_you', 'failed', 'stopped', 'cloud'];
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
const samePath = (a, b) => { const real = p => { try { return realpathSync(p); } catch { return resolve(String(p || '')); } }; return real(a) === real(b); };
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
export function agentArgs({ model, effort, sessionId, resume = false, systemFile, budget = 0, name = '', level = 'edit', asks = false, settingsFile = '', tree = '' }) {
  if (!EFFORTS.includes(effort)) effort = DEFAULT_EFFORT;
  const args = ['-p', '--model', model, '--effort', effort, '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--replay-user-messages',
    resume ? '--resume' : '--session-id', sessionId, '--append-system-prompt-file', systemFile, ...permissionArgs(level, asks)];
  if (tree && !resume) args.push('--worktree', tree); // a resumed session goes back into its worktree by itself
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
  return { id: run.id, status: 'starting', sessionId: run.sessionId, cwd: run.treePath || run.cwd, folder: run.folder, tree: run.tree, worktree: run.worktree || '', branch: run.branch || '',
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
    if (s.tree && ev.cwd) s.cwd = ev.cwd;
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
 * Where the agent works, for its instructions: the folder or its worktree (tree: its name; sub: the subfolder the
 * person picked), the pull request branch the task is about (prBranch) and the other agents working there now
 * (others: their names).
 */
export function whereText({ cwd, prBranch = '', others = [], level, tree = '', treePath = '', sub = '', cloudBranch = '', cloudIn = '' }) {
  const lines = ['', '# Where you work'];
  const names = (others || []).map(n => String(n).slice(0, 60)).filter(Boolean).slice(0, 5);
  if (tree) {
    lines.push(`You work in a git worktree made for this task, ${treePath}, on its branch worktree-${tree}. The person's own checkout is ${cwd}: don't change anything there. Changes they haven't committed there aren't in your worktree.`);
    if (sub) lines.push(`The task is about the folder ${sub} of this repository.`);
    lines.push('Packages (like node_modules) may be missing in a new worktree: install them when you need to build or test.');
  } else lines.push(`You work right in the person's own folder, ${cwd} (not a copy). Don't discard changes you didn't make: no git reset --hard, git checkout -- <file>, git clean or git stash.`);
  if (level === 'read') {
    lines.push('For now you may only look: reading and searching work, changing anything is refused. If the person wants a change, say what you would do; they can allow it in their next message.');
    if (prBranch) lines.push(`The task is about the pull request branch ${prBranch}. ${tree ? 'Your worktree' : 'The folder'} may be on another branch: read that one with gh pr diff, or git fetch origin ${prBranch} and git show origin/${prBranch}:<path>.`);
  } else {
    if (prBranch && tree) {
      lines.push(/^pr-\d+$/.test(tree) ? `Your worktree started from the pull request whose branch is ${prBranch}. Get what's new first, when git status shows no changes: git fetch origin ${prBranch} && git merge --ff-only origin/${prBranch}`
        : `The task is about the pull request branch ${prBranch}. To work on it, switch first, when git status shows no changes: git fetch origin ${prBranch} && git checkout -b worktree-${tree}-pr origin/${prBranch} (or git checkout worktree-${tree}-pr when that branch is there already).`);
    } else if (prBranch) lines.push(`The task is about the pull request branch ${prBranch}. If the folder isn't on it, switch to it first (git fetch origin ${prBranch} && git checkout ${prBranch}), but only when git status shows no uncommitted changes; otherwise stop and ask.`);
    if (tree) lines.push('Commit your work before you finish, and name the branch in your summary: the person gets your changes from there.');
    if (level === 'push') lines.push(prBranch ? `To update the pull request, commit on that branch and push with: git push origin HEAD:${prBranch}` : `To share your work, ${tree ? 'push your branch' : 'commit on a new branch and push it'} (git push -u origin <branch>), and say so in your summary. Don’t push to main or master.`);
  }
  if (cloudBranch) {
    lines.push(`An agent in the cloud worked on this task too, and pushes its work to the branch ${cloudBranch} on GitHub. ${cloudIn === 'yes' ? 'Its latest commits are already in your worktree.'
      : level === 'read' ? `Look at its latest work with git fetch origin ${cloudBranch} and git show origin/${cloudBranch}:<path>.`
        : `Get its latest work first, when git status shows no changes: git fetch origin ${cloudBranch} && git merge --ff-only origin/${cloudBranch}. If that isn't possible, or the branch isn't there yet, say so in your answer.`}`);
  }
  if (names.length) lines.push(`Other agents (${names.join(', ')}) are working in this same ${tree ? 'worktree' : 'folder'} right now. Don't switch branches, and only touch the files your task needs: changes you didn't make are theirs.`);
  return lines.join('\n');
}

/* ---------- Worktrees ---------- */
// Each card has one git worktree per repo, shared by its agents: <repo>/.claude/worktrees/<name>, on the branch
// worktree-<name>. Claude Code makes it (`claude --worktree <name>`, or "#12" to start from a pull request) and goes back
// into it when the session is resumed. It never removes one made by a `claude -p` run, so treeRemove does, never forced.

const TREE_RE = /^[a-z0-9][a-z0-9-]{0,60}$/;
const TREE_TIMEOUT_MS = 5 * 60 * 1000;
const MIN_TREE_CLAUDE = [2, 1, 212]; // before it, a resumed `-p` session stayed out of its worktree
const treeError = message => ({ ok: false, code: 'tree', message });

/** Is this folder inside a git checkout? */
function inRepo(folder) {
  for (let p = folder; ; p = dirname(p)) { if (existsSync(join(p, '.git'))) return true; if (dirname(p) === p) return false; }
}
/** The worktrees of a repo, its main checkout first: [{ path, branch, detached, locked }]. null when git can't say. */
async function treeList(folder) {
  const r = await git(['worktree', 'list', '--porcelain'], folder, 30000);
  if (r.code !== 0) return null;
  return r.out.split(/\r?\n\r?\n/).filter(b => /^worktree /.test(b)).map(b => {
    const f = k => new RegExp(`^${k}(?: (.*))?$`, 'm').exec(b);
    return { path: f('worktree')[1], branch: f('branch')?.[1] || '', detached: !!f('detached'), locked: f('locked') ? f('locked')[1] || 'locked' : '' };
  });
}
const treePathOf = (top, name) => join(top, '.claude', 'worktrees', name);
const versionFits = (text, min) => { const v = (/(\d+)\.(\d+)\.(\d+)/.exec(text) || []).slice(1).map(Number); const i = min.findIndex((n, k) => v[k] !== n); return v.length === 3 && (i < 0 || v[i] > min[i]); };

/**
 * The worktree a run gets. want: { name, pr: { repo, number } | null } (pr: start from that pull request when the folder is its repo).
 * { ok, tree: '' } when the folder isn't a git repo; else { ok, tree, treePath, treeRef (for --worktree), treeKeep, sub }.
 * A name whose worktree is gone but whose branch is still there gets a number: Claude Code would overwrite that branch.
 */
async function treePlan(folder, want, claude) {
  if (!inRepo(folder)) return { ok: true, tree: '' };
  if (!TREE_RE.test(String(want?.name || ''))) return treeError('Bad worktree name.');
  const v = await run(claude, ['--version'], { timeout: 30000, cwd: workDir() });
  if (!versionFits(v.out || '', MIN_TREE_CLAUDE)) return treeError(`Working in a worktree needs Claude Code ${MIN_TREE_CLAUDE.join('.')} or later. Run \`claude update\` in a terminal, then try again.`);
  const list = await treeList(folder);
  if (!list?.length) return treeError('Git couldn’t read this folder’s repository. Run `git status` there to see why.');
  const top = list[0].path;
  const hasTree = n => isDir(treePathOf(top, n));
  const hasBranch = async n => (await git(['show-ref', '--verify', '--quiet', `refs/heads/worktree-${n}`], top, 20000)).code === 0;
  let tree = '', treeRef = '';
  const pr = want.pr && /^\d{1,10}$/.test(String(want.pr.number)) ? want.pr : null;
  if (pr && !hasTree(want.name) && !hasTree(`pr-${pr.number}`) && !(await hasBranch(`pr-${pr.number}`))) {
    const remote = await git(['remote', 'get-url', 'origin'], top, 20000);
    if (remote.code === 0 && repoOfRemote(remote.out).toLowerCase() === String(pr.repo).toLowerCase()) { tree = `pr-${pr.number}`; treeRef = `#${pr.number}`; }
  }
  for (let n = 1; !tree && n <= 99; n++) {
    const t = n === 1 ? want.name : `${want.name}-${n}`;
    if (hasTree(t) || !(await hasBranch(t))) tree = treeRef = t;
  }
  if (!tree) return treeError('This card has too many old worktree branches. Delete some with `git branch -D`.');
  // Worktrees don't belong in the person's `git status`. This file is their own, never committed.
  try {
    if ((await git(['check-ignore', '-q', '.claude/worktrees/x'], top, 20000)).code === 1) {
      const at = await git(['rev-parse', '--git-path', 'info/exclude'], top, 20000);
      const file = resolve(top, at.out.trim());
      if (at.code === 0) { mkdirSync(dirname(file), { recursive: true }); const was = existsSync(file) ? readFileSync(file, 'utf8') : ''; appendFileSync(file, `${was && !was.endsWith('\n') ? '\n' : ''}.claude/worktrees/\n`); }
    }
  } catch {}
  const here = await git(['rev-parse', '--show-prefix'], folder, 20000);
  return { ok: true, tree, treePath: treePathOf(top, tree), treeRef, sub: here.code === 0 ? here.out.trim().replace(/\/$/, '') : '',
    // Opening a pull request's worktree again would put it back on the main branch: Claude Code sees no commits of its own in it.
    treeKeep: hasTree(tree) && /^pr-\d+$/.test(tree) };
}

/** One maker at a time: two sessions making the same worktree at once fail. Returns the function that lets the next one in. */
async function treeLock(dir, path, given) {
  const lock = join(dirname(dir), `.tree-${createHash('sha256').update(path).digest('hex').slice(0, 16)}`);
  for (;;) {
    try { mkdirSync(lock); writeFileSync(join(lock, 'pid'), String(process.pid)); break; } catch (e) { if (e.code !== 'EEXIST') return () => {}; }
    let pid = 0, age = 0;
    try { age = Date.now() - statSync(lock).mtimeMs; pid = +readFileSync(join(lock, 'pid'), 'utf8'); } catch {}
    if (age > 2000 && !alive(pid)) { rmSync(lock, { recursive: true, force: true }); continue; }
    if (given()) return () => {};
    await new Promise(r => setTimeout(r, 200));
  }
  let held = true;
  return () => { if (held) { held = false; rmSync(lock, { recursive: true, force: true }); } };
}

/**
 * Remove a card's worktree. Never forced: one with uncommitted changes, or that a session is using, stays and the
 * reply says why. Its branch stays too, with its commits.
 */
export async function treeRemove(folder, name) {
  const at = expandFolder(folder);
  if (!at || !isDir(at) || !TREE_RE.test(String(name || ''))) return { ok: false, code: 'bad-request', message: 'Bad worktree.' };
  const list = await treeList(at);
  if (!list?.length) return treeError('Git couldn’t read this folder’s repository. Run `git status` there to see why.');
  const top = list[0].path, path = treePathOf(top, name), branch = `worktree-${name}`;
  const t = list.slice(1).find(x => resolve(x.path) === resolve(path));
  if (!t || !isDir(path)) return isDir(path) ? treeError(`${path} isn’t a worktree of this repository, so it stays.`) : { ok: true, branch };
  const pid = +(/^claude session .*\(pid (\d+)/.exec(t.locked)?.[1] || 0);
  if (t.locked && !pid) return treeError(`The worktree is locked (${cut1(t.locked, 120)}), so it stays.`);
  if (pid && alive(pid)) return { ok: false, code: 'busy', message: 'A Claude Code session is using this worktree. End it first.' };
  const st = await git(['status', '--porcelain', '-z', '--untracked-files=all'], path, TREE_TIMEOUT_MS);
  if (st.code !== 0) return treeError(`Git couldn’t check the worktree, so it stays: ${cut1(st.err, 200)}`);
  // Links Claude Code made to folders of the main checkout (worktree.symlinkDirectories) aren't work.
  const links = [], work = [];
  for (const x of st.out.split('\0').filter(Boolean)) {
    const p = join(path, x.slice(3));
    let own = false;
    try { own = x.startsWith('?? ') && lstatSync(p).isSymbolicLink() && resolve(dirname(p), readlinkSync(p)) === join(top, x.slice(3)); } catch {}
    (own ? links : work).push(p);
  }
  if (work.length) return treeError(`The worktree has uncommitted changes, so it stays. They are in ${path}`);
  if (t.detached) {
    const on = await git(['for-each-ref', '--contains', 'HEAD', '--count=1', 'refs/heads', 'refs/remotes'], path, 60000);
    if (on.code !== 0 || !on.out.trim()) return treeError(`The worktree has commits that are on no branch, so it stays. They are in ${path}`);
  }
  for (const l of links) unlinkSync(l);
  if (t.locked) await git(['worktree', 'unlock', path], top, 20000);
  const rm = await git(['worktree', 'remove', path], top, TREE_TIMEOUT_MS);
  return rm.code === 0 ? { ok: true, branch: t.branch.replace(/^refs\/heads\//, '') || branch } : treeError(`Git couldn’t remove the worktree: ${cut1(rm.err || rm.out, 300)}`);
}

/* ---------- Cloud agents ---------- */
// A cloud agent is a Claude Code session at claude.ai/code. `claude --cloud "<prompt>"` starts it from what its folder has
// checked out, so it runs in an empty git worktree set to the newest commit of the branch: no files are copied, and the
// person's own checkout isn't touched. It refuses to run without a terminal, so it gets one from `script`.
// `claude -p --cloud <session>` sends a follow-up. Neither says what the agent answers: the person reads that at claude.ai/code.

const CLOUD_TIMEOUT_MS = Number(process.env.TABDESK_CLOUD_TIMEOUT_MS) || 90000;
const CLOUD_URL_RE = /https:\/\/claude\.ai\/code\/((?:session|cse)_[A-Za-z0-9]+)/;
const cloudError = (message, code = 'cloud') => ({ ok: false, code, message });
const noColors = s => String(s).replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-9;?<>=]*[ -\/]*[@-~]|\x1b[()][A-Z0-9]|\x1b[=>78]/g, '').replace(/\r/g, '');
const oneBranch = b => `+refs/heads/${b}:refs/remotes/origin/${b}`;

/** The branches on GitHub, newest first as far as this clone knows, and what the card's worktree has that GitHub hasn't. */
export async function cloudBranches(folder, tree = '') {
  const at = expandFolder(folder);
  if (!at || !isDir(at)) return { ok: false, code: 'folder', message: `The folder ${at || folder} doesn’t exist on this computer.` };
  const list = await treeList(at);
  if (!list?.length) return cloudError('An agent in the cloud needs a git repository. This folder isn’t one.');
  const top = list[0].path;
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
  // The card's worktree: which of GitHub's branches it is on, and what is only here.
  let card = null;
  const t = TREE_RE.test(String(tree)) && list.slice(1).find(x => resolve(x.path) === resolve(treePathOf(top, tree)));
  if (t && isDir(t.path)) {
    const up = await git(['rev-parse', '--abbrev-ref', '@{upstream}'], t.path, 20000), own = t.branch.replace(/^refs\/heads\//, '');
    const ahead = await git(['rev-list', '--count', 'HEAD', '--not', '--remotes=origin'], t.path, 30000), st = await git(['status', '--porcelain'], t.path, 60000);
    const upstream = up.code === 0 ? up.out.trim().replace(/^origin\//, '') : '';
    card = { own, branch: [own, upstream].find(b => b && b !== def && has.has(b)) || '', ahead: ahead.code === 0 ? +ahead.out.trim() || 0 : 0, dirty: st.code === 0 && !!st.out.trim() };
  }
  return { ok: true, repo, def, branches: [...new Set([def, ...dated, ...there])].filter(Boolean).slice(0, 1000), card };
}

/** Push what the card's worktree has to a branch on GitHub, because the person asked. Never forced, never to the default branch. */
export async function cloudPush(folder, tree, branch) {
  const info = await cloudBranches(folder, tree);
  if (!info.ok) return info;
  if (!info.card) return cloudError('This card has no worktree to push.');
  if (!BRANCH_OK(branch) || branch === info.def || /^(main|master)$/.test(branch)) return cloudError('Commits go to a branch of their own, not to the main one.');
  const top = (await treeList(expandFolder(folder)))[0].path;
  const p = await git(['push', 'origin', `HEAD:refs/heads/${branch}`], treePathOf(top, tree), 120000);
  return p.code === 0 ? { ok: true, branch } : cloudError(`Git couldn’t push to ${branch}: ${cut1(p.err || p.out, 300)}`);
}

/** What a cloud agent may do with its work. to: the branch it pushes to; pr: that is a pull request's. */
function cloudRules({ to, pr, base, level }) {
  if (level === 'read') return 'Only look: read, search and run what changes nothing. Don’t commit or push. If the person wants a change, say what you would do.';
  return [`Commit your work and push it to the branch ${to}, and to no other: git push origin HEAD:refs/heads/${to}. This replaces any other branch you were told to use. Push before you finish, since what isn’t pushed is lost.`,
    pr ? 'That updates the pull request.' : `When there is something to review and ${to} has no pull request yet, open a draft one into ${base}.`,
    'Never push to main or master, never force-push, and never merge.'].join('\n');
}
/** Where a cloud agent works, at the end of its instructions. */
export const cloudWhere = c => `# Where you work\nYou work in the cloud, in a fresh clone of ${c.repo} that starts from the newest commit of the branch ${c.branch}. Files, programs and sign-ins of the person’s own computer aren’t here. The person reads your answers at claude.ai/code.\n${cloudRules(c)}`;

/** Run a command in a terminal of its own and return what it printed. stop(text): kill it early. */
function inTerminal(command, { cwd, env, timeout, stop }) {
  return new Promise(done => {
    const sh = `stty cols 500 rows 50 2>/dev/null; ${command}`;
    const args = process.platform === 'darwin' ? ['-q', '/dev/null', '/bin/sh', '-c', sh] : ['-qec', sh, '/dev/null'];
    // No pipe for stdin: macOS's script wants a terminal or a file there.
    const child = spawn('script', args, { cwd, env: { ...childEnv(), TERM: 'xterm-256color', SHELL: '/bin/sh', ...env }, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let out = '', timedOut = false, ended = false;
    const kill = () => { killTree(child); setTimeout(() => { if (!ended) killTree(child, 'SIGKILL'); }, 3000).unref(); };
    const timer = setTimeout(() => { timedOut = true; kill(); }, timeout);
    const add = d => { if (out.length < 512 * 1024) out += d; if (stop(noColors(out))) kill(); };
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
  if (WIN) return cloudError('Starting agents in the cloud works on macOS and Linux for now. In Settings › Agents, let this one run on this computer.');
  const model = String(r.model || 'sonnet').trim(), task = String(r.task || '').trim(), effort = EFFORTS.includes(r.effort) ? r.effort : DEFAULT_EFFORT, level = AGENT_LEVELS.includes(r.level) ? r.level : 'edit';
  if (!MODEL_RE.test(model)) return { ok: false, code: 'model', message: 'That model name isn’t valid. Try “sonnet”.' };
  if (!task) return { ok: false, code: 'bad-request', message: 'Write a task for the agent.' };
  if (!BRANCH_OK(r.branch) || !BRANCH_OK(r.push) || /^(main|master)$/.test(r.push)) return { ok: false, code: 'bad-request', message: 'That branch name can’t be used.' };
  const folder = expandFolder(r.folder);
  const claude = findClaude();
  if (!claude) return { ok: false, ...NO_CLI };
  const dir = runDir(r.id);
  if (existsSync(dir)) return { ok: false, code: 'bad-request', message: 'That run already exists.' };
  const info = await cloudBranches(folder);
  if (!info.ok) return info;
  if (r.push === info.def) return cloudError(`An agent can’t push to ${info.def}.`);
  if (!info.branches.includes(r.branch)) return cloudError(`The branch ${r.branch} isn’t in ${info.repo} on GitHub. If it’s a fork’s, or was never pushed, pick another branch or an agent that runs on this computer.`);
  const place = { repo: info.repo, branch: r.branch, to: r.push, pr: !!r.pr, base: info.def };
  const text = [String(r.system || '').trim(), cloudWhere({ ...place, level }), `# The task\n${task}`].filter(Boolean).join('\n\n');
  if (text.length > MAX_TASK) return { ok: false, code: 'bad-request', message: 'The task and instructions are too long.' };

  const top = (await treeList(folder))[0].path;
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
    const idx = await run('/bin/sh', ['-c', 'git read-tree HEAD && git ls-files -z | git update-index -z --skip-worktree --stdin'], { cwd: at, timeout: 60000 });
    if (idx.code !== 0) return fail(cloudError(`Git couldn’t get ${r.branch} ready: ${cut1(idx.err, 300)}`));
    writeFileSync(join(dir, 'prompt.txt'), text, 'utf8');
    res = await inTerminal('exec "$TABDESK_BIN" --model "$TABDESK_MODEL" --effort "$TABDESK_EFFORT" --name "$TABDESK_NAME" --cloud "$(cat "$TABDESK_PROMPT")"', {
      cwd: at, timeout: CLOUD_TIMEOUT_MS, stop: t => !CLOUD_URL_RE.test(t) && (TRUST_RE.test(t) || SIGNIN_RE.test(t)),
      env: { TABDESK_BIN: claude, TABDESK_MODEL: model, TABDESK_EFFORT: effort, TABDESK_NAME: cut1(`${r.name || 'Agent'} · ${r.group || info.repo}`, 80), TABDESK_PROMPT: join(dir, 'prompt.txt'), CCR_FORCE_BUNDLE: '' },
    });
  } finally { await git(['worktree', 'remove', '--force', at], top, 60000); }
  const url = CLOUD_URL_RE.exec(res.out);
  if (!url) {
    if (res.error) return fail(cloudError(res.error.code === 'ENOENT' ? 'Starting in the cloud needs the `script` command, which this computer doesn’t have.' : `Claude Code didn’t start: ${res.error.message}`));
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
  const now = Date.now();
  const st = agentState(rec, { model, status: 'cloud', cloud, endedAt: now, answered: 1, answers: [{ n: 1, at: now, startedAt: now, cloud: 'started', count: 0, steps: [], level,
    text: `Started in the cloud from the branch \`${cloud.branch}\`${cloud.push ? `, pushes to \`${cloud.push}\`` : ''}: ${cloud.url}` }] });
  writeJson(join(dir, 'state.json'), st);
  return { ok: true, run: st };
}

/** Send a follow-up to a cloud agent's session. level: what it may do from now on; it's told when that changes. */
async function cloudSay(dir, rec, st, said, level) {
  const turned = (level === 'read') !== (rec.level === 'read');
  const text = turned ? `${said}\n\n(What you may do changed. From now on:\n${cloudRules({ ...rec.cloud, level })})` : said;
  const claude = findClaude();
  if (!claude) return { ok: false, ...NO_CLI };
  const r = await run(claude, ['-p', '--cloud', rec.cloud.id, '--output-format', 'json'], { input: text, timeout: 60000, cwd: workDir() });
  let j = null;
  try { j = JSON.parse(r.out.trim().split('\n').at(-1)); } catch {}
  if (!j?.ok) {
    const why = String(j?.error || r.err || r.out || r.error?.message || (r.timedOut ? 'it took too long' : ''));
    if (/archived|not found/i.test(why)) return { ok: false, code: 'gone', message: 'Its cloud session is archived or gone.' };
    return /not logged in|sign in|\b401\b/i.test(why) ? { ok: false, ...classify('not logged in') } : cloudError(`The message didn’t reach the cloud session: ${cut1(why, 300)}`);
  }
  const cloud = { ...rec.cloud, push: level === 'read' ? '' : rec.cloud.to };
  if (level !== rec.level) writeJson(join(dir, 'run.json'), { ...rec, level, cloud });
  const now = Date.now(), n = (st.answered || 0) + 1;
  const out = { ...st, level, cloud, updatedAt: now, endedAt: now, answered: n, answers: [...(st.answers || []), { n, at: now, startedAt: now, cloud: 'sent', count: 0, steps: [], level, text: `Got the message in the cloud: ${rec.cloud.url}` }].slice(-MAX_ANSWERS) };
  writeJson(join(dir, 'state.json'), out);
  return { ok: true, run: out };
}

/** Bring what a cloud agent pushed into the card's worktree before a local agent goes on there. Only when nothing there is in the way. Returns 'yes' when it's in. */
async function cloudWorkIn({ cloudBranch, tree, treePath }) {
  if (!cloudBranch || !tree || !isDir(treePath)) return '';
  if ((await git(['fetch', '--no-tags', 'origin', oneBranch(cloudBranch)], treePath, 60000)).code !== 0) return '';
  const ref = `refs/remotes/origin/${cloudBranch}`;
  if ((await git(['merge-base', '--is-ancestor', ref, 'HEAD'], treePath, 20000)).code === 0) return 'yes';
  const st = await git(['status', '--porcelain'], treePath, 60000);
  if (st.code !== 0 || st.out.trim()) return '';
  return (await git(['merge', '--ff-only', ref], treePath, 60000)).code === 0 ? 'yes' : '';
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
 * asks (Tab Desk can show its permission questions), allow (the rules the person always allows),
 * tree: { name, pr } for the card's worktree (treePlan), or '' to work right in the folder }.
 * Writes the run's files and starts the runner. Replies { ok, run: state }.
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
  const claude = findClaude();
  if (!claude) return { ok: false, ...NO_CLI };
  const dir = runDir(r.id);
  if (existsSync(dir)) return { ok: false, code: 'bad-request', message: 'That run already exists.' };
  const { ok, ...plan } = r.tree ? await treePlan(folder, r.tree, claude) : { ok: true, ...(r.tree === '' ? { tree: '' } : {}) };
  if (!ok) return { ok, ...plan };
  mkdirSync(dir, { recursive: true });

  const cwd = folder;
  const prBranch = BRANCH_OK(r.branch) ? r.branch : '';
  const others = Array.isArray(r.others) ? r.others.map(String) : [];
  const sessionId = randomUUID();
  const minutes = Math.min(24 * 60, Math.max(1, Math.round(+r.minutes || 60)));
  const usd = Math.min(1000, Math.max(0, +r.usd || 0));
  const effort = EFFORTS.includes(r.effort) ? r.effort : DEFAULT_EFFORT;
  const rec = { id: r.id, folder, cwd, prBranch, model, effort, level, minutes, usd, name: String(r.name || 'Agent').slice(0, 60), sessionId, createdAt: Date.now(), system: String(r.system || ''), others, asks: !!r.asks, allow: cleanRules(r.allow), ...plan, cloudBranch: BRANCH_OK(r.cloudBranch) ? r.cloudBranch : '' };
  rec.cloudIn = await cloudWorkIn(rec);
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
  if (rec?.cloud) return cloudSay(dir, rec, st, t, AGENT_LEVELS.includes(msg.level) ? msg.level : rec.level);
  if (!rec || !UUID_RE.test(String(st.sessionId || rec.sessionId))) return { ok: false, code: 'gone', message: 'This run can’t be continued.' };
  if (!isDir(rec.cwd)) return { ok: false, code: 'folder', message: `Its folder ${rec.cwd} is gone, so it can’t continue.` };
  // Without its worktree Claude Code would go on in the person's own folder.
  if (rec.tree && (st.treeFailed || (!LIVE.has(st.status) && !isDir(rec.treePath)))) return { ok: false, code: 'gone', message: st.treeFailed ? 'Its worktree was never made, so this run can’t be continued.' : 'Its worktree was removed, so this run can’t be continued.' };
  const level = AGENT_LEVELS.includes(msg.level) ? msg.level : rec.level;
  if (LIVE.has(st.status) && level !== rec.level) return { ok: false, code: 'busy', message: 'What an agent may do can only change between two answers. Wait for this one.' };
  const model = String(msg.model || rec.model).trim();
  if (!MODEL_RE.test(model)) return { ok: false, code: 'model', message: 'That model name isn’t valid. Try “sonnet”.' };
  if (LIVE.has(st.status) && model !== rec.model) return { ok: false, code: 'busy', message: 'An agent’s model can only change between two answers. Wait for this one.' };
  const file = join(dir, 'inbox', `${Date.now()}-${String(said++).padStart(4, '0')}-${process.pid}.json`);
  mkdirSync(join(dir, 'inbox'), { recursive: true });
  writeJson(file, { id: String(msg.id || '').slice(0, 60), ...saveFiles(dir, t, msg.files) });
  // The runner takes it within a moment. When the run ends right now instead, its session is continued below.
  for (const end = Date.now() + 3000; LIVE.has(st.status) && existsSync(file) && Date.now() < end;) { await new Promise(r => setTimeout(r, 100)); st = readState(id) || st; }
  if (LIVE.has(st.status) || !existsSync(file)) return { ok: true, run: readState(id) || st, joined: true };
  // One start at a time: a second message sent this very moment is in the inbox, so the first one's start takes it along.
  const lock = join(dir, 'continue.lock');
  try { if (Date.now() - statSync(lock).mtimeMs > 10000) rmSync(lock, { recursive: true, force: true }); } catch {}
  try { mkdirSync(lock); } catch { return { ok: true, run: st, joined: true }; }
  try { rmSync(join(dir, 'stop'), { force: true }); } catch {}
  const cloudBranch = BRANCH_OK(msg.cloudBranch) ? msg.cloudBranch : '', cloudIn = await cloudWorkIn({ ...rec, cloudBranch });
  writeRun(dir, { ...rec, cloudBranch, cloudIn, level, model, asks: msg.asks === undefined ? !!rec.asks : !!msg.asks, allow: msg.allow ? cleanRules(msg.allow) : rec.allow, others: Array.isArray(msg.others) ? msg.others.map(String) : rec.others });
  const now = Date.now();
  const next = { ...st, status: 'starting', now: '', error: '', question: '', final: undefined, asks: [], level, endedAt: 0, updatedAt: now, turnAt: now, costBefore: st.costUsd || 0, turnsBefore: st.turns || 0,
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
    const allow = rec.asks ? cleanRules(rec.allow) : [], keep = !resume && rec.treeKeep, settingsFile = allow.length || keep ? join(dir, 'settings.json') : '';
    if (settingsFile) writeJson(settingsFile, { ...(allow.length ? { permissions: { allow } } : {}), ...(keep ? { worktree: { baseRef: 'head' } } : {}) });
    let entered = false, letNext = () => {};
    if (rec.tree && !resume) {
      st = { ...st, now: 'Making the worktree…' }; save(true);
      letNext = await treeLock(dir, rec.treePath, () => stopped || (existsSync(join(dir, 'stop')) && (stop('Stopped by you.'), true)));
      if (stopped) { letNext(); return; }
    }
    const args = agentArgs({ model: rec.model, effort: rec.effort, sessionId: st.sessionId || rec.sessionId, resume, systemFile: join(dir, 'system.txt'), budget: rec.usd, name: `Tab Desk · ${rec.name}`, level: rec.level, asks: !!rec.asks, settingsFile, tree: rec.treeRef });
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
      if (ev?.type === 'system' && ev.subtype === 'init' && !entered) {
        entered = true; letNext();
        if (rec.tree && !samePath(ev.cwd, rec.treePath)) stop('Claude Code didn’t go into this card’s worktree, so it was stopped.');
      }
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
    clearInterval(poll); clearTimeout(closing); letNext();
    if (rec.tree && !resume && !entered) st = { ...st, treeFailed: true };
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
