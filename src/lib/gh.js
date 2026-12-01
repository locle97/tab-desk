// GitHub through the gh CLI: when a watched (or stage-checked) tab is a pull request or an Actions run,
// the Claude Code helper (native-host/) runs `gh` on this computer and the check reads that instead of the
// page. gh gives every check, review and merge state exactly, even ones the page folds away.
// Pure functions only (no Chrome), so they can be tested; ai.js asks the helper and uses these.

const REPO = '([A-Za-z0-9_.-]{1,100})/([A-Za-z0-9_.-]{1,100})';
const PR_RE = new RegExp(`^https://github\\.com/${REPO}/pull/(\\d{1,10})(?:[/?#]|$)`);
const RUN_RE = new RegExp(`^https://github\\.com/${REPO}/actions/runs/(\\d{1,20})(?:/job/(\\d{1,20}))?(?:[/?#]|$)`);

/**
 * What gh can read for this address: { kind: 'pr', repo, number } for a pull request (any of its tabs:
 * conversation, checks, files), { kind: 'run', repo, run, job? } for an Actions run or one of its jobs.
 * Null for anything else.
 */
export function ghTarget(url) {
  const u = String(url || '');
  let m = PR_RE.exec(u);
  if (m) return { kind: 'pr', repo: `${m[1]}/${m[2]}`, number: +m[3] };
  m = RUN_RE.exec(u);
  if (m) return { kind: 'run', repo: `${m[1]}/${m[2]}`, run: m[3], ...(m[4] ? { job: m[4] } : {}) };
  return null;
}

/** The helper request for a target. */
export const ghRequest = t => ({ type: 'gh', kind: t.kind, repo: t.repo, ...(t.kind === 'pr' ? { number: t.number } : { run: t.run }) });

const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const low = s => String(s || '').toLowerCase().replace(/_/g, ' ');
const who = a => a?.login || a?.name || 'someone';
const day = s => (s ? String(s).replace('T', ' ').replace(/:\d\d(\.\d+)?Z$/, ' UTC') : '');

/** One check from statusCheckRollup: { name, state } with state one of passed, failed, running, skipped, other words. */
export function checkState(c) {
  if (c?.__typename === 'StatusContext' || (c && 'context' in c)) {
    const s = String(c.state || '').toUpperCase();
    return { name: c.context || 'status', state: s === 'SUCCESS' ? 'passed' : s === 'FAILURE' || s === 'ERROR' ? 'failed' : s === 'PENDING' || s === 'EXPECTED' ? 'running' : low(s) };
  }
  const name = c?.workflowName && c.workflowName !== c.name ? `${c.name} (${c.workflowName})` : c?.name || 'check';
  if (String(c?.status || '').toUpperCase() !== 'COMPLETED') return { name, state: 'running' };
  const k = String(c.conclusion || '').toUpperCase();
  return { name, state: k === 'SUCCESS' ? 'passed' : k === 'NEUTRAL' || k === 'SKIPPED' ? 'skipped' : ['FAILURE', 'TIMED_OUT', 'CANCELLED', 'STARTUP_FAILURE'].includes(k) ? 'failed' : k === 'ACTION_REQUIRED' ? 'needs action' : low(k) };
}

/** What `gh pr view --json …` said, as plain lines for the prompt. */
export function prBlock(d) {
  const lines = [];
  const state = d.mergedAt || d.state === 'MERGED' ? `merged${d.mergedAt ? ` ${day(d.mergedAt)}` : ''}${d.mergedBy ? ` by ${who(d.mergedBy)}` : ''}`
    : d.state === 'CLOSED' ? 'closed without merging' : d.isDraft ? 'open, draft' : 'open, ready for review';
  lines.push(`Pull request #${d.number} "${clip(d.title, 200)}" by ${who(d.author)}: ${state}`);
  if (d.headRefName) lines.push(`Branch: ${d.headRefName} into ${d.baseRefName || '?'}`);
  lines.push(`Review decision: ${d.reviewDecision ? low(d.reviewDecision) : 'none (no review required, or none yet)'}`);
  const asked = (d.reviewRequests || []).map(r => r.login || r.name || r.slug).filter(Boolean);
  if (asked.length) lines.push(`Review requested from: ${asked.join(', ')}`);
  for (const r of (d.latestReviews || []).slice(0, 10)) lines.push(`Review: ${who(r.author)} ${low(r.state)}${r.submittedAt ? ` (${day(r.submittedAt)})` : ''}${r.body ? `: ${clip(r.body, 300)}` : ''}`);
  if (d.state === 'OPEN') {
    lines.push(`Mergeable: ${low(d.mergeable || 'unknown')}; merge state: ${low(d.mergeStateStatus || 'unknown')}`);
    if (d.autoMergeRequest) lines.push(`Auto-merge: on${d.autoMergeRequest.mergeMethod ? ` (${low(d.autoMergeRequest.mergeMethod)})` : ''}`);
  }
  const checks = (d.statusCheckRollup || []).map(checkState);
  if (checks.length) {
    const n = s => checks.filter(c => c.state === s).length;
    lines.push(`Checks: ${checks.length} in all, ${n('passed')} passed, ${n('failed')} failed, ${n('running')} running or waiting, ${n('skipped')} skipped`);
    // Failing and running first: they decide most watches.
    const order = { failed: 0, 'needs action': 1, running: 2 };
    for (const c of [...checks].sort((a, b) => (order[a.state] ?? 3) - (order[b.state] ?? 3)).slice(0, 60)) lines.push(`- ${c.name}: ${c.state}`);
  } else lines.push('Checks: none reported');
  const labels = (d.labels || []).map(l => l.name).filter(Boolean);
  if (labels.length) lines.push(`Labels: ${labels.join(', ')}`);
  if (d.additions != null) lines.push(`Changes: +${d.additions} -${d.deletions ?? 0} in ${d.changedFiles ?? '?'} files`);
  const comments = (d.comments || []).slice(-8);
  if (comments.length) {
    lines.push(`Latest comments (${(d.comments || []).length} in all):`);
    for (const c of comments) lines.push(`- ${who(c.author)}${c.createdAt ? ` (${day(c.createdAt)})` : ''}: ${clip(c.body, 400)}`);
  }
  if (d.updatedAt) lines.push(`Last updated: ${day(d.updatedAt)}`);
  return lines.join('\n');
}

/** What `gh run view --json …` said (and the failed log's last lines, when the helper read it). */
export function runBlock(d, { job = '' } = {}) {
  const lines = [];
  lines.push(`Actions run: ${d.workflowName || d.name || 'workflow'}${d.number ? ` #${d.number}` : ''}${d.attempt > 1 ? ` (attempt ${d.attempt})` : ''}${d.displayTitle ? `: ${clip(d.displayTitle, 200)}` : ''}`);
  const on = [d.event && `event ${d.event}`, d.headBranch && `branch ${d.headBranch}`, d.headSha && `commit ${String(d.headSha).slice(0, 7)}`].filter(Boolean);
  if (on.length) lines.push(`From: ${on.join(', ')}`);
  lines.push(`Status: ${low(d.status) || 'unknown'}${d.conclusion ? `; conclusion: ${low(d.conclusion)}` : ''}`);
  const jobs = d.jobs || [];
  if (jobs.length) {
    lines.push('Jobs:');
    for (const j of jobs.slice(0, 40)) {
      const s = String(j.status || '').toUpperCase() === 'COMPLETED' ? low(j.conclusion) || 'done' : low(j.status) || 'waiting';
      const bad = (j.steps || []).filter(x => ['failure', 'cancelled', 'timed_out'].includes(String(x.conclusion || '').toLowerCase())).map(x => x.name);
      const now = (j.steps || []).find(x => String(x.status || '').toLowerCase() === 'in_progress');
      const shown = job && String(j.databaseId) === String(job) ? ' (the tab shows this job)' : '';
      lines.push(`- ${j.name}: ${s}${bad.length ? `; failed step: ${bad.slice(0, 3).join(', ')}` : ''}${now ? `; running step: ${now.name}` : ''}${shown}`);
    }
  }
  if (d.failedLog) lines.push(`Failed steps' log, last lines:\n${String(d.failedLog).slice(-4000)}`);
  if (d.updatedAt) lines.push(`Last updated: ${day(d.updatedAt)}`);
  return lines.join('\n');
}

/** The prompt block for what the helper read. */
export const ghBlock = (target, data) => (target.kind === 'pr' ? prBlock(data) : runBlock(data, { job: target.job }));
