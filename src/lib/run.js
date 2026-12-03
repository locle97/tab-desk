// GitHub Actions badges: which runs and workflows a group's tabs show, and what the helper's `gh` read
// about each (status, jobs, the failed step). Pure: no chrome.* or network here, so it can be unit tested
// in Node. Fetching and drawing live in ../pr-ui.js, next to the PR badges.

const OWNER = '[A-Za-z0-9_.-]{1,100}';
const RUN_RE = new RegExp(`^https?://(?:www\\.)?github\\.com/(${OWNER})/(${OWNER})/actions/runs/(\\d{1,20})(?:/(?:job|attempts)/\\d+)?(?:[/?#]|$)`);
const WF_RE = new RegExp(`^https?://(?:www\\.)?github\\.com/(${OWNER})/(${OWNER})/actions/workflows/([A-Za-z0-9_.-]{1,100}\\.ya?ml)(?:[/?#]|$)`, 'i');
export const WORKFLOW_FILE_RE = /^[A-Za-z0-9_.-]{1,100}\.ya?ml$/i;
export const BRANCH_RE = /^[A-Za-z0-9_./-]{1,200}$/;

/**
 * The Actions page an address shows: one run (any of its jobs or attempts) or a workflow (its latest run,
 * on the branch the page filters by, if any). { kind: 'run'|'workflow', repo, run?, file?, branch?, key, url } or null.
 */
export function parseActionsUrl(url) {
  const u = String(url || '');
  let m = RUN_RE.exec(u);
  if (m) {
    const repo = `${m[1]}/${m[2]}`;
    return { kind: 'run', repo, run: m[3], key: `run:${repo.toLowerCase()}#${m[3]}`, url: `https://github.com/${repo}/actions/runs/${m[3]}` };
  }
  m = WF_RE.exec(u);
  if (m) {
    const repo = `${m[1]}/${m[2]}`;
    let branch = '';
    try {
      const q = new URL(u).searchParams.get('query') || '';
      const b = /(?:^|\s)branch:(\S+)/.exec(q)?.[1] || '';
      if (BRANCH_RE.test(b) && !b.includes('..')) branch = b;
    } catch {}
    const file = m[3];
    return { kind: 'workflow', repo, file, branch, key: `wf:${repo.toLowerCase()}/${file.toLowerCase()}${branch ? `@${branch}` : ''}`,
      url: `https://github.com/${repo}/actions/workflows/${file}${branch ? `?query=${encodeURIComponent(`branch:${branch}`)}` : ''}` };
  }
  return null;
}

/** Every run and workflow the tabs show, once each, the most recently used first (same shape as prsOfTabs). */
export function runsOfTabs(tabs) {
  const by = new Map();
  for (const t of tabs || []) {
    const p = parseActionsUrl(t.url || t.pendingUrl);
    if (!p) continue;
    const at = t.lastAccessed || 0;
    const cur = by.get(p.key);
    if (!cur) by.set(p.key, { ...p, tabIds: [t.id], tabId: t.id, favIconUrl: t.favIconUrl || '', title: t.title || '', lastAccessed: at });
    else {
      cur.tabIds.push(t.id);
      if (at > cur.lastAccessed) Object.assign(cur, { tabId: t.id, favIconUrl: t.favIconUrl || cur.favIconUrl, title: t.title || cur.title, lastAccessed: at });
    }
  }
  return [...by.values()].sort((a, b) => b.lastAccessed - a.lastAccessed);
}

/* ---------- one run ---------- */

const FAIL = new Set(['failure', 'timed_out', 'startup_failure']);

/** A run's or job's state as the badge shows it: run | pass | fail | cancel | skip | wait. */
export function stateOf(status, conclusion) {
  const s = String(status || '').toLowerCase();
  const c = String(conclusion || '').toLowerCase();
  if (s && s !== 'completed') return s === 'waiting' || s === 'action_required' ? 'wait' : 'run';
  if (FAIL.has(c)) return 'fail';
  if (c === 'cancelled') return 'cancel';
  if (c === 'action_required') return 'wait';
  if (c === 'skipped' || c === 'neutral' || c === 'stale') return 'skip';
  if (c === 'success') return 'pass';
  return s === 'completed' ? 'pass' : 'run';
}

/**
 * The badge's data from what the helper read (`gh run view --json …`, plus the failed log's tail):
 * { id, number, attempt, name, title, branch, event, url, state, jobs: { total, passed, failed, running, list }, failedLog, started, updated }.
 */
export function summarizeRun(raw, at = Date.now()) {
  const d = raw && typeof raw === 'object' ? raw : null;
  if (!d || !(d.databaseId || d.number)) return null;
  const url = d.url || '';
  const list = (d.jobs || []).map(j => {
    const state = stateOf(j.status, j.conclusion);
    const step = state === 'fail' ? (j.steps || []).find(s => FAIL.has(String(s.conclusion || '').toLowerCase()))?.name || '' : '';
    const now = state === 'run' ? (j.steps || []).find(s => String(s.status || '').toLowerCase() === 'in_progress')?.name || '' : '';
    return { name: j.name || 'job', state, step, now, url: j.databaseId && url ? `${url}/job/${j.databaseId}` : url };
  });
  const n = s => list.filter(j => j.state === s).length;
  return {
    id: String(d.databaseId || ''), number: d.number || 0, attempt: d.attempt || 1,
    name: d.workflowName || d.name || 'Workflow', title: d.displayTitle || '', branch: d.headBranch || '', event: d.event || '',
    url, state: stateOf(d.status, d.conclusion),
    jobs: { total: list.length, passed: n('pass') + n('skip'), failed: n('fail'), running: n('run'), list },
    failedLog: String(d.failedLog || '').split('\n').slice(-20).join('\n'),
    started: Date.parse(d.createdAt) || 0, updated: Date.parse(d.updatedAt) || 0,
    at,
  };
}

/* ---------- words ---------- */

const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
const STATE_WORD = { run: 'running', pass: 'succeeded', fail: 'failed', cancel: 'cancelled', skip: 'skipped', wait: 'waiting for approval' };

/** The workflow's name, short enough for a badge. */
export const shortName = (s, n = 18) => { const t = String(s || '').trim(); return t.length > n ? `${t.slice(0, n - 1).trim()}…` : t; };

/** The state part's short text: "", "2 failed", "3/7", "cancelled". */
export function runShort(r, compact = false) {
  if (!r) return '';
  const j = r.jobs;
  if (r.state === 'fail') return j.failed ? (compact ? String(j.failed) : `${j.failed} failed`) : (compact ? '' : 'failed');
  if (r.state === 'run') return j.total ? `${j.passed + j.failed}/${j.total}` : '';
  if (r.state === 'cancel') return compact ? '' : 'cancelled';
  if (r.state === 'wait') return compact ? '' : 'waiting';
  return '';
}

/** One line on the run: "Succeeded · 6 jobs", "2 of 7 jobs failed", "3 of 7 jobs done". */
export function runLine(r) {
  if (!r) return '';
  const j = r.jobs;
  if (r.state === 'fail') return j.failed ? `${j.failed} of ${plural(j.total, 'job')} failed` : 'Failed';
  if (r.state === 'run') return j.total ? `${j.passed + j.failed} of ${plural(j.total, 'job')} done` : 'Running';
  const w = STATE_WORD[r.state] || r.state;
  return `${w[0].toUpperCase()}${w.slice(1)}${j.total ? ` · ${plural(j.total, 'job')}` : ''}`;
}

/** The hover text for a run's badge. */
export function runTip(p, r, { error = '', at = 0, ago = null } = {}) {
  const lines = [];
  if (r) {
    lines.push(`${r.name} #${r.number}${r.attempt > 1 ? ` (attempt ${r.attempt})` : ''}${p.kind === 'workflow' ? ' · latest run' : ''}`);
    if (r.title) lines.push(r.title);
    lines.push(`${p.repo}${r.branch ? ` · ${r.branch}` : ''}${r.event ? ` · ${r.event}` : ''}`);
    lines.push(runLine(r));
    const failed = r.jobs.list.filter(j => j.state === 'fail');
    if (failed.length) lines.push(`Failed: ${failed.slice(0, 4).map(j => `${j.name}${j.step ? ` (${j.step})` : ''}`).join(', ')}`);
    const running = r.jobs.list.filter(j => j.state === 'run');
    if (running.length) lines.push(`Running: ${running.slice(0, 4).map(j => `${j.name}${j.now ? ` (${j.now})` : ''}`).join(', ')}`);
    if (at && ago) lines.push(`Read ${ago(at)} with gh${error ? `. The last read failed: ${error}` : ''}`);
  } else {
    lines.push(p.kind === 'workflow' ? `${p.file} in ${p.repo}${p.branch ? ` on ${p.branch}` : ''}` : `Actions run ${p.run} in ${p.repo}`);
    lines.push(error || 'Its jobs show once gh has read this run.');
  }
  lines.push('Click to open it on GitHub.');
  return lines.join('\n');
}
