import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  cleanAgent, cleanAgents, DEFAULT_AGENTS, buildTask, contextLines, newRunId, mergeState, trimRuns, terminalCommand, runMeta, chipText, doingOf, doingDetail, notification, tokens, textTokens, imageTokens, MAX_RUNS, runsOfGroup, groupChipText, folderBusy,
} from '../src/lib/agents.js';

test('agents: nothing saved gives the starter agents; an empty list stays empty; bad values are cleaned', () => {
  assert.deepEqual(cleanAgents(undefined).map(a => a.name), DEFAULT_AGENTS.map(a => a.name));
  assert.deepEqual(cleanAgents([]), []);
  const a = cleanAgent({ name: ' Fixer ', model: 'opus; rm -rf /', level: 'root', effort: 'huge', minutes: 99999, usd: -4 }, 2);
  assert.equal(a.name, 'Fixer');
  assert.equal(a.model, 'sonnet', 'only plain model names');
  assert.equal(a.level, 'edit');
  assert.equal(a.effort, '', 'unknown effort falls back to the Settings one');
  assert.equal(a.minutes, 1440);
  assert.equal(a.usd, 0);
  const two = cleanAgents([{ name: 'A' }, { name: 'a' }, { name: '' }, { name: 'B', id: 'x' }, { name: 'C', id: 'x' }]);
  assert.deepEqual(two.map(x => x.name), ['A', 'B', 'C'], 'names are unique (case-insensitive), nameless ones dropped');
  assert.notEqual(two[1].id, two[2].id, 'ids are unique');
});

test('the prompt is the task, then the task’s addresses (not page text)', () => {
  const t = buildTask('Fix the check.', { group: 'Incident 4821', items: [
    { kind: 'pr', repo: 'acme/pay', number: 139, url: 'https://github.com/acme/pay/pull/139', head: 'fix/retry', base: 'main', title: 'Retry webhooks' },
    { kind: 'run', repo: 'acme/pay', run: '88231', url: 'https://github.com/acme/pay/actions/runs/88231' },
    { kind: 'tab', title: 'Logs', url: 'https://logs.example/x' },
  ] });
  assert.equal(t.split('\n')[0], 'Fix the check.');
  assert.match(t, /From Tab Desk, task “Incident 4821”:/);
  assert.match(t, /Pull request #139 in acme\/pay: https:\/\/github\.com\/acme\/pay\/pull\/139 \(branch fix\/retry into main\), “Retry webhooks”/);
  assert.match(t, /Actions run 88231/);
  assert.match(t, /A tab: “Logs” https:\/\/logs\.example\/x/);
  assert.equal(buildTask('Just this.'), 'Just this.');
  assert.deepEqual(contextLines([{ kind: 'summary', title: 'T', summary: 'S' }]), ['- Tab Desk’s summary of “T”: S']);
});

test('run ids, merged state, trimming and the terminal command', () => {
  assert.match(newRunId(), /^[a-z0-9]{6,24}$/);
  const r = mergeState({ id: 'x', name: 'A', status: 'starting' }, { status: 'running', steps: Array.from({ length: 120 }, (_, i) => ({ at: i, kind: 'run', text: `step ${i}`, tool: 't' })), secret: 1 });
  assert.equal(r.status, 'running');
  assert.equal(r.steps.length, 80, 'only the last steps are stored');
  assert.equal(r.steps[0].tool, undefined);
  assert.equal(r.secret, undefined);
  const many = Array.from({ length: MAX_RUNS + 5 }, (_, i) => ({ id: `r${i}`, created: i, status: i === 0 ? 'running' : 'done' }));
  const kept = trimRuns(many);
  assert.equal(kept.length, MAX_RUNS);
  assert.ok(kept.some(x => x.id === 'r0'), 'the oldest run is kept while it works');
  assert.equal(terminalCommand({ cwd: "/w/it's", sessionId: 'S' }), "cd '/w/it'\\''s' && claude --resume S");
  assert.equal(terminalCommand({ cwd: 'C:\\w', sessionId: 'S' }, 'win'), 'cd /d "C:\\w" && claude --resume S');
  assert.equal(terminalCommand({}), '');
});

test('what the row, the card and the notification say', () => {
  const now = 10 * 60000;
  assert.equal(runMeta({ status: 'running', created: 0, costUsd: 0.414 }, now), 'Working for 10 min · $0.41 so far');
  assert.equal(runMeta({ status: 'done', created: 0, endedAt: 6 * 60000, costUsd: 0.63 }, now), 'Finished 4 min ago · 6 min · $0.63');
  assert.equal(chipText({ name: 'CI fixer', status: 'running', steps: [{ at: 1, kind: 'run', text: 'Ran npm test' }] }), 'CI fixer · running tests');
  assert.equal(chipText({ name: 'CI fixer', status: 'needs_you' }), 'CI fixer needs you');
  const n = notification({ name: 'CI fixer', group: 'Incident', status: 'needs_you', question: 'Which key?' });
  assert.deepEqual(n, { title: 'CI fixer needs you · Incident', message: 'Which key?' });
  assert.equal(notification({ name: 'A', status: 'done', result: 'Fixed it.\nNEEDS YOU: nothing' }).message, 'Fixed it.');
  assert.equal(notification({ name: 'A', status: 'failed', error: 'Out of budget.' }).message, 'Out of budget.');
});

test('a task can have several runs: needs-you first, then working, then the rest, newest first', () => {
  const runs = [
    { id: 'a', group: 'T', status: 'done', created: 5, name: 'A' },
    { id: 'b', group: 'T', status: 'running', created: 3, name: 'B', now: 'Thinking…' },
    { id: 'c', group: 'T', status: 'needs_you', created: 1, name: 'C' },
    { id: 'd', group: 'T', status: 'running', created: 4, name: 'D' },
    { id: 'e', group: 'Other', status: 'running', created: 9, name: 'E' },
  ];
  assert.deepEqual(runsOfGroup(runs, 'T').map(r => r.id), ['c', 'd', 'b', 'a']);
  assert.deepEqual(runsOfGroup(runs, 'None'), []);
  const list = runsOfGroup(runs, 'T');
  assert.equal(groupChipText(list), 'C needs you', 'what waits for you comes first');
  assert.equal(groupChipText(list.slice(3)), 'A done');
  assert.equal(groupChipText(list.slice(1)), '2 agents working');
  assert.equal(groupChipText([]), '');
});

test('the agents working in a folder right now', () => {
  const runs = [
    { id: 'a', status: 'running', folder: '~/code/app', cwd: '/home/me/code/app', worktree: '', name: 'A' },
    { id: 'b', status: 'running', folder: '~/code/web', cwd: '/tmp/wt/b', worktree: '/tmp/wt/b', name: 'B' },
    { id: 'c', status: 'done', folder: '~/code/api', cwd: '/home/me/code/api', worktree: '', name: 'C' },
  ];
  assert.deepEqual(folderBusy(runs, '~/code/app/').map(r => r.id), ['a']);
  assert.deepEqual(folderBusy(runs, '/home/me/code/app').map(r => r.id), ['a']);
  assert.deepEqual(folderBusy([...runs, { id: 'd', status: 'starting', folder: '~/code/app', name: 'D' }], '~/code/app').map(r => r.id), ['a', 'd']);
  assert.deepEqual(folderBusy(runs, '~/code/web'), [], 'an old run in its own worktree');
  assert.deepEqual(folderBusy(runs, '~/code/api'), [], 'that one is done');
  assert.deepEqual(folderBusy(runs, ''), []);
});

test('quick delegate: presets fit the page, use your agent when you have it, and write the task', async () => {
  const Q = await import('../src/lib/quick-delegate.js');
  assert.deepEqual(Q.pageOf('https://github.com/acme/pay/pull/139/checks?x=1'), { kind: 'pr', repo: 'acme/pay', number: 139, url: 'https://github.com/acme/pay/pull/139' });
  assert.deepEqual(Q.pageOf('https://github.com/acme/pay/actions/runs/88231/job/5'), { kind: 'run', repo: 'acme/pay', run: '88231', url: 'https://github.com/acme/pay/actions/runs/88231' });
  assert.equal(Q.pageOf('https://example.com/'), null);
  assert.deepEqual(Q.presetsFor('https://github.com/acme/pay/pull/139').map(p => p.id), ['babysit', 'ci', 'review', 'why']);
  assert.deepEqual(Q.presetsFor('https://github.com/acme/pay/actions/runs/88231').map(p => p.id), ['ci', 'why']);
  assert.deepEqual(Q.presetsFor('https://example.com/'), []);
  const babysit = Q.presetById('babysit');
  const pr = Q.pageOf('https://github.com/acme/pay/pull/139');
  assert.match(babysit.task(pr), /Babysit pull request #139 in acme\/pay/);
  assert.match(babysit.task(pr), /gh pr checks 139 --watch/);
  assert.match(Q.presetById('ci').task(Q.pageOf('https://github.com/acme/pay/actions/runs/7')), /run 7 in acme\/pay/);
  // Your own agent (by id, or by the starter's name) wins; else the starter agent itself.
  const mine = cleanAgents([{ id: 'x1', name: 'PR Babysitter', model: 'opus', folder: '~/code/pay' }]);
  assert.equal(Q.agentFor(babysit, mine).model, 'opus');
  const starter = Q.agentFor(babysit, []);
  assert.equal(starter.name, 'PR babysitter');
  assert.equal(starter.level, 'push');
  assert.equal(starter.minutes, 120);
  assert.deepEqual(Q.itemOf(pr, { head: 'fix/x', base: 'main', title: 'T' }), { kind: 'pr', repo: 'acme/pay', number: 139, url: pr.url, head: 'fix/x', base: 'main', title: 'T' });
  assert.equal(Q.groupTitleFor(pr, { title: 'Retry payment webhooks' }), '#139 Retry payment webhooks');
  assert.equal(Q.groupTitleFor(Q.pageOf('https://github.com/a/b/actions/runs/9'), { title: 'CI' }), 'Run 9 · CI');
  assert.ok(Q.groupTitleFor(pr, { title: 'x'.repeat(80) }).length <= 50);
});

test('delegating a tab to an agent needs no task: its preset when the page fits, else its own job on the tab', async () => {
  const Q = await import('../src/lib/quick-delegate.js');
  const pr = { url: 'https://github.com/acme/pay/pull/139', title: 'Retry webhooks · PR #139' };
  const run = { url: 'https://github.com/acme/pay/actions/runs/7', title: 'CI' };
  const doc = { url: 'https://docs.example/x', title: 'Spec' };
  const [ci, review, babysit, inv] = ['ci-fixer', 'review-answerer', 'pr-babysitter', 'investigator'].map(id => cleanAgent(DEFAULT_AGENTS.find(a => a.id === id)));
  assert.match(Q.taskForTab(babysit, pr), /^Babysit pull request #139/);
  assert.match(Q.taskForTab(ci, run), /Fix the failure in GitHub Actions run 7/);
  assert.match(Q.taskForTab(review, pr), /Answer the unresolved review comments on pull request #139/);
  assert.match(Q.taskForTab(inv, run), /Find out why GitHub Actions run 7/);
  assert.match(Q.taskForTab(babysit, run), /Do what your instructions say for GitHub Actions run 7 in acme\/pay/, 'no babysit preset for a run');
  const mine = cleanAgent({ id: 'x', name: 'Docs writer' });
  assert.match(Q.taskForTab(mine, doc), /Do what your instructions say for the page “Spec” \(https:\/\/docs\.example\/x\)/);
  assert.match(Q.taskForTab(cleanAgent({ id: 'y', name: 'CI Fixer' }), pr), /Fix the failing checks on pull request #139/, 'your agent named like a starter gets its preset');
  assert.deepEqual(Q.tabItem(doc), { kind: 'tab', title: 'Spec', url: 'https://docs.example/x' });
});

test('what a working agent is doing, in a few words', () => {
  const run = (kind, text, more = {}) => ({ status: 'running', steps: [{ at: 5, kind, text }], ...more });
  const says = (kind, text) => [doingOf(run(kind, text)), doingDetail(run(kind, text))];
  assert.deepEqual(says('run', 'Ran cd web && CI=1 npm run test:unit -- cart | tail -5'), ['Running tests', 'cd web && CI=1 npm run test:unit -- cart | tail -5']);
  for (const [cmd, word] of [['npx tsc --noEmit', 'Checking the code'], ['npm ci', 'Installing packages'], ['npm run build', 'Building'], ['git log -3', 'Checking git'], ['git push origin fix', 'Pushing changes'],
    ['gh pr view 7', 'Checking GitHub'], ['cat test/pytest.ini', 'Reading files'], ['grep -rn "npm test" .', 'Searching files'], ['./deploy.sh', 'Running a command'], ['cd web', 'Running a command']]) assert.equal(says('run', `Ran ${cmd}`)[0], word, cmd);
  assert.deepEqual(says('read', 'Read src/cart.js'), ['Reading files', 'src/cart.js']);
  assert.deepEqual(says('edit', 'Edited src/pay/retry.ts'), ['Editing retry.ts', 'src/pay/retry.ts']);
  assert.equal(says('edit', 'Wrote src/a-very-long-file-name-for-a-card.ts')[0], 'Editing files');
  assert.deepEqual(says('other', 'Used mcp__claude_ai_jira__search_issues'), ['Using Jira', 'search issues']);
  assert.equal(says('web', 'Searched the web for “x”')[0], 'Searching the web');
  assert.equal(says('plan', 'Planned 3 steps')[0], 'Planning');

  const steps = [{ at: 5, kind: 'run', text: 'Ran npm test' }, { at: 6, kind: 'say', text: 'They pass.' }];
  assert.equal(doingOf({ status: 'running', now: 'Thinking…', steps }), 'Running tests', 'it stays while the agent thinks between steps');
  assert.equal(doingOf({ status: 'running', steps, answers: [{ at: 7 }] }), 'Thinking', 'a new turn starts without the last one’s step');
  assert.equal(doingOf({ status: 'starting', steps }), 'Starting');
  assert.equal(doingOf({ status: 'running', now: 'Stopping…', steps }), 'Stopping');
  assert.equal(doingOf({ status: 'done', steps }), '');
  assert.equal(doingDetail({ status: 'done', steps }), '');
  assert.equal(doingDetail(run('edit', 'Edited retry.ts')), '', 'the title has the file already');
});

test('token counts read short, and a run keeps its context from the helper', () => {
  assert.deepEqual([0, 400, 1499, 48210, 999700, 1000000, 1250000].map(tokens), ['0', '<1k', '1k', '48k', '1M', '1M', '1.3M']);
  const r = mergeState({ id: 'a' }, { status: 'running', context: 48210, firstInput: 14200, window: 200000 });
  assert.equal(r.firstInput, 14200);
  assert.deepEqual([r.context, r.window], [48210, 200000]);
});

test('textTokens and imageTokens: about what the model counts', () => {
  assert.equal(textTokens(''), 0);
  assert.equal(textTokens('a'.repeat(2700)), 1000);
  assert.equal(textTokens('Đăng nhập'), 5, 'accented letters weigh more');
  assert.equal(imageTokens({ w: 1280, h: 720 }), 46 * 26);
  assert.equal(imageTokens({ w: 2000, h: 2000 }), 4784);
});
