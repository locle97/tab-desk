#!/usr/bin/env node
// Tab Desk's Claude Code helper: a Chrome native messaging host.
//
// Chrome starts this script when Tab Desk asks for it and talks to it over stdin/stdout (each message
// is a 4-byte little-endian length followed by UTF-8 JSON). For each prompt it runs the Claude Code
// CLI once, non-interactively (`claude -p`), with the user's existing Claude Code sign-in, and sends
// back the answer. It never reads Claude Code's credentials; it only runs the `claude` command.
//
// Requests:  { id, type: 'ping' }
//            { id, type: 'prompt', model, system, user }
//            { id, type: 'gh', kind: 'pr', repo: 'owner/name', number }   (a pull request, through the GitHub CLI)
//            { id, type: 'gh', kind: 'run', repo: 'owner/name', run }     (an Actions run, with the failed log's tail)
//            { id, type: 'secret', op: 'status' }                         (is the OS keychain usable here?)
//            { id, type: 'secret', op: 'set', name, value }               (save an API key in the OS keychain)
//            { id, type: 'secret', op: 'delete', name }
//            { id, type: 'api', service, url, method, headers, body }     (call an AI API with the saved key)
// Responses: { id, ok: true, version, claude: { path, version }, gh: { path, version } | null }  (ping)
//            { id, ok: true, data }                                        (gh: what `gh … --json` printed, trimmed)
//            { id, ok: true, text, model, usage }                          (prompt)
//              usage: { input, output, cacheRead, cacheWrite, costUsd, ms } as Claude Code reports them
//            { id, ok: false, code, message }   code: no-cli | auth | model | rate | timeout | bad-request | other
//                                               gh: no-gh | gh-auth | gh-not-found
//            { id, ok: true, backend, names: [...] }                       (secret status: names = keys saved)
//            { id, ok: true }                                              (secret set / delete)
//            { id, part: 'head', status, headers }, { id, part: 'data', text } …, { id, ok: true, part: 'end' }  (api)
//                                               secret / api: no-keychain | no-key | keychain | bad-request | network
//
// API keys never go back to Tab Desk: there is no request that reads one. The helper only adds a key to a
// request for that key's own API (Gemini, Claude, Jev), so the extension never holds it.
//
// No dependencies beyond Node.js 18+.

import { spawn } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync, rmSync, statSync, realpathSync } from 'node:fs';
import { tmpdir, homedir } from 'node:os';
import { join, dirname, delimiter } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

export const VERSION = '1.2.0';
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

/** The `claude -p` arguments for one prompt. No tools, no MCP servers, no saved session, low effort: just an answer. */
export function claudeArgs({ model, systemFile }) {
  // --effort low: less thinking, so faster and cheaper; plenty for one sentence. (Thinking can't be turned off from the CLI.)
  return ['-p', '--model', model, '--effort', 'low', '--output-format', 'json', '--tools', '', '--strict-mcp-config', '--no-session-persistence',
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
const GH_TIMEOUT_MS = 40000;
export const PR_FIELDS = ['number', 'title', 'url', 'state', 'isDraft', 'author', 'baseRefName', 'headRefName', 'mergeable', 'mergeStateStatus',
  'reviewDecision', 'reviewRequests', 'latestReviews', 'statusCheckRollup', 'comments', 'labels', 'mergedAt', 'mergedBy', 'closedAt', 'updatedAt',
  'autoMergeRequest', 'additions', 'deletions', 'changedFiles'];
export const RUN_FIELDS = ['databaseId', 'number', 'attempt', 'name', 'workflowName', 'displayTitle', 'event', 'headBranch', 'headSha', 'status',
  'conclusion', 'createdAt', 'updatedAt', 'url', 'jobs'];
const NO_GH = { code: 'no-gh', message: 'The helper can’t find the GitHub CLI (the `gh` command). Install it from cli.github.com and run `gh auth login`.' };

/** The gh arguments for one request, or null when the request isn't one we run. */
export function ghArgs(msg) {
  const repo = String(msg?.repo || '');
  if (!REPO_RE.test(repo) || repo.includes('..')) return null;
  if (msg.kind === 'pr' && /^\d{1,10}$/.test(String(msg.number))) return ['pr', 'view', String(msg.number), '-R', repo, '--json', PR_FIELDS.join(',')];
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
    const r = await run(claude, claudeArgs({ model, systemFile }), { input: user, cwd });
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

/* ---------- API keys in the OS keychain ---------- */
// macOS Keychain (the `security` tool), Windows Credential Manager (through PowerShell) or the Secret
// Service on Linux (`secret-tool`, GNOME Keyring or KWallet). A key goes in on stdin, never on a command
// line, where other programs could see it.

export const KEY_NAMES = ['gemini', 'claude', 'jev'];
const KEY_RE = /^[\x21-\x7e]{8,400}$/;          // printable ASCII without spaces: every API key we know
const SAFE_KEY_RE = /^[^"\\]+$/;                // and nothing that would need escaping in `security -i`
const KC_SERVICE = 'Tab Desk';                  // macOS service, Windows target prefix
const SS_SERVICE = 'tab-desk';                  // Secret Service attribute
const KC_TIMEOUT_MS = 60000;                    // the keychain may ask you to unlock it first
const KEY_LABEL = { gemini: 'Gemini', claude: 'Claude', jev: 'Jev' };
export const BACKENDS = { mac: 'macOS Keychain', win: 'Windows Credential Manager', linux: 'your system keyring (Secret Service)', file: 'a test keychain file' };

/** Which keychain this computer has. TABDESK_KEYCHAIN_FILE (tests only) uses a plain file instead. */
export function keychainKind(platform = process.platform, env = process.env) {
  if (env.TABDESK_KEYCHAIN_FILE) return 'file';
  return platform === 'darwin' ? 'mac' : platform === 'win32' ? 'win' : platform === 'linux' ? 'linux' : null;
}

export const validKeyName = n => KEY_NAMES.includes(n);
export const validKeyValue = v => typeof v === 'string' && KEY_RE.test(v) && SAFE_KEY_RE.test(v);

const SECURITY = '/usr/bin/security';
const q = s => `"${s}"`; // only for checked names and values (no quotes, backslashes or spaces)

/** The commands `security -i` reads from stdin to save a key (updating it if it's there). */
export function macSetScript(name, value) {
  return `add-generic-password -U -s ${q(KC_SERVICE)} -a ${q(name)} -l ${q(`Tab Desk ${KEY_LABEL[name]} API key`)} -w ${q(value)}\n`;
}

const powershell = () => join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

/** A PowerShell script for Credential Manager: op is set (secret on stdin), get, delete or list. Prints base64 of what it read. */
export function winScript(op, name) {
  const target = name ? `${KC_SERVICE}/${name}` : '';
  return `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class TabDeskCred {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;
    public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredWriteW(ref CREDENTIAL c, int flags);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredReadW(string target, int type, int flags, out IntPtr c);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool CredDeleteW(string target, int type, int flags);
  [DllImport("advapi32.dll")] static extern void CredFree(IntPtr p);
  public static void Write(string target, string secret) {
    byte[] b = System.Text.Encoding.UTF8.GetBytes(secret);
    CREDENTIAL c = new CREDENTIAL();
    c.Type = 1; c.TargetName = target; c.Persist = 2; c.UserName = "Tab Desk"; c.CredentialBlobSize = b.Length;
    c.CredentialBlob = Marshal.AllocHGlobal(b.Length);
    try {
      Marshal.Copy(b, 0, c.CredentialBlob, b.Length);
      if (!CredWriteW(ref c, 0)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    } finally { Marshal.FreeHGlobal(c.CredentialBlob); }
  }
  public static string Read(string target) {
    IntPtr p;
    if (!CredReadW(target, 1, 0, out p)) {
      int e = Marshal.GetLastWin32Error();
      if (e == 1168) return null;
      throw new System.ComponentModel.Win32Exception(e);
    }
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      byte[] b = new byte[c.CredentialBlobSize];
      Marshal.Copy(c.CredentialBlob, b, 0, b.Length);
      return System.Text.Encoding.UTF8.GetString(b);
    } finally { CredFree(p); }
  }
  public static void Delete(string target) {
    if (!CredDeleteW(target, 1, 0)) { int e = Marshal.GetLastWin32Error(); if (e != 1168) throw new System.ComponentModel.Win32Exception(e); }
  }
}
'@
$op = '${op}'
$target = '${target}'
if ($op -eq 'set') { [TabDeskCred]::Write($target, [Console]::In.ReadToEnd()); 'OK' }
elseif ($op -eq 'delete') { [TabDeskCred]::Delete($target); 'OK' }
elseif ($op -eq 'get') { $v = [TabDeskCred]::Read($target); if ($v -eq $null) { 'NONE' } else { [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($v)) } }
else { foreach ($n in @(${KEY_NAMES.map(n => `'${n}'`).join(', ')})) { if ($null -ne [TabDeskCred]::Read('${KC_SERVICE}/' + $n)) { $n } } }
`;
}

function runPowershell(op, name, input = '') {
  const encoded = Buffer.from(winScript(op, name), 'utf16le').toString('base64');
  return run(powershell(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded], { input, timeout: KC_TIMEOUT_MS, cwd: workDir() });
}

const secretTool = () => findCommand('secret-tool', [process.env.TABDESK_SECRET_TOOL], process.env);
const ssAttrs = name => ['service', SS_SERVICE, 'account', name];

function readKeyFile() {
  try { return JSON.parse(readFileSync(process.env.TABDESK_KEYCHAIN_FILE, 'utf8')) || {}; } catch { return {}; }
}
function writeKeyFile(d) { writeFileSync(process.env.TABDESK_KEYCHAIN_FILE, JSON.stringify(d), { mode: 0o600 }); }

class KeychainError extends Error {}
const kcFail = (r, what) => {
  if (r.error) throw new KeychainError(`couldn’t start ${what} (${r.error.code || r.error.message})`);
  if (r.timedOut) throw new KeychainError(`${what} didn’t answer in time (is the keychain waiting to be unlocked?)`);
  throw new KeychainError(`${what}: ${String(r.err || r.out || `exit ${r.code}`).replace(/\s+/g, ' ').trim().slice(0, 300)}`);
};

/** Is the keychain usable here? Returns null when it is, or why not. */
async function keychainProblem(kind) {
  if (!kind) return 'This computer has no keychain the helper knows.';
  if (kind === 'mac' && !isFile(SECURITY)) return 'macOS’s `security` tool is missing.';
  if (kind === 'win' && !isFile(powershell())) return 'Windows PowerShell is missing.';
  if (kind === 'linux') {
    const st = secretTool();
    if (!st) return 'The helper needs `secret-tool` to use your keyring. Install it (on Debian or Ubuntu: sudo apt install libsecret-tools; on Fedora: sudo dnf install libsecret), then try again.';
    const r = await run(st, ['lookup', ...ssAttrs('probe')], { timeout: KC_TIMEOUT_MS, cwd: workDir() });
    if (r.error || r.timedOut || (r.code !== 0 && String(r.err).trim())) return `Your keyring didn’t answer: ${String(r.err || r.error?.message || 'timed out').replace(/\s+/g, ' ').trim().slice(0, 200)}`;
  }
  return null;
}

export async function secretGet(name, kind = keychainKind()) {
  if (kind === 'file') return readKeyFile()[name] ?? null;
  if (kind === 'mac') {
    const r = await run(SECURITY, ['find-generic-password', '-s', KC_SERVICE, '-a', name, '-w'], { timeout: KC_TIMEOUT_MS, cwd: workDir() });
    if (r.code === 0) return r.out.replace(/\r?\n$/, '');
    if (r.code === 44) return null;
    return kcFail(r, 'macOS Keychain');
  }
  if (kind === 'linux') {
    const st = secretTool();
    if (!st) throw new KeychainError('secret-tool is missing');
    const r = await run(st, ['lookup', ...ssAttrs(name)], { timeout: KC_TIMEOUT_MS, cwd: workDir() });
    if (r.code === 0 && r.out) return r.out.replace(/\r?\n$/, '');
    if (r.code === 0 || (r.code === 1 && !String(r.err).trim())) return null;
    return kcFail(r, 'secret-tool');
  }
  if (kind === 'win') {
    const r = await runPowershell('get', name);
    if (r.code !== 0) return kcFail(r, 'Credential Manager');
    const out = r.out.trim();
    return out === 'NONE' ? null : Buffer.from(out, 'base64').toString('utf8');
  }
  throw new KeychainError('no keychain');
}

export async function secretSet(name, value, kind = keychainKind()) {
  if (kind === 'file') { writeKeyFile({ ...readKeyFile(), [name]: value }); return; }
  let r;
  if (kind === 'mac') r = await run(SECURITY, ['-i'], { input: macSetScript(name, value), timeout: KC_TIMEOUT_MS, cwd: workDir() });
  else if (kind === 'linux') {
    const st = secretTool();
    if (!st) throw new KeychainError('secret-tool is missing');
    r = await run(st, ['store', '--label', `Tab Desk ${KEY_LABEL[name]} API key`, ...ssAttrs(name)], { input: value, timeout: KC_TIMEOUT_MS, cwd: workDir() });
  } else if (kind === 'win') r = await runPowershell('set', name, value);
  else throw new KeychainError('no keychain');
  if (r.error || r.timedOut || r.code !== 0) kcFail(r, BACKENDS[kind]);
  // `security -i` exits 0 even when a command fails, so check that the key reads back.
  if ((await secretGet(name, kind)) !== value) kcFail({ ...r, err: r.err || 'the key didn’t read back after saving' }, BACKENDS[kind]);
}

export async function secretDelete(name, kind = keychainKind()) {
  if (kind === 'file') { const d = readKeyFile(); delete d[name]; writeKeyFile(d); return; }
  let r;
  if (kind === 'mac') {
    r = await run(SECURITY, ['delete-generic-password', '-s', KC_SERVICE, '-a', name], { timeout: KC_TIMEOUT_MS, cwd: workDir() });
    if (r.code === 44) return;
  } else if (kind === 'linux') {
    const st = secretTool();
    if (!st) throw new KeychainError('secret-tool is missing');
    r = await run(st, ['clear', ...ssAttrs(name)], { timeout: KC_TIMEOUT_MS, cwd: workDir() });
    if (r.code === 1 && !String(r.err).trim()) return;
  } else if (kind === 'win') r = await runPowershell('delete', name);
  else throw new KeychainError('no keychain');
  if (r.error || r.timedOut || r.code !== 0) kcFail(r, BACKENDS[kind]);
}

async function secretNames(kind) {
  if (kind === 'win') {
    const r = await runPowershell('list');
    if (r.code !== 0) return kcFail(r, 'Credential Manager');
    return r.out.split(/\r?\n/).map(s => s.trim()).filter(validKeyName);
  }
  const out = [];
  for (const n of KEY_NAMES) if (await secretGet(n, kind)) out.push(n);
  return out;
}

async function secretRequest(msg) {
  const kind = keychainKind();
  const problem = await keychainProblem(kind);
  if (problem) return { ok: false, code: 'no-keychain', message: problem };
  const backend = BACKENDS[kind];
  try {
    if (msg.op === 'status') return { ok: true, backend, names: await secretNames(kind) };
    if (!validKeyName(msg.name)) return { ok: false, code: 'bad-request', message: 'That isn’t a key Tab Desk keeps.' };
    if (msg.op === 'delete') { await secretDelete(msg.name, kind); return { ok: true, backend }; }
    if (msg.op === 'set') {
      if (!validKeyValue(msg.value)) return { ok: false, code: 'bad-request', message: 'That doesn’t look like an API key (letters, digits and punctuation, no spaces).' };
      await secretSet(msg.name, msg.value, kind);
      return { ok: true, backend };
    }
    return { ok: false, code: 'bad-request', message: 'Unknown key request.' };
  } catch (e) {
    return { ok: false, code: 'keychain', message: `${backend} refused: ${e.message}` };
  }
}

/* ---------- AI API calls with a key from the keychain ---------- */
// Only to the API the key is for, with a few plain headers from the request; the helper adds the key.

export const APIS = {
  gemini: { origin: 'https://generativelanguage.googleapis.com', name: 'Gemini', auth: k => ({ 'x-goog-api-key': k }) },
  claude: { origin: 'https://api.anthropic.com', name: 'Claude', auth: k => ({ 'x-api-key': k }) },
  jev: { origin: 'https://api.typesafe.ai', name: 'Jev (api.typesafe.ai)', auth: k => ({ authorization: `Bearer ${k}` }) },
};
const PASS_HEADERS = ['content-type', 'accept', 'anthropic-version', 'anthropic-beta'];
const MAX_API_BODY = 4 * 1024 * 1024;
const MAX_API_REPLY = 16 * 1024 * 1024;
const API_PART = 128 * 1024;                  // characters per message: well under Chrome's 1 MB, even escaped
const API_TIMEOUT_MS = Number(process.env.TABDESK_API_TIMEOUT_MS) || 180000;
const aborts = new Set();

/**
 * The request to send, or null when it isn't one we send: a known service, an https address on that
 * service's own host, GET or POST, and only plain headers (never one that carries a key).
 * TABDESK_API_ORIGIN (tests only) sends it to another origin, same path.
 */
export function apiTarget(msg, env = process.env) {
  const api = APIS[msg?.service];
  if (!api) return null;
  let u;
  try { u = new URL(String(msg.url || '')); } catch { return null; }
  if (u.origin !== api.origin || u.username || u.password) return null;
  const method = String(msg.method || 'GET').toUpperCase();
  if (!['GET', 'POST'].includes(method)) return null;
  const body = method === 'POST' ? String(msg.body ?? '') : undefined;
  if (body && body.length > MAX_API_BODY) return null;
  const headers = {};
  for (const [k, v] of Object.entries(msg.headers || {})) {
    if (PASS_HEADERS.includes(k.toLowerCase()) && typeof v === 'string' && v.length < 200 && !/[\r\n]/.test(v)) headers[k.toLowerCase()] = v;
  }
  const url = env.TABDESK_API_ORIGIN ? `${env.TABDESK_API_ORIGIN.replace(/\/$/, '')}${u.pathname}${u.search}` : u.href;
  return { api, url, method, headers, body };
}

async function apiRequest(msg, send) {
  const t = apiTarget(msg);
  if (!t) return { ok: false, code: 'bad-request', message: 'The helper only sends requests to the Gemini, Claude and Jev APIs.' };
  const kind = keychainKind();
  const problem = await keychainProblem(kind);
  if (problem) return { ok: false, code: 'no-keychain', message: problem };
  let key;
  try { key = await secretGet(msg.service, kind); } catch (e) { return { ok: false, code: 'keychain', message: `${BACKENDS[kind]} refused: ${e.message}` }; }
  if (!key) return { ok: false, code: 'no-key', message: `There’s no ${t.api.name} key in ${BACKENDS[kind]}. Add it again in Tab Desk’s Settings.` };
  const ctrl = new AbortController();
  aborts.add(ctrl);
  const timer = setTimeout(() => ctrl.abort(), API_TIMEOUT_MS);
  try {
    let res;
    try {
      res = await fetch(t.url, { method: t.method, headers: { ...t.headers, ...t.api.auth(key) }, body: t.body, signal: ctrl.signal, redirect: 'error' });
    } catch (e) {
      return { ok: false, code: 'network', message: `The helper couldn’t reach ${t.api.name}. Check your connection. (${e?.cause?.code || e?.message || e})` };
    }
    const headers = {};
    for (const h of ['content-type', 'retry-after']) { const v = res.headers.get(h); if (v) headers[h] = v; }
    send({ part: 'head', status: res.status, headers });
    const dec = new TextDecoder();
    let total = 0;
    const out = text => { for (let i = 0; i < text.length; i += API_PART) send({ part: 'data', text: text.slice(i, i + API_PART) }); };
    if (res.body) {
      for await (const chunk of res.body) {
        total += chunk.length;
        if (total > MAX_API_REPLY) { ctrl.abort(); return { ok: false, code: 'other', message: `${t.api.name}’s answer was too long.` }; }
        const text = dec.decode(chunk, { stream: true });
        if (text) out(text);
      }
    }
    const rest = dec.decode();
    if (rest) out(rest);
    return { ok: true, part: 'end' };
  } catch (e) {
    return { ok: false, code: 'network', message: `The connection to ${t.api.name} broke off. (${e?.message || e})` };
  } finally {
    clearTimeout(timer);
    aborts.delete(ctrl);
  }
}

export async function handle(msg, send = () => {}) {
  const id = msg && typeof msg === 'object' ? msg.id : undefined;
  let res;
  try {
    if (!msg || typeof msg !== 'object') res = { ok: false, code: 'bad-request', message: 'Bad request.' };
    else if (msg.type === 'ping') res = await ping();
    else if (msg.type === 'prompt') res = await prompt(msg);
    else if (msg.type === 'gh') res = await ghRead(msg);
    else if (msg.type === 'secret') res = await secretRequest(msg);
    else if (msg.type === 'api') res = await apiRequest(msg, send);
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
      const send = part => process.stdout.write(encode(m && m.id !== undefined ? { id: m.id, ...part } : part));
      handle(m, send).then(res => process.stdout.write(encode(res))).finally(() => { pending--; done(); });
    }
  });
  // Chrome closes stdin when Tab Desk disconnects (the summary was stopped, or the page closed): stop claude too.
  process.stdin.on('end', () => {
    ended = true;
    for (const c of children) { try { c.kill(); } catch {} }
    for (const a of aborts) { try { a.abort(); } catch {} }
    done();
  });
}

const isMain = (() => { try { return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url)); } catch { return false; } })();
if (isMain) main();
