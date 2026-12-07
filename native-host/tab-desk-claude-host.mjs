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
// Responses: { id, ok: true, version, claude: { path, version }, gh: { path, version } | null }  (ping)
//            { id, ok: true, data }                                        (gh: what `gh … --json` printed, trimmed)
//            { id, ok: true, text, model, usage }                          (prompt)
//              usage: { input, output, cacheRead, cacheWrite, costUsd, ms } as Claude Code reports them
//            { id, ok: false, code, message }   code: no-cli | auth | model | rate | timeout | bad-request | other
//                                               gh: no-gh | gh-auth | gh-not-found
//
// No dependencies beyond Node.js 18+.

import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, rmSync, statSync, realpathSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, dirname, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

export const VERSION = '1.4.0';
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
      join(env.ProgramFiles || 'C:\\Program Files', 'GitHub CLI')]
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
  return { ok: true, version: VERSION, claude: { path: claude, version: r.out.trim().split('\n')[0] }, gh };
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
    else res = { ok: false, code: 'bad-request', message: `Unknown request “${String(msg.type).slice(0, 40)}”.` };
  } catch (e) {
    res = { ok: false, code: 'other', message: `The helper failed: ${e?.message || e}` };
  }
  return id === undefined ? res : { id, ...res };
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
if (isMain) main();
