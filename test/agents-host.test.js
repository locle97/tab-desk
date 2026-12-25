import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, mkdtempSync, writeFileSync, chmodSync, readFileSync, existsSync, mkdirSync, rmSync, symlinkSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  permissionArgs, askOf, ruleText, cleanRules, agentAnswer, agentArgs, stepOfTool, foldEvent, settle, needsYouOf, agentState, repoOfRemote, expandFolder, whereText,
  agentStart, agentStatus, agentReply, agentSay, agentStop, agentRemove, agentFolder, treeRemove, handle,
} from '../native-host/tab-desk-claude-host.mjs';

const FAKE = join(dirname(fileURLToPath(import.meta.url)), 'fixtures', 'fake-claude-agent.mjs');
// The command to put in TABDESK_CLAUDE: the fixture itself, or on Windows (which can't run a shebang file) a .cmd shim that runs it with node.
function fakeClaude() {
  if (process.platform !== 'win32') { chmodSync(FAKE, 0o755); return FAKE; }
  const shim = join(mkdtempSync(join(tmpdir(), 'tabdesk-shim-')), 'claude.cmd');
  writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${FAKE}" %*\r\n`);
  return shim;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

test('permission levels: read can’t edit or push, edit can’t push, push can’t force or touch main', () => {
  const read = permissionArgs('read');
  assert.equal(read[read.indexOf('--permission-mode') + 1], 'dontAsk');
  assert.match(read[read.indexOf('--disallowedTools') + 1], /Edit,Write/);
  assert.doesNotMatch(read[read.indexOf('--allowedTools') + 1], /Bash,|Bash$|git push/);
  const edit = permissionArgs('edit');
  assert.equal(edit[edit.indexOf('--permission-mode') + 1], 'acceptEdits');
  assert.match(edit[edit.indexOf('--disallowedTools') + 1], /Bash\(git push \*\)/);
  const push = permissionArgs('push');
  const deny = push[push.indexOf('--disallowedTools') + 1];
  assert.doesNotMatch(deny, /Bash\(git push \*\),/, 'push may push');
  assert.match(deny, /git push --force/);
  assert.match(deny, /git push \* main/);
  assert.match(deny, /gh pr merge/);
  assert.match(deny, /gh api \*\/merge\*/, 'nor merge through the API');
});

test('with Tab Desk there to ask, other tools are asked about, and what is refused stays refused', () => {
  const read = permissionArgs('read', true), push = permissionArgs('push', true);
  for (const a of [read, push]) {
    assert.equal(a[a.indexOf('--permission-prompt-tool') + 1], 'stdio');
    assert.match(a[a.indexOf('--disallowedTools') + 1], /AskUserQuestion.*gh pr merge \*.*git push --force \*.*git push \* main/);
  }
  assert.equal(read[read.indexOf('--permission-mode') + 1], 'default');
  assert.match(read[read.indexOf('--disallowedTools') + 1], /^Edit,Write,NotebookEdit,.*git push \*.*git commit \*/);
  assert.ok(!permissionArgs('read').includes('--permission-prompt-tool'), 'an extension that can’t show questions gets none');
});

test('the rules of "always": as Claude Code writes them, never every command or an edit', () => {
  assert.equal(ruleText({ toolName: 'Bash', ruleContent: 'npm test *' }), 'Bash(npm test *)');
  assert.equal(ruleText({ toolName: 'Bash', ruleContent: 'python3 -c "print(1, 2)"' }), 'Bash(python3 -c "print\\(1, 2\\)")');
  for (const r of [{ toolName: 'Bash' }, { toolName: 'Bash', ruleContent: '*' }, { toolName: 'Bash', ruleContent: ':*' }, { toolName: 'Edit' }, { toolName: 'Bash', ruleContent: 'a\nb' }, {}]) assert.equal(ruleText(r), '');
  assert.deepEqual(cleanRules(['Bash(npm test *)', 'Bash', 'Bash(*)', 'Write', 'mcp__jira', 'mcp__jira', 'x y', 5, 'Bash(a\nb)']), ['Bash(npm test *)', 'mcp__jira', '5']);
  const suggest = rules => [{ type: 'addRules', behavior: 'allow', rules }, { type: 'setMode', mode: 'acceptEdits' }];
  const a = askOf('q1', { tool_name: 'Bash', input: { command: 'npm test && rm x' }, permission_suggestions: suggest([{ toolName: 'Bash', ruleContent: 'npm test *' }, { toolName: 'Bash', ruleContent: '*' }]) }, 5);
  assert.deepEqual(a, { id: 'q1', tool: 'Bash', name: 'Bash', server: '', at: 5, cmd: 'npm test && rm x', rules: [], serverRule: '' }, 'a part that can’t be kept: no "always"');
  const m = askOf('q2', { tool_name: 'mcp__claude_ai_Jira__search', display_name: 'Search', mcp_server: { name: 'claude.ai Jira' }, input: { q: 'x', n: 5 }, permission_suggestions: suggest([{ toolName: 'mcp__claude_ai_Jira__search' }]) }, 5);
  assert.deepEqual([m.args, m.rules, m.serverRule], [[['q', 'x'], ['n', '5']], ['mcp__claude_ai_Jira__search'], 'mcp__claude_ai_Jira']);
});

test('an agent asks, waits, and goes on with the answer; "always" isn’t asked again; a message instead means no', async () => {
  const { root, repo } = makeRepo();
  process.env.TABDESK_AGENTS_DIR = join(root, 'agents');
  process.env.TABDESK_CLAUDE = fakeClaude();
  process.env.FAKE_CLAUDE_LOG = join(root, 'claude.log');
  const answer = (ask, say, wide) => agentAnswer('perm0001', { ask, say, wide });
  await agentStart({ id: 'perm0001', folder: repo, level: 'read', system: '', task: 'jira', minutes: 5, asks: true, allow: [] });
  let st = await until('perm0001', s => s.asks?.length);
  assert.equal(st.status, 'running');
  assert.equal(st.asks[0].serverRule, 'mcp__jira');
  assert.equal(answer('nope', 'once').code, 'answered');
  assert.equal(answer(st.asks[0].id, 'maybe').code, 'bad-request');
  assert.deepEqual(answer(st.asks[0].id, 'always', true).run.asks, []);
  st = await until('perm0001', s => s.asks?.[0]?.tool === 'Bash');
  assert.equal(answer(st.asks[0].id, 'no').ok, true);
  st = await until('perm0001', s => s.status === 'done');
  assert.match(st.result, /I searched Jira and did not run the tests\./);
  assert.deepEqual(st.answers[0].steps.filter(s => ['ok', 'no'].includes(s.kind)).map(s => s.text), ['You always allow this: jira, Search Issues', 'You said no: npm test -- checkout']);
  assert.equal(st.answers[0].steps.find(s => /npm test/.test(s.text)).denied, true);
  assert.deepEqual(st.asks, []);

  await agentSay('perm0001', { id: 'm2', text: 'jira again', asks: true, allow: ['mcp__jira', 'Bash(*)'] });
  st = await until('perm0001', s => s.asks?.length);
  assert.equal(st.asks[0].cmd, 'npm test -- checkout', 'Jira is allowed, and "every command" is not');
  await agentSay('perm0001', { id: 'm3', text: 'skip the tests' });
  st = await until('perm0001', s => s.status === 'done' && s.answered === 2);
  assert.match(st.result, /did not run the tests\.[\s\S]*skip the tests/);
  const calls = readFileSync(process.env.FAKE_CLAUDE_LOG, 'utf8').trim().split('\n').map(l => JSON.parse(l).args);
  assert.ok(!calls[0].includes('--settings') && calls[1].includes('--settings'));

  await agentSay('perm0001', { id: 'm4', text: 'jira', allow: [] });
  await until('perm0001', s => s.asks?.length);
  agentStop('perm0001');
  st = await until('perm0001', s => s.status === 'stopped');
  assert.deepEqual(st.asks, [], 'nothing to answer once it stopped');
});

test('agentArgs: a new session gets its id and name, a reply resumes it; effort and budget pass through', () => {
  const a = agentArgs({ model: 'sonnet', effort: 'high', sessionId: 'S', systemFile: '/tmp/s.txt', budget: 3, name: 'Tab Desk · CI fixer', level: 'push' });
  assert.deepEqual(a.slice(0, 9), ['-p', '--model', 'sonnet', '--effort', 'high', '--input-format', 'stream-json', '--output-format', 'stream-json']);
  assert.ok(a.includes('--append-system-prompt-file'));
  assert.equal(a[a.indexOf('--max-budget-usd') + 1], '3');
  assert.equal(a[a.indexOf('--name') + 1], 'Tab Desk · CI fixer');
  const r = agentArgs({ model: 'sonnet', effort: 'nope', sessionId: 'S', resume: true, systemFile: 'x', level: 'read' });
  assert.equal(r[r.indexOf('--resume') + 1], 'S');
  assert.equal(r[r.indexOf('--effort') + 1], 'medium');
  assert.ok(!r.includes('--name') && !r.includes('--max-budget-usd'));
});

test('steps: tool calls read as short sentences, paths relative to where it works', () => {
  assert.deepEqual(stepOfTool('Read', { file_path: '/w/src/a.ts' }, '/w'), { kind: 'read', text: 'Read src/a.ts' });
  assert.equal(stepOfTool('Edit', { file_path: '/w/src/a.ts' }, '/w').file, 'src/a.ts');
  assert.equal(stepOfTool('Bash', { command: 'npm test -- retry' }).text, 'Ran npm test -- retry');
  assert.equal(stepOfTool('TodoWrite', { todos: [{ content: 'Fix it', status: 'in_progress' }] }).text, 'Working on: Fix it');
  assert.equal(stepOfTool('Mystery', {}).text, 'Used Mystery');
});

test('foldEvent and settle: a stream becomes steps, files, a result and a status', () => {
  let s = agentState({ id: 'abcdef', sessionId: 'S', cwd: '/w', folder: '/f' }, { startedAt: 1 });
  s = foldEvent(s, { type: 'system', subtype: 'init', session_id: 'S2', model: 'm' });
  assert.equal(s.status, 'running');
  assert.equal(s.sessionId, 'S2');
  s = foldEvent(s, { type: 'assistant', message: { content: [{ type: 'tool_use', id: 't', name: 'Edit', input: { file_path: '/w/x.js' } }] } });
  assert.deepEqual(s.files, ['x.js']);
  assert.equal(s.now, 'Edited x.js');
  s = foldEvent(s, { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'b', name: 'Bash', input: { command: 'git push' } }] } });
  assert.equal(s.now, 'Running git push');
  s = foldEvent(s, { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'b', is_error: true, content: 'Permission denied for this command' }] } });
  assert.equal(s.steps.at(-1).failed, true);
  assert.equal(s.denied, 1);
  s = foldEvent(s, { type: 'result', is_error: false, subtype: 'success', result: 'All good.', num_turns: 3, total_cost_usd: 0.5, session_id: 'S2' });
  assert.equal(s.costUsd, 0.5);
  assert.equal(foldEvent({ ...s, costBefore: 0.5 }, { type: 'result', result: 'x', num_turns: 1, total_cost_usd: 0.2, session_id: 'S2' }).costUsd, 0.7, 'an older Claude Code counts the reply alone');
  assert.deepEqual(settle(s), { status: 'done', error: '', question: '' });
  assert.deepEqual(settle({ ...s, result: 'Hmm.\nNEEDS YOU: Which key?' }), { status: 'needs_you', error: '', question: 'Which key?' });
  assert.equal(settle({ ...s, final: { subtype: 'error_max_budget_usd' } }).status, 'failed');
  assert.equal(settle(s, { stopped: 'Stopped by you.' }).status, 'stopped');
  assert.equal(settle({ ...s, final: undefined }, { code: 1, stderr: 'Please run /login' }).error.includes('signed in'), true);
  assert.equal(needsYouOf('**NEEDS YOU:** pick one'), 'pick one');
  assert.equal(needsYouOf('All done.'), '');
});

test('folders and remotes', () => {
  assert.equal(expandFolder('~/code/x', '/home/me'), resolve('/home/me/code/x'));
  assert.equal(expandFolder('code/x', '/home/me'), '', 'relative paths are refused');
  assert.equal(repoOfRemote('git@github.com:acme/pay.git'), 'acme/pay');
  assert.equal(repoOfRemote('https://github.com/acme/pay'), 'acme/pay');
  assert.equal(repoOfRemote('https://gitlab.com/acme/pay'), '');
  const w = whereText({ cwd: '/code/pay', prBranch: 'fix', level: 'push' });
  assert.match(w, /right in the person's own folder, \/code\/pay/);
  assert.match(w, /git checkout fix/);
  assert.match(w, /only when git status shows no uncommitted changes/);
  assert.match(w, /git push origin HEAD:fix/);
  assert.doesNotMatch(whereText({ cwd: '/code/pay', prBranch: 'fix', level: 'edit' }), /git push/);
  assert.doesNotMatch(w, /Other agents/);
  assert.match(whereText({ cwd: '/code/pay', others: ['CI fixer', 'Investigator'], level: 'edit' }), /Other agents \(CI fixer, Investigator\) are working in this same folder right now\. Don't switch branches/);
});

/** A git repo with one commit and an origin that has a branch "fix/retry". */
function makeRepo() {
  const root = mkdtempSync(join(tmpdir(), 'td-agent-'));
  const origin = join(root, 'origin.git'), repo = join(root, 'repo');
  const g = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString();
  execFileSync('git', ['init', '-q', '--bare', origin]);
  execFileSync('git', ['init', '-q', '-b', 'main', repo]);
  g(repo, 'config', 'user.email', 't@t'); g(repo, 'config', 'user.name', 't');
  writeFileSync(join(repo, 'a.txt'), 'hi\n');
  g(repo, 'add', '.'); g(repo, 'commit', '-qm', 'one');
  g(repo, 'remote', 'add', 'origin', origin);
  g(repo, 'push', '-q', 'origin', 'main');
  g(repo, 'checkout', '-qb', 'fix/retry'); writeFileSync(join(repo, 'b.txt'), 'b\n'); g(repo, 'add', '.'); g(repo, 'commit', '-qm', 'two'); g(repo, 'push', '-q', 'origin', 'fix/retry');
  g(repo, 'checkout', '-q', 'main');
  return { root, repo };
}

async function until(id, ok, ms = 15000) {
  const end = Date.now() + ms;
  for (;;) {
    const st = agentStatus([id]).runs[id];
    if (st && ok(st)) return st;
    if (Date.now() > end) throw new Error(`Timed out; last state ${JSON.stringify(st)}`);
    await sleep(150);
  }
}

test('a run works right in the folder, is told the PR branch, reports steps, can be replied to and removed', async () => {
  const { root, repo } = makeRepo();
  process.env.TABDESK_AGENTS_DIR = join(root, 'agents');
  process.env.TABDESK_CLAUDE = fakeClaude();
  process.env.FAKE_CLAUDE_LOG = join(root, 'claude.log');
  const f = await agentFolder(repo);
  assert.equal(f.git, true);
  assert.equal(f.branch, 'main');
  assert.equal((await agentFolder('/nope/never')).exists, false);

  const r = await handle({ id: 1, type: 'agent-start', run: { id: 'run0001', folder: repo, model: 'sonnet', effort: 'high', level: 'push', branch: 'fix/retry', system: 'You fix CI.', task: 'Fix the test, ask me', minutes: 5, usd: 2, name: 'CI fixer' } });
  assert.equal(r.ok, true, r.message);
  assert.equal(r.run.worktree, '', 'no worktree');
  assert.equal(r.run.cwd, repo);
  const st = await until('run0001', s => !['starting', 'running'].includes(s.status));
  assert.equal(st.status, 'needs_you', st.error);
  assert.equal(st.question, 'Where should STRIPE_TEST_KEY come from?');
  assert.ok(st.steps.some(x => x.text === 'Read a.txt'));
  assert.ok(st.steps.some(x => x.text === 'Wrote notes.txt'));
  assert.ok(st.steps.some(x => x.failed && x.denied), 'the denied push shows as a denied step');
  assert.deepEqual(st.files, ['notes.txt']);
  assert.equal(st.costUsd, 0.12);
  // It worked right in the folder; no worktree was made.
  assert.ok(existsSync(join(repo, 'notes.txt')));
  assert.ok(!existsSync(join(root, 'agents', 'run0001', 'work')));
  assert.equal(execFileSync('git', ['worktree', 'list'], { cwd: repo }).toString().trim().split('\n').length, 1);
  const sys = readFileSync(join(root, 'agents', 'run0001', 'system.txt'), 'utf8');
  assert.match(sys, /You fix CI\.[\s\S]*git checkout fix\/retry[\s\S]*git push origin HEAD:fix\/retry/);
  const log0 = JSON.parse(readFileSync(process.env.FAKE_CLAUDE_LOG, 'utf8').trim().split('\n')[0]);
  assert.equal(log0.cwd, repo);
  const first = JSON.parse(readFileSync(process.env.FAKE_CLAUDE_LOG, 'utf8').trim().split('\n')[0]);
  assert.equal(first.args[first.args.indexOf('--model') + 1], 'sonnet');
  assert.equal(first.args[first.args.indexOf('--effort') + 1], 'high');

  // Reply: the same session, resumed.
  const rp = await agentReply('run0001', 'Skip the e2e run');
  assert.equal(rp.ok, true, rp.message);
  const st2 = await until('run0001', s => s.status === 'done');
  assert.ok(st2.steps.some(x => x.kind === 'you' && x.text === 'Skip the e2e run'));
  assert.ok(Math.abs(st2.costUsd - 0.24) < 1e-9, 'Claude Code’s total for a resumed session already has the first turn: not counted twice');
  const second = JSON.parse(readFileSync(process.env.FAKE_CLAUDE_LOG, 'utf8').trim().split('\n')[1]);
  assert.equal(second.args[second.args.indexOf('--resume') + 1], st.sessionId);

  // Remove: forgets the run; the folder and its changes stay.
  const rm = await agentRemove('run0001');
  assert.equal(rm.kept, '');
  assert.ok(existsSync(join(repo, 'notes.txt')));
  assert.equal(agentStatus(['run0001']).runs.run0001, null);
});

test('a chat: a message while it works joins its turn, a later one continues it, and what it may do can change between answers', async () => {
  const { root, repo } = makeRepo();
  process.env.TABDESK_AGENTS_DIR = join(root, 'agents');
  process.env.TABDESK_CLAUDE = fakeClaude();
  process.env.FAKE_CLAUDE_LOG = join(root, 'claude.log');
  assert.equal((await agentStart({ id: 'chat0001', folder: repo, level: 'read', branch: 'fix/retry', system: 'Be brief.', task: 'slow look', minutes: 5 })).ok, true);
  await until('chat0001', s => s.steps.length >= 4);
  assert.equal((await agentSay('chat0001', { id: 'm2', text: 'x', level: 'edit' })).code, 'busy', 'not in the middle of an answer');
  assert.equal((await agentSay('chat0001', { id: 'm2', text: 'x', level: 'read', model: 'opus' })).code, 'busy', 'nor its model');
  const joined = await agentSay('chat0001', { id: 'm2', text: 'look at the tests too', level: 'read' });
  assert.equal(joined.joined, true);
  let st = await until('chat0001', s => s.status === 'done');
  assert.deepEqual(st.taken, ['m2']);
  assert.equal(st.answered, 1, 'one answer to both');
  assert.match(st.answers[0].text, /slow look\s+Also read: look at the tests too/);
  assert.ok(st.answers[0].count >= 9 && st.answers[0].steps.length === st.answers[0].count);
  assert.equal(st.answers[0].level, 'read');
  const sys = () => readFileSync(join(root, 'agents', 'chat0001', 'system.txt'), 'utf8');
  assert.match(sys(), /^Be brief\.[\s\S]*you may only look[\s\S]*git show origin\/fix\/retry/);

  assert.equal((await agentSay('chat0001', { id: 'm3', text: 'why?', level: 'push', model: 'x; rm' })).code, 'model');
  assert.equal((await agentSay('chat0001', { id: 'm3', text: 'why?', level: 'push', model: 'opus' })).ok, true);
  st = await until('chat0001', s => s.status === 'done' && s.answered === 2);
  assert.match(st.answers[1].text, /\| SAVE10 \+ SHIP5 \|/, 'the whole answer, line breaks and all');
  assert.equal(st.answers[1].level, 'push');
  assert.doesNotMatch(sys(), /only look/);
  assert.match(sys(), /git push origin HEAD:fix\/retry/);
  const calls = readFileSync(process.env.FAKE_CLAUDE_LOG, 'utf8').trim().split('\n').map(l => JSON.parse(l).args);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map(c => c[c.indexOf('--model') + 1]), ['sonnet', 'opus'], 'the same session goes on with another model');
  assert.equal(calls[0][calls[0].indexOf('--permission-mode') + 1], 'dontAsk');
  assert.equal(calls[1][calls[1].indexOf('--permission-mode') + 1], 'acceptEdits');

  // Two at once on an idle run: nothing is lost, whichever turn takes them.
  await Promise.all([agentSay('chat0001', { id: 'm4', text: 'slow one' }), agentSay('chat0001', { id: 'm5', text: 'and two' })]);
  st = await until('chat0001', s => s.status === 'done' && s.taken.includes('m4') && s.taken.includes('m5'));
  assert.match(readFileSync(join(root, 'agents', 'chat0001', 'events.jsonl'), 'utf8'), /slow one[\s\S]*and two/);

  // A failure is an answer too.
  await agentSay('chat0001', { id: 'm6', text: 'fail now' });
  st = await until('chat0001', s => s.status === 'failed');
  assert.equal(st.answers.at(-1).text, '');
  assert.match(st.answers.at(-1).error, /busy|overloaded/i);
});

test('a run can be stopped, a failed run says why, and bad requests are refused', async () => {
  const { root, repo } = makeRepo();
  process.env.TABDESK_AGENTS_DIR = join(root, 'agents');
  process.env.TABDESK_CLAUDE = fakeClaude();
  const r = await agentStart({ id: 'run0002', folder: repo, model: 'haiku', level: 'edit', task: 'sleep please', minutes: 5 });
  assert.equal(r.ok, true, r.message);
  await until('run0002', s => s.status === 'running' && s.steps.length >= 3);
  agentStop('run0002');
  const st = await until('run0002', s => s.status === 'stopped');
  assert.equal(st.error, 'Stopped by you.');
  assert.equal((await agentRemove('run0002')).kept, '');

  const f = await agentStart({ id: 'run0003', folder: repo, model: 'haiku', level: 'edit', task: 'fail now', others: ['CI fixer'] });
  assert.equal(f.ok, true);
  const fs = await until('run0003', s => s.status === 'failed');
  assert.match(fs.error, /busy|overloaded/i);
  assert.match(readFileSync(join(root, 'agents', 'run0003', 'system.txt'), 'utf8'), /Other agents \(CI fixer\)/);

  assert.equal((await agentStart({ id: 'BAD ID', folder: repo, task: 'x' })).code, 'bad-request');
  assert.equal((await agentStart({ id: 'run0004', folder: join(root, 'missing'), task: 'x' })).code, 'folder');
  assert.equal((await agentStart({ id: 'run0005', folder: repo, task: '' })).code, 'bad-request');
  assert.equal((await agentStart({ id: 'run0006', folder: repo, task: 'x', model: 'a b' })).code, 'model');
  assert.equal((await agentReply('run0003', '')).code, 'bad-request');
});

test('images and a long chat come along as files: shown to the model, or there to open', async () => {
  const { root, repo } = makeRepo();
  process.env.TABDESK_AGENTS_DIR = join(root, 'agents');
  process.env.TABDESK_CLAUDE = fakeClaude();
  const data = Buffer.from('x'.repeat(3000)).toString('base64'), dir = join(root, 'agents', 'pics0001');
  await agentStart({ id: 'pics0001', folder: repo, level: 'read', task: 'look\ntabdesk-file:chat.md', minutes: 5, files: [{ name: 'a1.png', data, show: true }, { name: 'b2.jpg', data }, { name: 'chat.md', text: 'All of it' }, { name: '../evil.png', data }] });
  let st = await until('pics0001', s => s.status === 'done');
  assert.match(st.answers[0].text, /1 image: image\/png/);
  assert.equal(readFileSync(join(dir, 'files', 'chat.md'), 'utf8'), 'All of it');
  assert.ok(readFileSync(join(dir, 'prompt.txt'), 'utf8').includes(join(dir, 'files', 'chat.md')));
  assert.deepEqual(readdirSync(join(dir, 'files')).sort(), ['a1.png', 'b2.jpg', 'chat.md']);
  assert.ok(!readFileSync(join(dir, 'events.jsonl'), 'utf8').includes(data), 'the log stays small');
  await agentSay('pics0001', { id: 'm2', text: 'slow and this?' });
  await until('pics0001', s => s.status === 'running');
  await agentSay('pics0001', { id: 'm3', text: 'and that', files: [{ name: 'c3.webp', data, show: true }] });
  st = await until('pics0001', s => s.status === 'done' && s.taken.includes('m3'));
  assert.match(st.answers.at(-1).text, /and that \(1 image: image\/webp\)/);
});

test('foldEvent: how much of its context an agent has used, and what each answer cost', () => {
  const say = (usage, o = {}) => ({ type: 'assistant', parent_tool_use_id: null, message: { content: [{ type: 'text', text: 'Hi' }], usage }, ...o });
  let s = agentState({ id: 'abcdef', sessionId: 'S', cwd: '/w', folder: '/f' });
  s = foldEvent(s, { type: 'system', subtype: 'init', session_id: 'S', model: 'claude-sonnet-5-6' });
  s = foldEvent(s, say({ input_tokens: 5, cache_read_input_tokens: 20000, cache_creation_input_tokens: 900, output_tokens: 1 }));
  assert.equal(s.context, 20906);
  assert.equal(s.firstInput, 20905, 'all it read to start, without what it wrote');
  assert.equal(foldEvent(s, say({ input_tokens: 5, cache_read_input_tokens: 30000 })).firstInput, 20905, 'later reads don’t change it');
  assert.equal(foldEvent({ ...s, firstInput: undefined }, say({ input_tokens: 40000 })).firstInput, undefined, 'a session an older helper started is past its first input');
  s = foldEvent(s, say({ input_tokens: 90000 }, { parent_tool_use_id: 't1' }));
  assert.equal(s.context, 20906, 'a helper agent has a context of its own');
  s = foldEvent(s, say({ input_tokens: 0, output_tokens: 0 }));
  assert.equal(s.context, 20906, 'Claude Code’s own error messages count nothing');
  s = foldEvent(s, { type: 'result', result: 'Hi', num_turns: 1, total_cost_usd: 0.06, session_id: 'S', modelUsage: { 'claude-haiku-5-5': { contextWindow: 200000 }, 'claude-sonnet-5-6': { contextWindow: 1000000 } } });
  assert.equal(s.window, 1000000, 'the window of the model it runs on');
  assert.equal(s.answers.at(-1).cost, 0.06);
  s = foldEvent({ ...s, costBefore: 0.06 }, { type: 'result', result: 'More', num_turns: 1, total_cost_usd: 0.1, session_id: 'S' });
  assert.ok(Math.abs(s.answers.at(-1).cost - 0.04) < 1e-9, 'a later answer costs what it added');
  assert.equal(s.window, 1000000);
});

/* ---------- worktrees ---------- */

const gitIn = (cwd, ...a) => execFileSync('git', a, { cwd, stdio: 'pipe' }).toString().trim();
function treeSetup() {
  const { root, repo: made } = makeRepo(), repo = realpathSync(made);
  process.env.TABDESK_AGENTS_DIR = join(root, 'agents');
  process.env.TABDESK_CLAUDE = fakeClaude();
  process.env.FAKE_CLAUDE_LOG = join(root, 'claude.log');
  gitIn(repo, 'push', '-q', 'origin', 'main');
  gitIn(repo, 'fetch', '-q', 'origin');
  return { root, repo, at: n => join(repo, '.claude', 'worktrees', n), log: () => readFileSync(process.env.FAKE_CLAUDE_LOG, 'utf8').trim().split('\n').map(l => JSON.parse(l)) };
}
const over = s => !['starting', 'running'].includes(s.status);

test('a run in a worktree: Claude Code makes it, the reply goes back into it, and the person’s folder stays as it was', async () => {
  const { root, repo, at, log } = treeSetup();
  mkdirSync(join(repo, 'pkg')); writeFileSync(join(repo, 'pkg', 'x'), 'x');
  const before = gitIn(repo, 'status', '--porcelain');
  const r = await agentStart({ id: 'tree0001', folder: join(repo, 'pkg'), level: 'edit', system: 'S', task: 'look', tree: { name: 'fix-cart-ab12c', pr: null } });
  assert.equal(r.ok, true, r.message);
  assert.deepEqual([r.run.tree, r.run.cwd], ['fix-cart-ab12c', at('fix-cart-ab12c')], 'known at once');
  const st = await until('tree0001', over);
  assert.equal(st.status, 'done', st.error);
  assert.deepEqual(st.files, ['notes.txt'], 'files are named from the worktree');
  assert.ok(existsSync(join(at('fix-cart-ab12c'), 'notes.txt')) && !existsSync(join(repo, 'pkg', 'notes.txt')));
  assert.equal(gitIn(repo, 'status', '--porcelain'), before, 'the worktree doesn’t show in git status');
  const sys = readFileSync(join(root, 'agents', 'tree0001', 'system.txt'), 'utf8');
  assert.match(sys, /branch worktree-fix-cart-ab12c[\s\S]*about the folder pkg[\s\S]*Commit your work/);
  assert.doesNotMatch(sys, /right in the person's own folder/);
  assert.equal((await agentReply('tree0001', 'more')).ok, true);
  assert.equal((await until('tree0001', over)).cwd, at('fix-cart-ab12c'));
  const [first, second] = log();
  assert.equal(first.args[first.args.indexOf('--worktree') + 1], 'fix-cart-ab12c');
  assert.ok(!second.args.includes('--worktree') && second.args.includes('--resume'));
  assert.equal(readFileSync(join(repo, '.git', 'info', 'exclude'), 'utf8').match(/\.claude\/worktrees\//g).length, 1, 'said once');
});

test('two agents that start in one new worktree at the same moment share it', async () => {
  const { at } = treeSetup();
  const tree = { name: 'both-1', pr: null };
  const repo = dirname(dirname(dirname(at('x'))));
  const rs = await Promise.all(['same0001', 'same0002'].map(id => agentStart({ id, folder: repo, level: 'read', system: '', task: 'look', tree })));
  assert.ok(rs.every(r => r.ok && r.run.tree === 'both-1'));
  for (const id of ['same0001', 'same0002']) { const st = await until(id, over); assert.equal(st.status, 'done', st.error); assert.equal(st.cwd, at('both-1')); }
});

test('removing a worktree: never with uncommitted work or a session in it; its branch stays and its name isn’t used again', async () => {
  const { repo, at } = treeSetup();
  const start = id => agentStart({ id, folder: repo, level: 'edit', system: '', task: 'look', tree: { name: 'gone-1', pr: null } });
  await start('rem00001'); await until('rem00001', over);
  const no = await treeRemove(repo, 'gone-1');
  assert.equal(no.ok, false); assert.match(no.message, /uncommitted changes/);
  gitIn(at('gone-1'), 'add', '.'); gitIn(at('gone-1'), 'commit', '-qm', 'work');
  const work = gitIn(at('gone-1'), 'rev-parse', 'HEAD');
  // A folder Claude Code linked from the main checkout isn't work.
  mkdirSync(join(repo, 'node_modules')); symlinkSync(join(repo, 'node_modules'), join(at('gone-1'), 'node_modules'));
  gitIn(repo, 'worktree', 'unlock', at('gone-1')); gitIn(repo, 'worktree', 'lock', '--reason', `claude session gone-1 (pid ${process.pid} start 1)`, at('gone-1'));
  assert.equal((await treeRemove(repo, 'gone-1')).code, 'busy', 'a session is using it');
  gitIn(repo, 'worktree', 'unlock', at('gone-1')); gitIn(repo, 'worktree', 'lock', '--reason', 'mine', at('gone-1'));
  assert.match((await treeRemove(repo, 'gone-1')).message, /locked \(mine\)/);
  gitIn(repo, 'worktree', 'unlock', at('gone-1'));
  assert.deepEqual(await treeRemove(repo, 'gone-1'), { ok: true, branch: 'worktree-gone-1' });
  assert.ok(!existsSync(at('gone-1')) && existsSync(join(repo, 'node_modules')));
  assert.equal(gitIn(repo, 'rev-parse', 'worktree-gone-1'), work);
  assert.equal((await agentSay('rem00001', { text: 'more' })).code, 'gone', 'not on in the person’s folder');
  const again = await start('rem00002');
  assert.equal(again.run.tree, 'gone-1-2');
  await until('rem00002', over);
  assert.equal(gitIn(repo, 'rev-parse', 'worktree-gone-1'), work, 'the work is still on its branch');
  assert.equal((await treeRemove(repo, '../x')).ok, false);
  // Commits on no branch would be lost.
  rmSync(join(at('gone-1-2'), 'notes.txt'));
  gitIn(at('gone-1-2'), 'checkout', '-q', '--detach'); gitIn(at('gone-1-2'), 'commit', '-q', '--allow-empty', '-m', 'loose');
  assert.match((await treeRemove(repo, 'gone-1-2')).message, /on no branch/);
});

test('a pull request’s worktree starts from it, only in its own repo; a folder without git is used as it is', async () => {
  const { root, repo, at } = treeSetup();
  // An origin whose address reads as GitHub's, on this computer.
  const hub = join(root, 'github.com', 'acme', 'app.git');
  gitIn(repo, 'clone', '-q', '--bare', gitIn(repo, 'remote', 'get-url', 'origin'), hub); gitIn(repo, 'remote', 'set-url', 'origin', hub);
  gitIn(repo, 'push', '-q', 'origin', 'origin/fix/retry:refs/pull/12/head');
  const start = (id, name, pr, folder = repo) => agentStart({ id, folder, level: 'push', branch: 'fix/retry', system: '', task: 'look', tree: { name, pr } });
  const other = await start('pull0000', 'card-0', { repo: 'acme/web', number: 12 });
  assert.equal(other.run.tree, 'card-0', 'a pull request of another repo');
  await until('pull0000', over);
  assert.match(readFileSync(join(root, 'agents', 'pull0000', 'system.txt'), 'utf8'), /git checkout -b worktree-card-0-pr origin\/fix\/retry/);
  const mine = await start('pull0001', 'card-1', { repo: 'Acme/app', number: 12 });
  assert.equal(mine.run.tree, 'pr-12');
  assert.equal((await until('pull0001', over)).status, 'done');
  assert.ok(existsSync(join(at('pr-12'), 'b.txt')), 'the pull request’s files');
  // Another card on the same pull request gets a worktree of its own; the card's next agent the same one, as it is.
  assert.equal((await start('pull0003', 'card-3', { repo: 'acme/app', number: 12 })).run.tree, 'card-3');
  assert.equal((await start('pull0004', 'pr-12', null)).run.tree, 'pr-12');
  await until('pull0003', over); await until('pull0004', over);
  assert.equal(JSON.parse(readFileSync(join(root, 'agents', 'pull0004', 'settings.json'), 'utf8')).worktree.baseRef, 'head');
  assert.match(readFileSync(join(root, 'agents', 'pull0001', 'system.txt'), 'utf8'), /git merge --ff-only origin\/fix\/retry[\s\S]*HEAD:fix\/retry/);
  const plain = mkdtempSync(join(tmpdir(), 'tabdesk-plain-'));
  const p = await start('pull0002', 'card-2', null, plain);
  assert.deepEqual([p.run.tree, p.run.cwd], ['', plain]);
  await until('pull0002', over);
  assert.ok(existsSync(join(plain, 'notes.txt')));
});

test('a worktree that can’t be made fails the run with the reason, and never falls back to the folder', async () => {
  const { root, repo } = treeSetup();
  process.env.FAKE_CLAUDE_NO_TREE = join(root, 'claude.log');
  try {
    assert.equal((await agentStart({ id: 'nope0001', folder: repo, level: 'edit', system: '', task: 'look', tree: { name: 'nope-1', pr: null } })).ok, true);
    const st = await until('nope0001', over);
    assert.deepEqual([st.status, st.treeFailed], ['failed', true]);
    assert.match(st.error, /Error creating worktree: fatal: unable to checkout/);
    assert.ok(!existsSync(join(repo, 'notes.txt')));
    assert.equal((await agentSay('nope0001', { text: 'again' })).code, 'gone');
  } finally { delete process.env.FAKE_CLAUDE_NO_TREE; }
});
