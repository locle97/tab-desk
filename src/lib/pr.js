// GitHub pull request badges: which PRs a group has, and what the helper's `gh` read about each one
// (CI, Sonar issues, unresolved review threads). Pure: no chrome.* or network here, so it can be unit
// tested in Node. Fetching and drawing live in ../pr-ui.js.

const PR_URL_RE = /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]{1,100})\/([A-Za-z0-9_.-]{1,100})\/pull\/(\d{1,10})(?:[/?#]|$)/;

/** The PR a GitHub address points at (any of its subpages): { repo, number, key, url } or null. */
export function parsePrUrl(url) {
  const m = PR_URL_RE.exec(String(url || ''));
  if (!m) return null;
  const repo = `${m[1]}/${m[2]}`;
  const number = +m[3];
  return { repo, number, key: prKey(repo, number), url: `https://github.com/${repo}/pull/${number}` };
}

export const prKey = (repo, number) => `${String(repo).toLowerCase()}#${number}`;

/**
 * Every PR the tabs point at, once each, the most recently used first. Several tabs on one PR (its
 * conversation and its files) count once. Each: { repo, number, key, url, tabIds, tabId, favIconUrl, lastAccessed }.
 */
export function prsOfTabs(tabs) {
  const by = new Map();
  for (const t of tabs || []) {
    const p = parsePrUrl(t.url || t.pendingUrl);
    if (!p) continue;
    const at = t.lastAccessed || 0;
    const cur = by.get(p.key);
    if (!cur) by.set(p.key, { ...p, tabIds: [t.id], tabId: t.id, favIconUrl: t.favIconUrl || '', lastAccessed: at });
    else {
      cur.tabIds.push(t.id);
      if (at > cur.lastAccessed) Object.assign(cur, { tabId: t.id, favIconUrl: t.favIconUrl || cur.favIconUrl, lastAccessed: at });
    }
  }
  return [...by.values()].sort((a, b) => b.lastAccessed - a.lastAccessed);
}

/** CI from a GitHub tab's favicon, which GitHub swaps to favicon-success / -failure / -pending. */
export function faviconCi(favIconUrl) {
  const f = String(favIconUrl || '');
  if (/favicon-success/.test(f)) return 'pass';
  if (/favicon-failure/.test(f)) return 'fail';
  if (/favicon-pending/.test(f)) return 'run';
  return null;
}

/* ---------- CI ---------- */

const FAILED = new Set(['FAILURE', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE', 'ERROR']);

/** One check run or commit status as { name, state: pass|fail|run, url, note }. */
function checkOf(c) {
  if (c?.__typename === 'StatusContext' || ('context' in (c || {}) && !('conclusion' in (c || {})))) {
    const s = String(c.state || '').toUpperCase();
    return { name: c.context || 'status', state: s === 'SUCCESS' ? 'pass' : FAILED.has(s) || s === 'FAILURE' ? 'fail' : 'run', url: c.targetUrl || '', note: c.description || '' };
  }
  const status = String(c?.status || '').toUpperCase();
  const concl = String(c?.conclusion || '').toUpperCase();
  const state = status && status !== 'COMPLETED' ? 'run' : FAILED.has(concl) ? 'fail' : concl ? 'pass' : 'run';
  const wf = c?.checkSuite?.workflowRun?.workflow?.name;
  return { name: wf && c.name && !c.name.startsWith(wf) ? `${wf} / ${c.name}` : (c?.name || 'check'), state, url: c?.detailsUrl || '', note: c?.title || '' };
}

/** CI as the badge shows it: { state: pass|fail|run|none, total, passed, failed, running, checks: [...] }. */
export function ciOf(contexts) {
  const checks = (contexts || []).map(checkOf);
  const n = s => checks.filter(c => c.state === s).length;
  const failed = n('fail'), running = n('run'), passed = n('pass');
  const state = !checks.length ? 'none' : failed ? 'fail' : running ? 'run' : 'pass';
  return { state, total: checks.length, passed, failed, running, checks };
}

/* ---------- Sonar ---------- */

const isSonarName = s => /sonar/i.test(String(s || ''));
const num = (text, re) => { const m = re.exec(text); return m ? Number(m[1].replace(/,/g, '')) : null; };

/**
 * Sonar's numbers from the text SonarCloud / SonarQube write on a PR (their check run's title and summary,
 * or their bot's comment). Knows both the current wording ("3 New issues", "0 Accepted issues") and the
 * older one ("0 Bugs", "1 Vulnerability", "2 Code Smells"). Null when the text has none of them.
 */
export function parseSonar(text) {
  const t = String(text || '').replace(/\*\*/g, '');
  const gateM = /Quality Gate\s*(?:status\s*[:-]?\s*)?(passed|failed|ok|error)/i.exec(t);
  const gate = gateM ? (/passed|ok/i.test(gateM[1]) ? 'passed' : 'failed') : null;
  const newIssues = num(t, /(\d[\d,]*)\s+New\s+issues?/i);
  const accepted = num(t, /(\d[\d,]*)\s+Accepted\s+issues?/i);
  const bugs = num(t, /(\d[\d,]*)\s+Bugs?\b/i);
  const vulns = num(t, /(\d[\d,]*)\s+Vulnerabilit(?:y|ies)\b/i);
  const smells = num(t, /(\d[\d,]*)\s+Code\s+Smells?\b/i);
  const hotspots = num(t, /(\d[\d,]*)\s+Security\s+Hotspots?\b/i);
  const covM = /(\d+(?:\.\d+)?)\s*%\s*Coverage/i.exec(t);
  const dupM = /(\d+(?:\.\d+)?)\s*%\s*Duplication/i.exec(t);
  const older = [bugs, vulns, smells].some(v => v != null);
  const issues = newIssues != null ? newIssues : older ? (bugs || 0) + (vulns || 0) + (smells || 0) : null;
  if (issues == null && gate == null) return null;
  return { issues, gate, accepted, bugs, vulns, smells, hotspots, coverage: covM ? +covM[1] : null, duplication: dupM ? +dupM[1] : null };
}

/** Sonar for a PR: its check run (or status) first, else the latest comment from a Sonar bot. Null when there's none. */
export function sonarOf(contexts, comments = []) {
  for (const c of contexts || []) {
    if (c.__typename === 'StatusContext' || ('context' in c && !('conclusion' in c))) {
      if (!isSonarName(c.context)) continue;
      const s = parseSonar(c.description) || { issues: null, gate: null };
      if (!s.gate) s.gate = String(c.state).toUpperCase() === 'SUCCESS' ? 'passed' : FAILED.has(String(c.state).toUpperCase()) ? 'failed' : null;
      return { ...s, url: c.targetUrl || '', running: /PENDING|EXPECTED/i.test(c.state || '') };
    }
    if (!isSonarName(c.name) && !isSonarName(c.checkSuite?.app?.slug)) continue;
    const running = !!c.status && String(c.status).toUpperCase() !== 'COMPLETED';
    const s = parseSonar(`${c.title || ''}\n${c.summary || ''}\n${c.text || ''}`) || { issues: null, gate: null };
    if (!s.gate && !running) { const k = String(c.conclusion || '').toUpperCase(); s.gate = k === 'SUCCESS' ? 'passed' : FAILED.has(k) ? 'failed' : null; }
    return { ...s, url: c.detailsUrl || '', running };
  }
  const bot = [...(comments || [])].reverse().find(c => isSonarName(c?.author?.login));
  if (bot) { const s = parseSonar(bot.body); if (s) return { ...s, url: bot.url || '', running: false }; }
  return null;
}

/* ---------- review threads ---------- */

const firstLine = s => String(s || '').replace(/\r/g, '').split('\n').map(x => x.trim()).find(x => x && !x.startsWith('<!--')) || '';

/** Unresolved review threads, newest first: { unresolved, items: [{ author, path, line, body, url, at, outdated }] }. */
export function threadsOf(threads) {
  const open = (threads || []).filter(t => t && !t.isResolved);
  const items = open.map(t => {
    const c = t.comments?.nodes?.[0] || {};
    return { author: c.author?.login || 'someone', path: t.path || '', line: t.line ?? t.originalLine ?? null, body: firstLine(c.body).slice(0, 200), url: c.url || '', at: Date.parse(c.createdAt) || 0, outdated: !!t.isOutdated };
  }).sort((a, b) => b.at - a.at);
  return { unresolved: items.length, items };
}

/**
 * Where the comment count leads: the oldest unresolved thread that is still on the current code (else the
 * oldest one), so GitHub opens the PR right at it and the rest follow below it. No unresolved threads: Files changed.
 */
export function commentsUrl(prUrl, threads) {
  const items = (threads?.items || []).filter(t => /^https:\/\/github\.com\//.test(t.url || ''));
  const oldest = list => list.reduce((a, b) => (b.at < a.at ? b : a), list[0]);
  const live = items.filter(t => !t.outdated);
  const t = live.length ? oldest(live) : items.length ? oldest(items) : null;
  return t ? t.url : `${prUrl}/files`;
}

/* ---------- one PR ---------- */

/** The badge's data from the helper's reply (`gh api graphql`, see the helper's PR_BADGE_QUERY). */
export function summarizePr(raw, at = Date.now()) {
  const pr = raw?.data?.repository?.pullRequest || raw?.repository?.pullRequest || raw?.pullRequest || raw;
  if (!pr || typeof pr !== 'object' || !pr.number) return null;
  const st = String(pr.state || '').toUpperCase();
  const state = st === 'MERGED' ? 'merged' : st === 'CLOSED' ? 'closed' : pr.isDraft ? 'draft' : 'open';
  const commit = pr.commits?.nodes?.[0]?.commit || {};
  const contexts = commit.statusCheckRollup?.contexts?.nodes || [];
  return {
    number: pr.number, title: pr.title || '', url: pr.url || '', state,
    author: pr.author?.login || '', head: pr.headRefName || '', base: pr.baseRefName || '',
    reviewDecision: pr.reviewDecision || '',
    ci: ciOf(contexts),
    sonar: sonarOf(contexts, pr.comments?.nodes || []),
    threads: threadsOf(pr.reviewThreads?.nodes || []),
    threadsCapped: (pr.reviewThreads?.totalCount || 0) > (pr.reviewThreads?.nodes || []).length,
    at,
  };
}

/* ---------- words ---------- */

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The CI part's short text: "", "2 failed", "5/8". */
export function ciShort(ci, compact = false) {
  if (!ci || ci.state === 'pass' || ci.state === 'none') return '';
  if (ci.state === 'fail') return compact ? String(ci.failed) : `${ci.failed} failed`;
  return `${ci.passed + ci.failed}/${ci.total}`;
}

/** One line on CI: "All 9 checks passed", "2 of 9 checks failed", "5 of 8 checks done". */
export function ciLine(ci) {
  if (!ci || ci.state === 'none') return 'No checks yet';
  if (ci.state === 'pass') return ci.total === 1 ? 'The check passed' : `All ${ci.total} checks passed`;
  if (ci.state === 'fail') return `${ci.failed} of ${plural(ci.total, 'check')} failed${ci.running ? `, ${ci.running} still running` : ''}`;
  return `${ci.passed + ci.failed} of ${plural(ci.total, 'check')} done`;
}

/** One line on Sonar: "3 new issues · quality gate passed". */
export function sonarLine(s) {
  if (!s) return '';
  if (s.running) return 'Sonar is analyzing';
  const parts = [];
  if (s.issues != null) parts.push(plural(s.issues, 'new issue'));
  if (s.gate) parts.push(`quality gate ${s.gate}`);
  return parts.join(' · ') || 'Sonar ran';
}

/** Sonar's breakdown, where it gave one: "0 bugs · 1 vulnerability · 2 code smells · 1 hotspot". */
export function sonarDetail(s) {
  if (!s) return '';
  const parts = [];
  if (s.bugs != null) parts.push(plural(s.bugs, 'bug'));
  if (s.vulns != null) parts.push(plural(s.vulns, 'vulnerability', 'vulnerabilities'));
  if (s.smells != null) parts.push(plural(s.smells, 'code smell'));
  if (s.accepted != null) parts.push(`${s.accepted} accepted`);
  if (s.hotspots != null) parts.push(plural(s.hotspots, 'security hotspot'));
  if (s.coverage != null) parts.push(`${s.coverage}% coverage on new code`);
  return parts.join(' · ');
}

const STATE_WORD = { open: 'open', draft: 'draft', merged: 'merged', closed: 'closed' };

/** The hover text for a badge: the PR, then one line each for CI, Sonar and comments. */
export function badgeTip(p, d, { error = '', at = 0, ago = null } = {}) {
  const lines = [];
  if (d) {
    lines.push(`${d.title || `Pull request #${d.number}`}`);
    lines.push(`${p.repo} #${d.number} · ${STATE_WORD[d.state] || d.state}${d.author ? ` · by ${d.author}` : ''}`);
    if (d.state === 'open' || d.state === 'draft') {
      lines.push(`CI: ${ciLine(d.ci)}${d.ci.failed ? ` (${d.ci.checks.filter(c => c.state === 'fail').slice(0, 4).map(c => c.name).join(', ')})` : ''}`);
      if (d.sonar) lines.push(`Sonar: ${sonarLine(d.sonar)}`);
    }
    const authors = {};
    for (const t of d.threads.items) authors[t.author] = (authors[t.author] || 0) + 1;
    const who = Object.entries(authors).map(([a, n]) => `${a}${n > 1 ? ` (${n})` : ''}`).join(', ');
    lines.push(d.threads.unresolved ? `${plural(d.threads.unresolved, 'unresolved comment')}: ${who}` : 'No unresolved comments');
    if (at && ago) lines.push(`Read ${ago(at)} with gh${error ? `. The last read failed: ${error}` : ''}`);
  } else {
    lines.push(`${p.repo} #${p.number}`);
    const ci = faviconCi(p.favIconUrl);
    if (ci) lines.push(`CI: ${ci === 'pass' ? 'checks passed' : ci === 'fail' ? 'a check failed' : 'checks running'} (from the tab)`);
    lines.push(error || 'Sonar issues and comments show once gh has read this PR.');
  }
  lines.push('Click a part to open it on GitHub.');
  return lines.join('\n');
}

/* ---------- live updates ---------- */

/**
 * What changed on the PR tabs since the last look, so a badge can be read again at once instead of on
 * its timer. GitHub updates an open PR page live: its favicon when CI starts or finishes, its title when
 * the PR is renamed or merged, and a push or a review reloads parts of it. A tab that finished loading
 * with a new favicon or title, or that you just switched to, is a reason to read that PR now.
 * prev: Map key -> { fav, title, active } from the last call (updated in place).
 * parse: which tabs count (parsePrUrl, or lib/run.js parseActionsUrl for Actions pages).
 * Returns the keys to read now.
 */
export function prTabChanges(prev, tabs, parse = parsePrUrl) {
  const now = new Map();
  for (const t of tabs || []) {
    const p = parse(t.url || t.pendingUrl);
    if (!p) continue;
    const cur = now.get(p.key) || { fav: '', title: '', active: false, loading: false };
    if (t.favIconUrl) cur.fav = `${cur.fav}|${t.favIconUrl}`;
    cur.title = `${cur.title}|${t.title || ''}`;
    cur.active = cur.active || !!t.active;
    cur.loading = cur.loading || t.status === 'loading';
    now.set(p.key, cur);
  }
  const nudge = [];
  for (const [key, cur] of now) {
    const was = prev.get(key);
    if (cur.loading) { if (was) now.set(key, { ...was, active: cur.active }); continue; } // judge it once it has loaded
    if (was && (was.fav !== cur.fav || was.title !== cur.title || (cur.active && !was.active))) nudge.push(key);
  }
  prev.clear();
  for (const [k, v] of now) prev.set(k, v);
  return nudge;
}
