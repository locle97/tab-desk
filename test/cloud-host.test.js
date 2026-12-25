// The helper's cloud agents: which commit a session starts from, what the person's folder looks like after, follow-ups,
// and its answers, read from the session's log. A fake `claude` stands in for claude.ai/code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync, chmodSync, copyFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cloudStart, cloudBranches, cloudPush, cloudWhere, agentSay, agentStatus, agentStop, agentRemove, whereText, answerOf, foldLog, newLines, winArg, behindShim, noColors } from '../native-host/tab-desk-claude-host.mjs';

const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-claude-agent.mjs');
const WIN = process.platform === 'win32';
const g = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();

function setUp(env = {}) {
  chmodSync(FAKE, 0o755);
  const root = mkdtempSync(join(tmpdir(), 'tabdesk-cloud-')), origin = join(root, 'origin.git'), repo = join(root, 'repo'), other = join(root, 'other'), log = join(root, 'log');
  g(root, 'init', '-q', '--bare', '-b', 'main', origin);
  g(root, 'init', '-q', '-b', 'main', repo);
  const as = c => { g(c, 'config', 'user.email', 't@t'); g(c, 'config', 'user.name', 't'); };
  as(repo);
  writeFileSync(join(repo, 'a.txt'), 'hi\n'); g(repo, 'add', '.'); g(repo, 'commit', '-qm', 'one');
  g(repo, 'remote', 'add', 'origin', 'https://github.com/acme/pay.git');
  g(repo, 'config', `url.${origin.replaceAll('\\', '/')}.insteadOf`, 'https://github.com/acme/pay.git');
  g(repo, 'push', '-q', 'origin', 'main', 'main:fix/retry');
  // Somebody else pushes to the branch: this clone hasn't seen it.
  g(root, 'clone', '-q', '-b', 'fix/retry', origin, other); as(other);
  writeFileSync(join(other, 'b.txt'), 'b\n'); g(other, 'add', '.'); g(other, 'commit', '-qm', 'two'); g(other, 'push', '-q', 'origin', 'fix/retry');
  let claude = FAKE;
  if (WIN) {
    // Windows starts no .mjs: put it behind a .cmd like npm's.
    copyFileSync(FAKE, join(root, 'fake.mjs')); claude = join(root, 'claude.cmd');
    writeFileSync(claude, `@echo off\r\n"${process.execPath}" "%~dp0\\fake.mjs" %*\r\n`);
  }
  Object.assign(process.env, { TABDESK_CLAUDE: claude, FAKE_CLAUDE_LOG: log, TABDESK_AGENTS_DIR: join(root, 'agents'), FAKE_CLOUD: '', FAKE_CLOUD_GONE: join(root, 'gone'), FAKE_CLOUD_DIR: root, FAKE_CLOUD_WORK: '', TABDESK_CLOUD_POLL_MS: '200', ...env });
  return { root, repo, other, logged: () => readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l)) };
}
const start = (repo, p = {}) => cloudStart({ id: 'cloud001', folder: repo, branch: 'fix/retry', push: 'fix/retry', pr: true, model: 'sonnet', effort: 'high', level: 'push', system: 'You fix CI.', task: 'Fix “it” $(touch nope) `x`', name: 'CI fixer', ...p });

test('a cloud agent starts from the newest commit of the branch, and the folder stays as it was', async () => {
  const { root, repo, other, logged } = setUp();
  writeFileSync(join(repo, 'a.txt'), 'mine\n');
  const r = await start(repo);
  assert.equal(r.ok, true, r.message);
  const [l] = logged();
  assert.equal(l.commit, g(other, 'rev-parse', 'HEAD'));
  assert.equal(l.status, '', 'the files that aren’t there don’t count as deleted');
  assert.deepEqual(l.args.slice(0, 7), ['--model', 'sonnet', '--effort', 'high', '--name', 'CI fixer · acme/pay', '--cloud']);
  assert.match(l.args[7], /^You fix CI\.[\s\S]*HEAD:refs\/heads\/fix\/retry[\s\S]*Fix “it” \$\(touch nope\) `x`$/);
  assert.equal(r.run.status, 'starting');
  assert.deepEqual({ ...r.run.cloud, id: '', url: '', commit: '' }, { id: '', url: '', commit: '', repo: 'acme/pay', branch: 'fix/retry', to: 'fix/retry', push: 'fix/retry', pr: true, base: 'main', sure: true });
  await ended();
  assert.match(r.run.cloud.url, /^https:\/\/claude\.ai\/code\/session_01FAKE\w{6,}$/);
  assert.equal(g(repo, 'status', '--porcelain'), 'M a.txt');
  assert.equal(g(repo, 'branch', '--format=%(refname:short)'), 'main');
  assert.equal(g(repo, 'worktree', 'list').split('\n').length, 1);
  assert.ok(!existsSync(join(root, 'agents', 'cloud001', 'at')));
});

const ended = async (id = 'cloud001', ms = 15000) => { for (const end = Date.now() + ms; ;) { const r = agentStatus([id]).runs[id]; if (!['starting', 'running'].includes(r.status)) return r; if (Date.now() > end) throw new Error(`still ${JSON.stringify(r)}`); await new Promise(x => setTimeout(x, 50)); } };

test('its steps and its answer come back from the log, like those of an agent here', async () => {
  const { repo } = setUp({ FAKE_CLOUD_WORK: '800' });
  assert.equal((await start(repo, { task: 'why is it red' })).run.status, 'starting');
  const r = await ended();
  assert.equal(r.status, 'done', r.error);
  assert.match(r.result, /^## The second discount uses the wrong price\n\nThe check fails/);
  assert.match(r.result, /\n\| Codes \| Expected \| Got \|\n\|---\|---:\|---:\|\n/);
  assert.match(r.result, /\n {3}- codes apply \*\*one after the other\*\*\n/);
  assert.match(r.result, /```js\n\/\/ two codes, applied in order\ntest\('codes stack', \(\) => \{\n {2}expect/);
  assert.equal(r.answers.length, 1);
  assert.deepEqual(r.answers[0].steps.map(s => [s.kind, s.text, !!s.failed]), [['say', 'Let me look at the code.', false], ['read', 'Read cart/discounts.js', false], ['run', r.answers[0].steps[2].text, true]]);
});

test('parts of a long answer are put together, and one that was cut says so', async () => {
  const { repo } = setUp();
  await start(repo, { task: 'a long one' });
  assert.equal((await ended()).result, 'First part.\n\n- one\n\n- two\n\nThe end.');
  await start(repo, { id: 'cloud002', task: 'endless' });
  assert.match((await ended('cloud002')).result, /x…\n```\n\n\*\(Cut here: /);
});

test('a question, an error, and no sign-in', async () => {
  const { repo } = setUp();
  await start(repo, { task: 'ask me' });
  const q = await ended();
  assert.deepEqual([q.status, q.question], ['needs_you', 'Where is it?']);
  await start(repo, { id: 'cloud002', task: 'fail' });
  const f = await ended('cloud002');
  assert.deepEqual([f.status, f.error, f.answers[0].text], ['failed', 'Claude is busy right now. Try again in a moment.', '']);
  process.env.FAKE_CLOUD = 'signedout';
  await start(repo, { id: 'cloud003' });
  const n = await ended('cloud003');
  assert.match(n.error, /couldn’t get its answer\. Claude Code isn’t signed in/);
  assert.equal(n.status, 'failed');
});

test('follow-ups go to the same session, also while it works; an archived one is gone', async () => {
  const { root, repo, logged } = setUp({ FAKE_CLOUD_WORK: '800' });
  const { run } = await start(repo);
  const more = await agentSay('cloud001', { id: 'm1', text: 'And the docs' });
  assert.equal(more.ok, true, more.message);
  assert.equal(more.joined, true);
  const both = await ended();
  assert.deepEqual(logged()[1], { args: ['-p', '--cloud', run.cloud.id, '--output-format', 'json'], said: 'And the docs' });
  assert.match(both.result, /^Done in the cloud: And the docs/);
  assert.deepEqual(both.taken, ['m1']);
  const n = both.answered;
  const look = await agentSay('cloud001', { id: 'm2', text: 'Only explain', level: 'read' });
  assert.equal(!!look.joined, false);
  assert.deepEqual([look.run.level, look.run.cloud.push, look.run.cloud.to], ['read', '', 'fix/retry']);
  assert.match(logged()[2].said, /^Only explain[\s\S]*Only look/);
  const again = await ended();
  assert.equal(again.answered, n + 1);
  assert.match(again.result, /^Done in the cloud: Only explain/);
  assert.match((await agentSay('cloud001', { text: 'Fix it', level: 'push' })).run.cloud.push, /^fix\/retry$/);
  assert.match(logged()[3].said, /HEAD:refs\/heads\/fix\/retry/);
  await ended();
  writeFileSync(join(root, 'gone'), '');
  assert.equal((await agentSay('cloud001', { text: 'More' })).code, 'gone');
  assert.equal((await agentRemove('cloud001')).ok, true);
});

test('stopping tells the session to stop, and a runner that died is started again', async () => {
  const { root, repo, logged } = setUp();
  await start(repo, { task: 'sleep' });
  const at = join(root, 'agents', 'cloud001', 'state.json'), read = () => JSON.parse(readFileSync(at, 'utf8'));
  for (const end = Date.now() + 9000; read().steps.length < 3 && Date.now() < end;) await new Promise(r => setTimeout(r, 50));
  const { pid, steps } = read();
  process.kill(pid, 'SIGKILL');
  await new Promise(r => setTimeout(r, 200));
  writeFileSync(at, JSON.stringify({ ...read(), updatedAt: Date.now() - 6000 }));
  assert.equal(agentStatus(['cloud001']).runs.cloud001.status, 'running');
  await new Promise(r => setTimeout(r, 1200));
  assert.notEqual(read().pid, pid);
  assert.equal(read().steps.length, steps.length, 'nothing is read twice');
  agentStop('cloud001');
  const r = await ended();
  assert.equal(r.status, 'stopped');
  assert.match(r.error, /told to stop/);
  assert.match(logged().at(-1).said, /^Stop now/);
});

test('the log: only new lines count, also when several have the same time', () => {
  const l = (s, t) => `[2026-12-25T09:00:0${s}.000Z] ${t}`, all = [l(1, 'user: a'), l(2, 'assistant: b'), l(2, 'assistant: c')];
  const a = newLines(all.slice(0, 2));
  assert.equal(a.lines.length, 2);
  const b = newLines([...all, l(3, 'control_request: ?')], a.mark);
  assert.deepEqual(b.lines, [all[2], l(3, 'control_request: ?')]);
  assert.deepEqual(newLines([...all, l(3, 'control_request: ?')], b.mark).lines, []);
});

test('an answer without the marks keeps the lines Tab Desk looks for', () => {
  assert.equal(answerOf('Done. NEEDS YOU: ok? ASK NEXT: More?'), 'Done.\n\nNEEDS YOU: ok?\n\nASK NEXT: More?');
  const st = foldLog({ steps: [], files: [], cwd: '/r', awaiting: [] }, '[2026-12-25T09:00:01.000Z] tool_use Edit: {"file_path":"/r/a.js","old_string":"zzz… [+614 chars]');
  assert.deepEqual([st.files, st.steps[0].kind], [['a.js'], 'edit']);
});

test('what can’t start in the cloud says why and leaves nothing behind', async () => {
  const { root, repo } = setUp();
  assert.match((await start(repo, { branch: 'their/fork' })).message, /isn’t in acme\/pay on GitHub/);
  assert.match((await start(repo, { push: 'main' })).message, /can’t be used/);
  process.env.FAKE_CLOUD = 'trust';
  assert.match((await start(repo)).message, /trust this repository/);
  process.env.FAKE_CLOUD = 'fail';
  assert.match((await start(repo)).message, /couldn’t start the cloud session: Cloud session create failed: no environment/);
  assert.deepEqual(readdirSync(join(root, 'agents')), []);
  assert.equal(g(repo, 'worktree', 'list').split('\n').length, 1);
  g(repo, 'remote', 'set-url', 'origin', 'https://gitlab.com/acme/pay.git');
  assert.match((await cloudBranches(repo)).message, /repository on GitHub/);
});

test('the branches, and commits of the folder’s branch that aren’t on GitHub', async () => {
  const { repo } = setUp();
  let i = await cloudBranches(repo);
  assert.deepEqual([i.repo, i.def, i.branches, i.here], ['acme/pay', 'main', ['main', 'fix/retry'], { branch: 'main', ahead: 0, dirty: false }]);
  g(repo, 'checkout', '-qb', 'feat/x');
  writeFileSync(join(repo, 'c.txt'), 'c\n'); g(repo, 'add', '.'); g(repo, 'commit', '-qm', 'three'); writeFileSync(join(repo, 'd.txt'), 'd\n');
  i = await cloudBranches(repo);
  assert.deepEqual(i.here, { branch: 'feat/x', ahead: 1, dirty: true });
  assert.equal((await cloudPush(repo, 'main')).ok, false);
  assert.match((await cloudPush(repo, 'fix/retry')).message, /isn’t on fix\/retry/);
  assert.equal((await cloudPush(repo, 'feat/x')).ok, true);
  i = await cloudBranches(repo);
  assert.deepEqual([i.here.ahead, i.branches.includes('feat/x')], [0, true]);
});

test('a local agent is told where the cloud agent pushed', () => {
  assert.match(whereText({ cwd: '/r', level: 'edit', cloudBranch: 'claude/x' }), /git fetch origin claude\/x/);
  assert.doesNotMatch(whereText({ cwd: '/r', level: 'edit' }), /cloud/);
});

test('what a cloud agent is told about pushing', () => {
  const w = p => cloudWhere({ repo: 'a/b', branch: 'main', to: 'claude/x', base: 'main', level: 'push', ...p });
  assert.match(w({}), /HEAD:refs\/heads\/claude\/x[\s\S]*draft one into main/);
  assert.match(w({ pr: true }), /updates the pull request/);
  assert.doesNotMatch(w({ level: 'read' }), /git push/);
});

test('Windows: quoting, what a .cmd starts, and a terminal that moves its cursor', () => {
  assert.deepEqual(['--model', 'a b', 'say "hi"', 'C:\\a b\\', 'x\\"y', 'one\ntwo', ''].map(winArg), ['--model', '"a b"', '"say \\"hi\\""', '"C:\\a b\\\\"', '"x\\\\\\"y"', '"one\ntwo"', '""']);
  const dir = mkdtempSync(join(tmpdir(), 'tabdesk-shim-')), cmd = join(dir, 'claude.cmd');
  writeFileSync(join(dir, 'c.exe'), ''); writeFileSync(join(dir, 'cli.js'), '');
  writeFileSync(cmd, '@ECHO off\r\n"%dp0%\\c.exe"   %*\r\n');
  assert.deepEqual(behindShim(cmd), [join(dir, 'c.exe')]);
  writeFileSync(cmd, '@ECHO off\r\nendLocal & "%_prog%"  "%dp0%\\cli.js" %*\r\n');
  assert.deepEqual(behindShim(cmd), [process.execPath, join(dir, 'cli.js')]);
  writeFileSync(cmd, 'something else');
  assert.equal(behindShim(cmd), null);
  assert.deepEqual(behindShim('/x/claude.exe'), ['/x/claude.exe']);
  assert.equal(noColors('\x1b[?25l\x1b[2J\x1b[HView:\x1b[1Chttps://claude.ai/code/session_01A\x1b[2;1HThis'), '\nView: https://claude.ai/code/session_01A\nThis');
});
