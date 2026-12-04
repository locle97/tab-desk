import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePrUrl, prsOfTabs, prTabChanges, faviconCi, parseSonar, sonarOf, ciOf, threadsOf, summarizePr, ciShort, ciLine, sonarLine, badgeTip, commentsUrl } from '../src/lib/pr.js';
import { ghArgs, trimGh, PR_BADGE_QUERY } from '../native-host/tab-desk-claude-host.mjs';

test('parsePrUrl: any page of a PR, nothing else', () => {
  assert.deepEqual(parsePrUrl('https://github.com/acme/web/pull/142'), { repo: 'acme/web', number: 142, key: 'acme/web#142', url: 'https://github.com/acme/web/pull/142' });
  assert.equal(parsePrUrl('https://github.com/acme/web/pull/142/files?w=1').number, 142);
  assert.equal(parsePrUrl('https://github.com/Acme/Web/pull/7#discussion_r1').key, 'acme/web#7');
  for (const u of ['https://github.com/acme/web/pulls', 'https://github.com/acme/web/issues/3', 'https://gitlab.com/acme/web/pull/3', 'https://github.com/acme/web/pull/12abc', '', null]) assert.equal(parsePrUrl(u), null, String(u));
});

test('prsOfTabs: several PRs in one group, once each, most recently used first', () => {
  const tabs = [
    { id: 1, url: 'https://github.com/acme/web/pull/142', lastAccessed: 100, favIconUrl: 'https://github.githubassets.com/favicons/favicon-failure.svg' },
    { id: 2, url: 'https://preview.acme.dev/', lastAccessed: 900 },
    { id: 3, url: 'https://github.com/acme/api/pull/9/files', lastAccessed: 300 },
    { id: 4, url: 'https://github.com/acme/web/pull/142/checks', lastAccessed: 500 },
    { id: 5, url: 'https://github.com/acme/web/pull/150', lastAccessed: 50 },
  ];
  const prs = prsOfTabs(tabs);
  assert.deepEqual(prs.map(p => p.key), ['acme/web#142', 'acme/api#9', 'acme/web#150']);
  assert.deepEqual(prs[0].tabIds, [1, 4]);
  assert.equal(prs[0].tabId, 4, 'the most recently used tab of that PR');
  assert.deepEqual(prsOfTabs([]), []);
});

test('faviconCi reads GitHub’s status favicons', () => {
  assert.equal(faviconCi('https://github.githubassets.com/favicons/favicon-success.svg'), 'pass');
  assert.equal(faviconCi('https://github.githubassets.com/favicons/favicon-failure.svg'), 'fail');
  assert.equal(faviconCi('https://github.githubassets.com/favicons/favicon-pending.svg'), 'run');
  assert.equal(faviconCi('https://github.githubassets.com/favicons/favicon.svg'), null);
});

const SONAR_NEW = `## ![Quality Gate Passed](https://sonarsource.github.io/sonarcloud-github-static-resources/v2/checks/QualityGateBadge/qg-passed-20px.png 'Quality Gate Passed') **Quality Gate passed**
Issues
![](https://sonarsource.github.io/sonarcloud-github-static-resources/v2/common/passed-16px.png '') [3 New issues](https://sonarcloud.io/project/issues?id=acme_web&pullRequest=142&issueStatuses=OPEN,CONFIRMED&sinceLeakPeriod=true)
![](https://sonarsource.github.io/sonarcloud-github-static-resources/v2/common/accepted-16px.png '') [0 Accepted issues](https://sonarcloud.io/project/issues?id=acme_web&pullRequest=142&issueStatuses=ACCEPTED)

Measures
![](https://sonarsource.github.io/sonarcloud-github-static-resources/v2/common/passed-16px.png '') [1 Security Hotspot](https://sonarcloud.io/project/security_hotspots?id=acme_web&pullRequest=142&issueStatuses=OPEN,CONFIRMED&sinceLeakPeriod=true)
![](https://sonarsource.github.io/sonarcloud-github-static-resources/v2/common/passed-16px.png '') [78.5% Coverage on New Code](https://sonarcloud.io/component_measures?id=acme_web&pullRequest=142&metric=new_coverage&view=list)
![](https://sonarsource.github.io/sonarcloud-github-static-resources/v2/common/passed-16px.png '') [0.0% Duplication on New Code](https://sonarcloud.io/component_measures?id=acme_web&pullRequest=142&metric=new_duplicated_lines_density&view=list)`;

const SONAR_OLD = `SonarCloud Quality Gate failed.
[![Bug](https://sonarsource.github.io/sonarcloud-github-static-resources/v2/common/bug-16px.png 'Bug')](https://sonarcloud.io/project/issues) [2 Bugs](https://sonarcloud.io/project/issues)
[![Vulnerability](https://x/vulnerability-16px.png 'Vulnerability')](https://x) [0 Vulnerabilities](https://x)
[![Security Hotspot](https://x)](https://x) [0 Security Hotspots](https://x)
[![Code Smell](https://x)](https://x) [12 Code Smells](https://x)
[60.2% Coverage](https://x)`;

test('parseSonar: the current wording (new and accepted issues)', () => {
  const s = parseSonar(SONAR_NEW);
  assert.equal(s.issues, 3);
  assert.equal(s.gate, 'passed');
  assert.equal(s.accepted, 0);
  assert.equal(s.hotspots, 1);
  assert.equal(s.coverage, 78.5);
  assert.equal(s.duplication, 0);
});

test('parseSonar: the older wording (bugs, vulnerabilities, code smells) adds up', () => {
  const s = parseSonar(SONAR_OLD);
  assert.equal(s.issues, 14);
  assert.equal(s.gate, 'failed');
  assert.deepEqual([s.bugs, s.vulns, s.smells, s.hotspots], [2, 0, 12, 0]);
  assert.equal(parseSonar('1 New issue').issues, 1);
  assert.equal(parseSonar('Nothing to see'), null);
});

test('sonarOf: the check run first, its conclusion when the text has no gate, a bot comment as the fallback', () => {
  const run = { __typename: 'CheckRun', name: 'SonarCloud Code Analysis', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://sonarcloud.io/x', title: '', summary: '[5 New issues](https://x)' };
  const s = sonarOf([{ __typename: 'CheckRun', name: 'build', status: 'COMPLETED', conclusion: 'SUCCESS' }, run]);
  assert.deepEqual([s.issues, s.gate, s.url, s.running], [5, 'failed', 'https://sonarcloud.io/x', false]);
  assert.equal(sonarOf([{ ...run, status: 'IN_PROGRESS', conclusion: null, summary: '' }]).running, true);
  const st = sonarOf([{ __typename: 'StatusContext', context: 'sonarqube', state: 'SUCCESS', description: 'Quality Gate passed', targetUrl: 'https://sq/x' }]);
  assert.deepEqual([st.gate, st.url], ['passed', 'https://sq/x']);
  const bot = sonarOf([], [{ author: { login: 'someone' }, body: '9 New issues' }, { author: { login: 'sonarqubecloud' }, body: SONAR_NEW, url: 'https://github.com/c/1' }]);
  assert.deepEqual([bot.issues, bot.url], [3, 'https://github.com/c/1']);
  assert.equal(sonarOf([{ __typename: 'CheckRun', name: 'lint', status: 'COMPLETED', conclusion: 'SUCCESS' }], []), null);
});

test('ciOf: failed beats running beats passed; statuses count too', () => {
  const c = ciOf([
    { __typename: 'CheckRun', name: 'unit', status: 'COMPLETED', conclusion: 'SUCCESS' },
    { __typename: 'CheckRun', name: 'e2e', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://g/e2e', checkSuite: { workflowRun: { workflow: { name: 'CI' } } } },
    { __typename: 'CheckRun', name: 'lint', status: 'IN_PROGRESS', conclusion: null },
    { __typename: 'CheckRun', name: 'docs', status: 'COMPLETED', conclusion: 'SKIPPED' },
    { __typename: 'StatusContext', context: 'ci/circleci', state: 'ERROR', targetUrl: 'https://c' },
  ]);
  assert.deepEqual([c.state, c.total, c.passed, c.failed, c.running], ['fail', 5, 2, 2, 1]);
  assert.equal(c.checks[1].name, 'CI / e2e');
  assert.equal(ciOf([{ __typename: 'CheckRun', name: 'x', status: 'QUEUED' }]).state, 'run');
  assert.equal(ciOf([{ __typename: 'StatusContext', context: 'x', state: 'SUCCESS' }]).state, 'pass');
  assert.equal(ciOf([]).state, 'none');
});

test('threadsOf: only unresolved threads, outdated ones included, newest first', () => {
  const t = threadsOf([
    { isResolved: true, path: 'a.js', comments: { nodes: [{ author: { login: 'x' }, body: 'done', createdAt: '2026-12-01T00:00:00Z' }] } },
    { isResolved: false, isOutdated: true, path: 'src/b.ts', line: null, originalLine: 4, comments: { nodes: [{ author: { login: 'mai-t' }, body: '\n\nMissing await\nhere', url: 'https://g/1', createdAt: '2026-12-01T00:00:00Z' }] } },
    { isResolved: false, path: 'src/c.ts', line: 48, comments: { nodes: [{ author: { login: 'copilot' }, body: 'Handle 409', url: 'https://g/2', createdAt: '2026-12-02T00:00:00Z' }] } },
  ]);
  assert.equal(t.unresolved, 2);
  assert.deepEqual(t.items.map(i => [i.author, i.line, i.body, i.outdated]), [['copilot', 48, 'Handle 409', false], ['mai-t', 4, 'Missing await', true]]);
});

test('commentsUrl: the oldest unresolved thread on the current code, else the oldest, else Files changed', () => {
  const pr = 'https://github.com/acme/web/pull/142';
  const it = (n, at, outdated = false) => ({ url: `${pr}#discussion_r${n}`, at, outdated });
  assert.equal(commentsUrl(pr, { items: [it(3, 300), it(1, 100, true), it(2, 200)] }), `${pr}#discussion_r2`);
  assert.equal(commentsUrl(pr, { items: [it(5, 500, true), it(4, 400, true)] }), `${pr}#discussion_r4`);
  assert.equal(commentsUrl(pr, { unresolved: 0, items: [] }), `${pr}/files`);
  assert.equal(commentsUrl(pr, { items: [{ url: '', at: 1 }, { url: 'javascript:x', at: 2 }] }), `${pr}/files`, 'no usable link');
  assert.equal(commentsUrl(pr, undefined), `${pr}/files`);
});

const RAW = { data: { repository: { pullRequest: {
  number: 142, title: 'Checkout: one-page flow', url: 'https://github.com/acme/web/pull/142', state: 'OPEN', isDraft: false, headRefName: 'feat/x', baseRefName: 'main', author: { login: 'loc' },
  reviewThreads: { totalCount: 1, nodes: [{ isResolved: false, path: 'a.ts', line: 3, comments: { nodes: [{ author: { login: 'mai-t' }, body: 'Why?', url: 'u', createdAt: '2026-12-02T00:00:00Z' }] } }] },
  comments: { nodes: [] },
  commits: { nodes: [{ commit: { oid: 'abc', statusCheckRollup: { state: 'FAILURE', contexts: { nodes: [
    { __typename: 'CheckRun', name: 'e2e', status: 'COMPLETED', conclusion: 'FAILURE' },
    { __typename: 'CheckRun', name: 'SonarCloud Code Analysis', status: 'COMPLETED', conclusion: 'SUCCESS', title: 'Quality Gate passed', summary: SONAR_NEW },
  ] } } } }] },
} } } };

test('summarizePr: the badge’s data from the helper’s reply', () => {
  const d = summarizePr(RAW, 5);
  assert.deepEqual([d.number, d.state, d.ci.state, d.ci.failed, d.sonar.issues, d.sonar.gate, d.threads.unresolved, d.threadsCapped, d.at], [142, 'open', 'fail', 1, 3, 'passed', 1, false, 5]);
  assert.equal(summarizePr({ data: { repository: { pullRequest: { ...RAW.data.repository.pullRequest, isDraft: true } } } }).state, 'draft');
  assert.equal(summarizePr({ data: { repository: { pullRequest: { ...RAW.data.repository.pullRequest, state: 'MERGED' } } } }).state, 'merged');
  assert.equal(summarizePr({ data: { repository: { pullRequest: { number: 3, state: 'OPEN' } } } }).ci.state, 'none', 'no commits, no checks');
  assert.equal(summarizePr({ data: { repository: { pullRequest: null } } }), null);
  assert.equal(summarizePr(null), null);
});

test('words: short CI text, lines and the hover text', () => {
  const d = summarizePr(RAW);
  assert.equal(ciShort(d.ci), '1 failed');
  assert.equal(ciShort(d.ci, true), '1');
  assert.equal(ciShort({ state: 'run', passed: 4, failed: 1, total: 8 }), '5/8');
  assert.equal(ciShort({ state: 'pass' }), '');
  assert.equal(ciLine(d.ci), '1 of 2 checks failed');
  assert.equal(ciLine({ state: 'pass', total: 9 }), 'All 9 checks passed');
  assert.equal(sonarLine(d.sonar), '3 new issues · quality gate passed');
  const tip = badgeTip({ repo: 'acme/web', number: 142 }, d, { at: 1, ago: () => '2 min ago' });
  assert.match(tip, /Checkout: one-page flow/);
  assert.match(tip, /CI: 1 of 2 checks failed \(e2e\)/);
  assert.match(tip, /Sonar: 3 new issues/);
  assert.match(tip, /1 unresolved comment: mai-t/);
  assert.match(tip, /Read 2 min ago with gh/);
  assert.match(badgeTip({ repo: 'acme/web', number: 9, favIconUrl: 'favicon-success.svg' }, null), /CI: checks passed \(from the tab\)/);
});

test('helper: one fixed GraphQL read for a badge, with checked names', () => {
  assert.deepEqual(ghArgs({ kind: 'badge', repo: 'acme/web', number: 142 }), ['api', 'graphql', '-f', `query=${PR_BADGE_QUERY}`, '-f', 'owner=acme', '-f', 'name=web', '-F', 'number=142']);
  assert.doesNotMatch(PR_BADGE_QUERY, /["\n]/, 'one line without double quotes, for cmd.exe');
  for (const bad of [{ kind: 'badge', repo: 'acme/web', number: '1; rm' }, { kind: 'badge', repo: 'acme', number: 1 }, { kind: 'badge', repo: '../x/y', number: 1 }]) assert.equal(ghArgs(bad), null, JSON.stringify(bad));
});

test('helper: a badge reply keeps Sonar’s text and drops the rest', () => {
  const big = 'z'.repeat(9000);
  const raw = structuredClone(RAW);
  const pr = raw.data.repository.pullRequest;
  pr.commits.nodes[0].commit.statusCheckRollup.contexts.nodes[0].summary = big;
  pr.commits.nodes[0].commit.statusCheckRollup.contexts.nodes[1].summary = SONAR_NEW + big;
  pr.comments.nodes = [{ author: { login: 'loc' }, body: big }, { author: { login: 'sonarqubecloud' }, body: SONAR_NEW }];
  pr.reviewThreads.nodes[0].comments.nodes[0].body = big;
  const t = trimGh('badge', raw);
  const nodes = t.data.repository.pullRequest.commits.nodes[0].commit.statusCheckRollup.contexts.nodes;
  assert.equal(nodes[0].summary, '');
  assert.ok(nodes[1].summary.startsWith('## ') && nodes[1].summary.length <= 4001);
  assert.deepEqual(t.data.repository.pullRequest.comments.nodes.map(c => c.author.login), ['sonarqubecloud']);
  assert.ok(t.data.repository.pullRequest.reviewThreads.nodes[0].comments.nodes[0].body.length <= 401);
  assert.equal(summarizePr(t).sonar.issues, 3);
});

test('prTabChanges: read a PR again when its tab’s favicon or title changes, or you switch to it', () => {
  const sigs = new Map();
  const u = 'https://github.com/acme/web/pull/142';
  const tab = (o = {}) => ({ id: 1, url: u, title: 'Fix login · Pull Request #142', favIconUrl: 'favicon-pending.svg', status: 'complete', active: false, ...o });
  assert.deepEqual(prTabChanges(sigs, [tab(), { id: 2, url: 'https://example.com', title: 'x' }]), [], 'the first look only remembers');
  assert.deepEqual(prTabChanges(sigs, [tab()]), [], 'nothing changed');
  assert.deepEqual(prTabChanges(sigs, [tab({ favIconUrl: 'favicon-success.svg' })]), ['acme/web#142'], 'CI finished');
  assert.deepEqual(prTabChanges(sigs, [tab({ favIconUrl: 'favicon-success.svg', title: 'Fix login (merged)' })]), ['acme/web#142'], 'renamed or merged');
  assert.deepEqual(prTabChanges(sigs, [tab({ favIconUrl: 'favicon-success.svg', title: 'Fix login (merged)', active: true })]), ['acme/web#142'], 'you switched to it');
  assert.deepEqual(prTabChanges(sigs, [tab({ favIconUrl: 'favicon-success.svg', title: 'Fix login (merged)', active: true })]), [], 'staying on it is no change');
  assert.deepEqual(prTabChanges(sigs, [tab({ status: 'loading', favIconUrl: '', title: u, active: true })]), [], 'judged once loaded');
  assert.deepEqual(prTabChanges(sigs, [tab({ favIconUrl: 'favicon-success.svg', title: 'Fix login (merged)', active: true })]), [], 'a reload that changed nothing');
  assert.deepEqual(prTabChanges(sigs, [tab({ favIconUrl: 'favicon-failure.svg', title: 'Fix login (merged)', active: true })]), ['acme/web#142']);
});
