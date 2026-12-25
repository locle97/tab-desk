// The helper's cloud agents: which commit a session starts from, what the person's folder looks like after, follow-ups,
// and a local agent going on with what a cloud agent pushed. A fake `claude` stands in for claude.ai/code.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, readdirSync, chmodSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { cloudStart, cloudBranches, cloudPush, cloudWhere, agentSay, agentStart, agentStatus, agentRemove } from '../native-host/tab-desk-claude-host.mjs';

const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-claude-agent.mjs');
const skip = process.platform === 'win32' && 'no `script` on Windows';
const g = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();

function setUp() {
  chmodSync(FAKE, 0o755);
  const root = mkdtempSync(join(tmpdir(), 'tabdesk-cloud-')), origin = join(root, 'origin.git'), repo = join(root, 'repo'), other = join(root, 'other'), log = join(root, 'log');
  g(root, 'init', '-q', '--bare', '-b', 'main', origin);
  g(root, 'init', '-q', '-b', 'main', repo);
  const as = c => { g(c, 'config', 'user.email', 't@t'); g(c, 'config', 'user.name', 't'); };
  as(repo);
  writeFileSync(join(repo, 'a.txt'), 'hi\n'); g(repo, 'add', '.'); g(repo, 'commit', '-qm', 'one');
  g(repo, 'remote', 'add', 'origin', 'https://github.com/acme/pay.git');
  g(repo, 'config', `url.${origin}.insteadOf`, 'https://github.com/acme/pay.git');
  g(repo, 'push', '-q', 'origin', 'main', 'main:fix/retry');
  // Somebody else pushes to the branch: this clone hasn't seen it.
  g(root, 'clone', '-q', '-b', 'fix/retry', origin, other); as(other);
  writeFileSync(join(other, 'b.txt'), 'b\n'); g(other, 'add', '.'); g(other, 'commit', '-qm', 'two'); g(other, 'push', '-q', 'origin', 'fix/retry');
  Object.assign(process.env, { TABDESK_CLAUDE: FAKE, FAKE_CLAUDE_LOG: log, TABDESK_AGENTS_DIR: join(root, 'agents'), FAKE_CLOUD: '', FAKE_CLOUD_GONE: join(root, 'gone') });
  return { root, repo, other, logged: () => readFileSync(log, 'utf8').trim().split('\n').map(l => JSON.parse(l)) };
}
const start = (repo, p = {}) => cloudStart({ id: 'cloud001', folder: repo, branch: 'fix/retry', push: 'fix/retry', pr: true, model: 'sonnet', effort: 'high', level: 'push', system: 'You fix CI.', task: 'Fix “it” $(touch nope) `x`', name: 'CI fixer', ...p });

test('a cloud agent starts from the newest commit of the branch, and the folder stays as it was', { skip }, async () => {
  const { root, repo, other, logged } = setUp();
  writeFileSync(join(repo, 'a.txt'), 'mine\n');
  const r = await start(repo);
  assert.equal(r.ok, true, r.message);
  const [l] = logged();
  assert.equal(l.commit, g(other, 'rev-parse', 'HEAD'));
  assert.equal(l.status, '', 'the files that aren’t there don’t count as deleted');
  assert.deepEqual(l.args.slice(0, 7), ['--model', 'sonnet', '--effort', 'high', '--name', 'CI fixer · acme/pay', '--cloud']);
  assert.match(l.args[7], /^You fix CI\.[\s\S]*HEAD:refs\/heads\/fix\/retry[\s\S]*Fix “it” \$\(touch nope\) `x`$/);
  assert.equal(r.run.status, 'cloud');
  assert.deepEqual({ ...r.run.cloud, id: '', url: '', commit: '' }, { id: '', url: '', commit: '', repo: 'acme/pay', branch: 'fix/retry', to: 'fix/retry', push: 'fix/retry', pr: true, base: 'main', sure: true });
  assert.match(r.run.cloud.url, /^https:\/\/claude\.ai\/code\/session_01FAKE\w{6}$/);
  assert.equal(g(repo, 'status', '--porcelain'), 'M a.txt');
  assert.equal(g(repo, 'branch', '--format=%(refname:short)'), 'main');
  assert.equal(g(repo, 'worktree', 'list').split('\n').length, 1);
  assert.ok(!existsSync(join(root, 'agents', 'cloud001', 'at')));
});

test('follow-ups go to the same session; an archived one is gone', { skip }, async () => {
  const { root, repo, logged } = setUp();
  const { run } = await start(repo);
  const r = await agentSay('cloud001', { text: 'And the docs' });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.run.answers.length, 2);
  assert.deepEqual(logged()[1], { args: ['-p', '--cloud', run.cloud.id, '--output-format', 'json'], said: 'And the docs' });
  const look = await agentSay('cloud001', { text: 'Only explain', level: 'read' });
  assert.deepEqual([look.run.level, look.run.cloud.push, look.run.cloud.to], ['read', '', 'fix/retry']);
  assert.match(logged()[2].said, /^Only explain[\s\S]*Only look/);
  assert.match((await agentSay('cloud001', { text: 'Fix it', level: 'push' })).run.cloud.push, /^fix\/retry$/);
  assert.match(logged()[3].said, /HEAD:refs\/heads\/fix\/retry/);
  assert.equal(agentStatus(['cloud001']).runs.cloud001.status, 'cloud');
  writeFileSync(join(root, 'gone'), '');
  assert.equal((await agentSay('cloud001', { text: 'More' })).code, 'gone');
  assert.equal((await agentRemove('cloud001')).ok, true);
});

test('what can’t start in the cloud says why and leaves nothing behind', { skip }, async () => {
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

test('the branches, and commits of the card’s worktree that aren’t on GitHub', async () => {
  const { repo } = setUp();
  const at = join(repo, '.claude', 'worktrees', 'card-1');
  g(repo, 'worktree', 'add', '-q', '-b', 'worktree-card-1', at, 'origin/main');
  let i = await cloudBranches(repo, 'card-1');
  assert.deepEqual([i.repo, i.def, i.branches, i.card], ['acme/pay', 'main', ['main', 'fix/retry'], { own: 'worktree-card-1', branch: '', ahead: 0, dirty: false }]);
  writeFileSync(join(at, 'c.txt'), 'c\n'); g(at, 'add', '.'); g(at, 'commit', '-qm', 'three'); writeFileSync(join(at, 'd.txt'), 'd\n');
  i = await cloudBranches(repo, 'card-1');
  assert.deepEqual(i.card, { own: 'worktree-card-1', branch: '', ahead: 1, dirty: true });
  assert.equal((await cloudPush(repo, 'card-1', 'main')).ok, false);
  assert.equal((await cloudPush(repo, 'card-1', 'worktree-card-1')).ok, true);
  i = await cloudBranches(repo, 'card-1');
  assert.deepEqual([i.card.branch, i.card.ahead], ['worktree-card-1', 0]);
});

test('a local agent goes on with what the cloud agent pushed, unless there is uncommitted work', async () => {
  const { root, repo, other } = setUp();
  const at = join(repo, '.claude', 'worktrees', 'card-1');
  g(repo, 'worktree', 'add', '-q', '-b', 'worktree-card-1', at, 'origin/main');
  const go = async id => {
    assert.equal((await agentStart({ id, folder: repo, level: 'edit', system: '', task: 'test it', tree: { name: 'card-1' }, cloudBranch: 'fix/retry' })).ok, true);
    return readFileSync(join(root, 'agents', id, 'system.txt'), 'utf8');
  };
  writeFileSync(join(at, 'mine.txt'), 'x');
  assert.match(await go('local001'), /git merge --ff-only origin\/fix\/retry/);
  assert.equal(existsSync(join(at, 'b.txt')), false);
  for (const end = Date.now() + 15000; ['starting', 'running'].includes(agentStatus(['local001']).runs.local001.status) && Date.now() < end;) await new Promise(r => setTimeout(r, 100));
  g(at, 'clean', '-fdq');
  assert.match(await go('local002'), /already in your worktree/);
  assert.equal(g(at, 'rev-parse', 'HEAD'), g(other, 'rev-parse', 'HEAD'));
});

test('what a cloud agent is told about pushing', () => {
  const w = p => cloudWhere({ repo: 'a/b', branch: 'main', to: 'claude/x', base: 'main', level: 'push', ...p });
  assert.match(w({}), /HEAD:refs\/heads\/claude\/x[\s\S]*draft one into main/);
  assert.match(w({ pr: true }), /updates the pull request/);
  assert.doesNotMatch(w({ level: 'read' }), /git push/);
});
