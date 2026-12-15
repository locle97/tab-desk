// GitHub pull request and Actions badges on the board rows, dashboard cards, side panel and group details.
// Actions: a tab on a run (any job or attempt) gets a badge for that run; a tab on a workflow page gets
// one for its latest run (on the branch the page filters by). Same reading, caching and live updates.
// A group's PRs are its tabs on github.com/owner/repo/pull/N (any subpage), one badge each, the most
// recently used first. The numbers come from the Claude Code helper's `gh` (Settings › General › GitHub),
// one GraphQL read per PR. They update on their own: every 30 s while CI or Sonar runs, every 2 min
// otherwise, and at once when a PR tab changes (GitHub updates an open PR page live: the favicon when CI
// starts or finishes, the title when it's renamed or merged) or when you switch to a PR tab. Without gh a badge still shows the PR number and, from the favicon, CI.
//
// Stored in chrome.storage.local, so every Tab Desk page shares it:
//   prBadges: { [owner/repo#N]: { data, at, error, errorAt } }   data: see lib/pr.js summarizePr

import { parsePrUrl, prsOfTabs, prTabChanges, summarizePr, faviconCi, ciShort, ciLine, sonarLine, sonarDetail, badgeTip, commentsUrl } from './lib/pr.js';
import { parseActionsUrl, runsOfTabs, summarizeRun, runShort, runLine, runTip, shortName } from './lib/run.js';
import * as AI from './lib/ai.js';

const KEY = 'prBadges';
const FRESH_MS = 2 * 60 * 1000;          // an open PR is read again after this
const RUNNING_MS = 30 * 1000;            // ... or this, while its CI or Sonar is running
const DONE_MS = 30 * 60 * 1000;          // a merged or closed PR
const RETRY_MS = 2 * 60 * 1000;          // after a failed read
const NUDGE_MS = 10 * 1000;              // a change on the PR's tab reads again once this passed
const BACK_MS = 30 * 1000;               // coming back to Tab Desk reads PRs older than this
const TICK_MS = 15 * 1000;               // how often the timers are looked at
const RUN_LIVE_MS = 15 * 1000;           // an Actions run that is still going
const WF_IDLE_MS = 2 * 60 * 1000;        // a workflow page: a new run may start any time
const KEEP_MS = 2 * 24 * 60 * 60 * 1000; // entries for PRs no tab has shown since are dropped
const PARALLEL = 2;

let ctx = null;
let cache = {};
let enabled = true;
let native = false;
let live = [];             // the open tabs' PRs, from the last notice()
let runHere = true;        // this page reads PRs (the side panel leaves it to an open full page)
const tabSigs = new Map();  // key -> what its tabs showed last (favicon, title, active), to spot changes
const runSigs = new Map();  // the same for Actions tabs
const inflight = new Set();
const queue = [];
let redrawTimer = null;

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const ago = at => { const s = Math.max(0, Math.round((Date.now() - at) / 1000)); return s < 60 ? 'just now' : s < 3600 ? `${Math.round(s / 60)} min ago` : s < 86400 ? `${Math.round(s / 3600)} h ago` : `${Math.round(s / 86400)} d ago`; };

export async function initPr(c) {
  ctx = c;
  try {
    const got = await chrome.storage.local.get(KEY);
    cache = got[KEY] || {};
    enabled = (await AI.getSettings()).prBadges !== false;
    native = await AI.hasNativeAccess();
  } catch (e) { console.error('PR badges failed to load', e); }
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area === 'local' && ch[KEY]) { cache = ch[KEY].newValue || {}; redraw(); }
  });
  AI.onSettingsChanged(async () => {
    const was = enabled;
    enabled = (await AI.getSettings()).prBadges !== false;
    native = await AI.hasNativeAccess();
    if (was !== enabled) redraw();
    pump();
  });
  chrome.permissions?.onAdded?.addListener(() => { AI.hasNativeAccess().then(a => { native = a; pump(); }); });
  setInterval(pump, TICK_MS);
  // Back on Tab Desk (or the side panel opened): anything a little old is read now.
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) return;
    for (const p of live) if (Date.now() - lastTry(cache[p.key]) > BACK_MS) enqueue(p, true);
    pump();
  });
}

function redraw() { clearTimeout(redrawTimer); redrawTimer = setTimeout(() => ctx?.redraw(), 60); }

/* ---------- reading ---------- */

/** Every refresh of the tabs: remember the open PRs and read the ones that are due. */
export function notice(tabs, { run = true } = {}) {
  runHere = run;
  live = [...prsOfTabs(tabs).map(p => ({ ...p, kind: 'pr' })), ...runsOfTabs(tabs)];
  // A PR or Actions tab changed (CI finished, renamed, merged, reloaded) or you switched to it: read it now.
  for (const key of [...prTabChanges(tabSigs, tabs), ...prTabChanges(runSigs, tabs, parseActionsUrl)]) {
    const p = live.find(x => x.key === key);
    if (p && Date.now() - lastTry(cache[key]) > NUDGE_MS) enqueue(p, true);
  }
  pump();
}

const lastTry = e => Math.max(e?.at || 0, e?.errorAt || 0);

function due(p) {
  const e = cache[p.key];
  if (!e) return true;
  if (e.errorAt && e.errorAt > (e.at || 0)) return Date.now() - e.errorAt > RETRY_MS;
  const d = e.data;
  if (p.kind !== 'pr') {
    const going = d && (d.state === 'run' || d.state === 'wait');
    return Date.now() - (e.at || 0) > (!d ? FRESH_MS : going ? RUN_LIVE_MS : p.kind === 'workflow' ? WF_IDLE_MS : DONE_MS);
  }
  const ttl = !d ? FRESH_MS : d.state === 'merged' || d.state === 'closed' ? DONE_MS : d.ci?.state === 'run' || d.sonar?.running ? RUNNING_MS : FRESH_MS;
  return Date.now() - (e.at || 0) > ttl;
}

function enqueue(p, force = false) {
  if (inflight.has(p.key) || queue.some(q => q.key === p.key)) return;
  if (force || due(p)) queue.push(p);
}

// A full page in a background tab still reads: the side panel leaves reading to it while it is open.
function canRead() { return enabled && native && runHere; }

function pump() {
  if (!canRead()) return;
  for (const p of live) enqueue(p);
  while (inflight.size < PARALLEL && queue.length) {
    const p = queue.shift();
    if (!live.some(x => x.key === p.key)) continue;
    inflight.add(p.key);
    read(p).finally(() => { inflight.delete(p.key); pump(); });
  }
}

async function read(p) {
  const now = Date.now();
  let patch;
  try {
    const data = p.kind === 'pr' ? summarizePr(await AI.readPrBadge(p.repo, p.number), now) : summarizeRun(await AI.readRunBadge(p), now);
    if (!data) throw new Error(`GitHub sent nothing for this ${p.kind === 'pr' ? 'pull request' : 'run'}.`);
    patch = { data, at: now, error: '', errorAt: 0 };
  } catch (e) {
    patch = { ...(cache[p.key] || {}), error: e?.message || String(e), errorAt: now };
  }
  await save(p.key, patch);
}

async function save(key, entry) {
  // Read again first: another Tab Desk page may have saved other PRs meanwhile.
  const got = await chrome.storage.local.get(KEY).catch(() => ({}));
  const all = { ...(got[KEY] || {}), [key]: entry };
  const open = new Set(live.map(p => p.key));
  for (const [k, e] of Object.entries(all)) if (!open.has(k) && Date.now() - lastTry(e) > KEEP_MS) delete all[k];
  cache = all;
  await chrome.storage.local.set({ [KEY]: all }).catch(e => console.error('PR badges failed to save', e));
  redraw();
}

/** Read one PR or run now (the Refresh link). */
export function refreshPr(key) {
  const p = live.find(x => x.key === key);
  if (!p) return;
  if (!enabled) { ctx.toast('GitHub badges are off. Turn them on in Settings › General › GitHub.'); return; }
  if (!native) { ctx.toast('Press Test gh in Settings › General › GitHub first, so Tab Desk can use the helper.'); return; }
  if (inflight.has(key)) return;
  inflight.add(key);
  redraw();
  read(p).finally(() => { inflight.delete(key); redraw(); });
}

/* ---------- drawing ---------- */

const I = {
  pr: '<svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M1.5 3.25a2.25 2.25 0 1 1 3 2.122v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.25 2.25 0 0 1 1.5 3.25Zm5.677-.177L9.573.677A.25.25 0 0 1 10 .854V2.5h1A2.5 2.5 0 0 1 13.5 5v5.628a2.251 2.251 0 1 1-1.5 0V5a1 1 0 0 0-1-1h-1v1.646a.25.25 0 0 1-.427.177L7.177 3.427a.25.25 0 0 1 0-.354ZM3.75 2.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm0 9.5a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm8.25.75a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0Z"/></svg>',
  draft: '<svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M3.25 1A2.25 2.25 0 0 1 4 5.372v5.256a2.251 2.251 0 1 1-1.5 0V5.372A2.251 2.251 0 0 1 3.25 1Zm9.5 14a2.25 2.25 0 1 1 0-4.5 2.25 2.25 0 0 1 0 4.5ZM2.5 3.25a.75.75 0 1 0 1.5 0 .75.75 0 0 0-1.5 0ZM3.25 12a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5Zm9.5 0a.75.75 0 1 0 0 1.5.75.75 0 0 0 0-1.5ZM14 7.5a1.25 1.25 0 1 1-2.5 0 1.25 1.25 0 0 1 2.5 0Zm0-4.25a1.25 1.25 0 1 1-2.5 0 1.25 1.25 0 0 1 2.5 0Z"/></svg>',
  merged: '<svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M5.45 5.154A4.25 4.25 0 0 0 9.25 7.5h1.378a2.251 2.251 0 1 1 0 1.5H9.25A5.734 5.734 0 0 1 5 7.123v3.505a2.25 2.25 0 1 1-1.5 0V5.372a2.25 2.25 0 1 1 1.95-.218ZM4.25 13.5a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5Zm8.5-4.5a.75.75 0 1 0 0-1.5.75.75 0 0 0 0 1.5ZM5 3.25a.75.75 0 1 0 0 .005V3.25Z"/></svg>',
  pass: '<svg viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" d="M3 8.5l3.2 3L13 4.5"/></svg>',
  fail: '<svg viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M4 4l8 8M12 4l-8 8"/></svg>',
  run: '<svg viewBox="0 0 16 16" aria-hidden="true" class="prb-spin"><circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" stroke-width="2" stroke-dasharray="20 12" stroke-linecap="round"/></svg>',
  none: '<svg viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" d="M4 8h8"/></svg>',
  sonar: '<svg viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" d="M2.5 13.5A11 11 0 0 1 13.5 2.5M2.5 13.5A7 7 0 0 1 9.5 6.5M2.5 13.5a3 3 0 0 1 3-3"/></svg>',
  play: '<svg viewBox="0 0 16 16" aria-hidden="true"><path fill="currentColor" d="M8 0a8 8 0 1 1 0 16A8 8 0 0 1 8 0ZM1.5 8a6.5 6.5 0 1 0 13 0 6.5 6.5 0 0 0-13 0Zm4.879-2.773 4.264 2.559a.25.25 0 0 1 0 .428l-4.264 2.559A.25.25 0 0 1 6 10.559V5.442a.25.25 0 0 1 .379-.215Z"/></svg>',
  cancel: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" d="M4.2 11.8l7.6-7.6"/></svg>',
  wait: '<svg viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" stroke-width="1.8"/><path fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" d="M8 5v3.2l2 1.3"/></svg>',
  cm: '<svg viewBox="0 0 16 16" aria-hidden="true"><path fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" d="M2.5 3.5h11v7.5H8l-3 2.5V11H2.5z"/></svg>',
};
const PR_ICON = { open: I.pr, draft: I.draft, merged: I.merged, closed: I.pr };

// Open and draft PRs first (they still need something), then merged and closed; each most recently used first.
const RANK = { open: 0, draft: 0, merged: 1, closed: 1 };
function groupPrs(tabs) {
  return prsOfTabs(tabs).map((p, i) => ({ p, i, r: RANK[cache[p.key]?.data?.state] ?? 0 })).sort((a, b) => a.r - b.r || a.i - b.i).map(x => x.p);
}


function part(cls, p, url, inner, label) {
  return `<button class="prb-p ${cls}" data-act="pr-open" data-url="${esc(url)}" data-tid="${p.tabId}" type="button" aria-label="${esc(label)}">${inner}</button>`;
}

/** One PR's badge. compact: counts only (side panel, sidebar, a tab's row). */
export function badgeHtml(p, { compact = false } = {}) {
  const e = cache[p.key];
  const d = e?.data || null;
  const state = d?.state || 'open';
  const active = state === 'open' || state === 'draft';
  const stale = !!(e?.errorAt && e.errorAt > (e.at || 0));
  const reading = inflight.has(p.key);
  let h = part(`pr ${state}`, p, p.url, `${PR_ICON[state]}<span class="num">#${p.number}</span>`, `Pull request ${p.repo} #${p.number}, ${state}`);
  if (d && active) {
    const ci = d.ci;
    const t = ciShort(ci, compact);
    h += part(`ci ${ci.state}`, p, `${p.url}/checks`, `${I[ci.state]}${t ? `<span>${esc(t)}</span>` : ''}`, `CI: ${ciLine(ci)}`);
    if (d.sonar) {
      const s = d.sonar;
      const cls = s.running ? 'run' : s.gate === 'failed' ? 'gate' : s.issues ? 'some' : 'clean';
      h += part(`sq ${cls}`, p, s.url || p.url, `${I.sonar}<span>${s.running ? '…' : s.issues ?? '–'}</span>`, `Sonar: ${sonarLine(s)}`);
    }
  } else if (!d && active) {
    const ci = faviconCi(p.favIconUrl);
    if (ci) h += part(`ci ${ci}`, p, `${p.url}/checks`, I[ci], `CI from the tab: ${ci}`);
  }
  if (d) {
    const n = d.threads.unresolved;
    h += part(`cm ${n ? 'some' : 'zero'}`, p, commentsUrl(p.url, d.threads), `${I.cm}<span>${n}${d.threadsCapped ? '+' : ''}</span>`, n ? `${n} unresolved ${n === 1 ? 'comment' : 'comments'}, open the oldest on GitHub` : 'No unresolved comments, open Files changed');
  }
  const tip = badgeTip(p, d, { error: e?.error && stale ? e.error : (!d && !enabled ? '' : !d ? hint() : ''), at: e?.at, ago });
  return `<span class="prb${compact ? ' compact' : ''}${stale ? ' stale' : ''}${!d ? ' bare' : ''}${reading ? ' reading' : ''}" title="${esc(tip)}">${h}</span>`;
}

function hint() {
  if (!native) return 'Press Test gh in Settings › General › GitHub to show CI, Sonar issues, unresolved comments and workflow jobs here.';
  return 'Reading it with gh…';
}

const RUN_ICON = { run: 'run', pass: 'pass', fail: 'fail', cancel: 'cancel', skip: 'none', wait: 'wait' };

/** One Actions run's badge: the workflow's name and run number, then how it's going. */
export function runBadgeHtml(p, { compact = false } = {}) {
  const e = cache[p.key];
  const r = e?.data || null;
  const stale = !!(e?.errorAt && e.errorAt > (e.at || 0));
  const name = r ? shortName(r.name, compact ? 12 : 18) : p.kind === 'workflow' ? shortName(p.file.replace(/\.ya?ml$/i, ''), 14) : 'Run';
  const num = r?.number ? `#${r.number}` : '';
  let h = part('wf', p, p.url, `${I.play}<span class="num">${esc(name)}</span>${num ? `<span class="faint">${num}</span>` : ''}`, `${r ? `${r.name} ${num}` : name}${p.kind === 'workflow' ? ', latest run' : ''}`);
  const st = r ? r.state : faviconCi(p.favIconUrl);
  if (st) {
    const cls = { pass: 'pass', fail: 'fail', run: 'run', cancel: 'none', skip: 'none', wait: 'run' }[st] || 'none';
    const t = r ? runShort(r, compact) : '';
    h += part(`ci ${cls}`, p, r?.url || p.url, `${I[RUN_ICON[st] || 'none']}${t ? `<span>${esc(t)}</span>` : ''}`, r ? runLine(r) : `From the tab: ${st}`);
  }
  const tip = runTip(p, r, { error: stale ? e.error : (!r ? hint() : ''), at: e?.at, ago });
  return `<span class="prb run${compact ? ' compact' : ''}${stale ? ' stale' : ''}${!r ? ' bare' : ''}${inflight.has(p.key) ? ' reading' : ''}" title="${esc(tip)}">${h}</span>`;
}

function moreBtn(list, word, moreAct, label) {
  const rest = list.length;
  if (!rest) return '';
  const names = esc(list.map(label).join(', '));
  const text = `+${rest} ${word}${rest === 1 ? '' : 's'}`;
  return moreAct ? `<button class="prb-more" data-act="${esc(moreAct)}" type="button" title="${rest} more in this group: ${names}">${text}</button>` : `<span class="prb-more" title="${names}">${text}</span>`;
}

/**
 * The badges for a group's tabs: one per PR, the most recently used first, then one per Actions run. Past `max`, a "+N" button
 * (`moreAct` opens the group's card or page, where every PR is listed).
 */
export function badgesHtml(tabs, { compact = false, max = 3, maxRuns = 2, moreAct = '', cls = '' } = {}) {
  if (!enabled) return '';
  const prs = groupPrs(tabs);
  const runs = runsOfTabs(tabs);
  if (!prs.length && !runs.length) return '';
  const cut = (list, n) => (list.length > n ? list.slice(0, n - 1) : list);
  const sp = cut(prs, max), sr = cut(runs, maxRuns);
  return `<div class="prbs${cls ? ` ${cls}` : ''}">${sp.map(p => badgeHtml(p, { compact })).join('')}${moreBtn(prs.slice(sp.length), 'PR', moreAct, p => `#${p.number}`)}`
    + `${sr.map(p => runBadgeHtml(p, { compact })).join('')}${moreBtn(runs.slice(sr.length), 'run', moreAct, p => cache[p.key]?.data?.name || p.file || p.run)}</div>`;
}

/** The badge for one tab, at the end of its row on a task: its PR's or Actions run's status. '' for other pages. */
export function tabBadgesHtml(t, { compact = false } = {}) {
  if (!enabled) return '';
  return [...prsOfTabs([t]).map(p => badgeHtml(p, { compact })), ...runsOfTabs([t]).map(p => runBadgeHtml(p, { compact }))].join('');
}

const MAX_LIST = 5;

/** Each PR of a group in full: failed checks, Sonar's numbers and the unresolved comments, with links. */
export function detailHtml(tabs, { label = 'b-label' } = {}) {
  if (!enabled) return '';
  const prs = groupPrs(tabs);
  const runs = runsOfTabs(tabs);
  if (!prs.length && !runs.length) return '';
  const one = p => {
    const e = cache[p.key];
    const d = e?.data;
    const stale = e?.errorAt && e.errorAt > (e.at || 0);
    const reading = inflight.has(p.key);
    const when = reading ? '<span class="ai-spin" aria-hidden="true"></span>Reading…' : e?.at ? `Read ${ago(e.at)}` : '';
    const head = `<div class="prd-head">${badgeHtml(p)}<a class="prd-title" href="${esc(p.url)}" data-act="pr-open" data-url="${esc(p.url)}" data-tid="${p.tabId}" title="${esc(p.url)}">${esc(d?.title || `${p.repo} #${p.number}`)}</a>
      <span class="prd-when">${when}${native && enabled ? `${when ? ' · ' : ''}<button class="link" data-act="pr-refresh" data-key="${esc(p.key)}" type="button">Refresh</button>` : ''}</span></div>`;
    if (!d) return `<div class="prd">${head}<p class="prd-note">${esc(stale ? `Couldn’t read it: ${e.error}` : hint())}</p></div>`;
    let h = `<div class="prd">${head}<p class="prd-sub">${esc(p.repo)}${d.head ? ` · ${esc(d.head)} → ${esc(d.base)}` : ''}${d.author ? ` · by ${esc(d.author)}` : ''}</p>`;
    if (stale) h += `<p class="prd-note bad">The last read failed: ${esc(e.error)}</p>`;
    if (d.state === 'open' || d.state === 'draft') {
      const failed = d.ci.checks.filter(c => c.state === 'fail');
      const running = d.ci.checks.filter(c => c.state === 'run');
      h += `<div class="prd-blk"><div class="prd-k ci ${d.ci.state}">CI · ${esc(ciLine(d.ci))}</div>`;
      if (failed.length) h += `<ul class="prd-list">${failed.slice(0, MAX_LIST).map(c => `<li><button class="prd-li" data-act="pr-open" data-url="${esc(c.url || `${p.url}/checks`)}" data-tid="${p.tabId}" type="button" title="${esc(c.name)}${c.note ? `\n${esc(c.note)}` : ''}"><span class="ic fail">${I.fail}</span><b>${esc(c.name)}</b>${c.note ? `<span class="q">${esc(c.note)}</span>` : ''}</button></li>`).join('')}</ul>`;
      if (failed.length > MAX_LIST) h += `<p class="prd-note">${failed.length - MAX_LIST} more failed on GitHub.</p>`;
      if (running.length) h += `<p class="prd-note">Running: ${esc(running.slice(0, 4).map(c => c.name).join(', '))}${running.length > 4 ? ` and ${running.length - 4} more` : ''}</p>`;
      h += '</div>';
      if (d.sonar) {
        const s = d.sonar, det = sonarDetail(s);
        h += `<div class="prd-blk"><div class="prd-k sq ${s.gate === 'failed' ? 'gate' : s.issues ? 'some' : 'clean'}">Sonar · ${esc(sonarLine(s))}${s.url ? ` · <button class="link" data-act="pr-open" data-url="${esc(s.url)}" data-tid="${p.tabId}" type="button">Open</button>` : ''}</div>${det ? `<p class="prd-note">${esc(det)}</p>` : ''}</div>`;
      }
    }
    const th = d.threads;
    h += `<div class="prd-blk"><div class="prd-k cm ${th.unresolved ? 'some' : 'zero'}">${th.unresolved ? `${th.unresolved}${d.threadsCapped ? '+' : ''} unresolved ${th.unresolved === 1 ? 'comment' : 'comments'}` : 'No unresolved comments'}</div>`;
    if (th.items.length) h += `<ul class="prd-list">${th.items.slice(0, MAX_LIST).map(t => `<li><button class="prd-li" data-act="pr-open" data-url="${esc(t.url || `${p.url}/files`)}" data-tid="${p.tabId}" type="button" title="${esc(t.author)}${t.path ? ` on ${esc(t.path)}${t.line ? `:${t.line}` : ''}` : ''}${t.outdated ? ' (outdated)' : ''}\n${esc(t.body)}"><span class="ic cm">${I.cm}</span><b>${esc(t.author)}</b><span class="q">${t.path ? `${esc(t.path.split('/').pop())}${t.line ? `:${t.line}` : ''} · ` : ''}${esc(t.body)}</span>${t.at ? `<span class="rt">${ago(t.at)}</span>` : ''}</button></li>`).join('')}</ul>`;
    if (th.items.length > MAX_LIST) h += `<p class="prd-note">${th.items.length - MAX_LIST} more on GitHub.</p>`;
    return `${h}</div></div>`;
  };
  const prPart = prs.length ? `<div class="prds"><div class="${esc(label)}">${prs.length === 1 ? 'Pull request' : `${prs.length} pull requests`}</div>${prs.map(one).join('')}</div>` : '';
  const runPart = runs.length ? `<div class="prds"><div class="${esc(label)}">${runs.length === 1 ? 'Workflow run' : `${runs.length} workflow runs`}</div>${runs.map(runDetail).join('')}</div>` : '';
  return prPart + runPart;
}

/** One run in full: its title, branch and trigger, the failed jobs with their failed step, and the failed log's tail. */
function runDetail(p) {
  const e = cache[p.key];
  const r = e?.data;
  const stale = e?.errorAt && e.errorAt > (e.at || 0);
  const when = inflight.has(p.key) ? '<span class="ai-spin" aria-hidden="true"></span>Reading…' : e?.at ? `Read ${ago(e.at)}` : '';
  const head = `<div class="prd-head">${runBadgeHtml(p)}<a class="prd-title" href="${esc(r?.url || p.url)}" data-act="pr-open" data-url="${esc(r?.url || p.url)}" data-tid="${p.tabId}" title="${esc(r?.url || p.url)}">${esc(r?.title || r?.name || p.file || `Run ${p.run}`)}</a>
    <span class="prd-when">${when}${native && enabled ? `${when ? ' · ' : ''}<button class="link" data-act="pr-refresh" data-key="${esc(p.key)}" type="button">Refresh</button>` : ''}</span></div>`;
  if (!r) return `<div class="prd">${head}<p class="prd-note">${esc(stale ? `Couldn’t read it: ${e.error}` : hint())}</p></div>`;
  const ago2 = r.started ? ` · started ${ago(r.started)}` : '';
  let h = `<div class="prd">${head}<p class="prd-sub">${esc(r.name)} #${r.number}${r.attempt > 1 ? `, attempt ${r.attempt}` : ''}${p.kind === 'workflow' ? ' (latest run)' : ''} · ${esc(p.repo)}${r.branch ? ` · ${esc(r.branch)}` : ''}${r.event ? ` · ${esc(r.event)}` : ''}${ago2}</p>`;
  if (stale) h += `<p class="prd-note bad">The last read failed: ${esc(e.error)}</p>`;
  const cls = { pass: 'pass', fail: 'fail', run: 'run', wait: 'run' }[r.state] || 'none';
  h += `<div class="prd-blk"><div class="prd-k ci ${cls}">${esc(runLine(r))}</div>`;
  const failed = r.jobs.list.filter(j => j.state === 'fail');
  const running = r.jobs.list.filter(j => j.state === 'run');
  if (failed.length) h += `<ul class="prd-list">${failed.slice(0, MAX_LIST).map(j => `<li><button class="prd-li" data-act="pr-open" data-url="${esc(j.url || r.url)}" data-tid="${p.tabId}" type="button" title="${esc(j.name)}${j.step ? `\nFailed at: ${esc(j.step)}` : ''}"><span class="ic fail">${I.fail}</span><b>${esc(j.name)}</b>${j.step ? `<span class="q">${esc(j.step)}</span>` : ''}</button></li>`).join('')}</ul>`;
  if (failed.length > MAX_LIST) h += `<p class="prd-note">${failed.length - MAX_LIST} more failed on GitHub.</p>`;
  if (running.length) h += `<p class="prd-note">Running: ${esc(running.slice(0, 4).map(j => `${j.name}${j.now ? ` (${j.now})` : ''}`).join(', '))}${running.length > 4 ? ` and ${running.length - 4} more` : ''}</p>`;
  if (r.failedLog) h += `<details class="prd-log"><summary>End of the failed log</summary><pre>${esc(r.failedLog)}</pre></details>`;
  return `${h}</div></div>`;
}

/* ---------- clicks ---------- */

/** data-act="pr-…" clicks. Returns true when handled. */
export function handlePrAction(a, el, e) {
  if (a === 'pr-refresh') { e.stopPropagation(); refreshPr(el.dataset.key); return true; }
  if (a !== 'pr-open') return false;
  e.preventDefault();
  e.stopPropagation();
  openUrl(el.dataset.url, +el.dataset.tid || null).catch(err => ctx.toast(esc(err?.message || String(err))));
  return true;
}

/**
 * Open a PR link: an open tab on that exact address is switched to (and a link to one of the PR's comments
 * scrolls the PR's tab to it); anything else opens next to the PR's tab, in its group, so the checks and
 * Sonar pages stay with the task.
 */
async function openUrl(url, prTabId) {
  if (!/^https:\/\//.test(url || '')) return;
  const norm = u => String(u || '').replace(/[#?].*$/, '').replace(/\/$/, '');
  const tabs = await chrome.tabs.query({});
  const from = prTabId ? tabs.find(t => t.id === prTabId) : null;
  // The PR itself: its tab, whichever of its pages (conversation, files) it is on.
  const same = (from && parsePrUrl(from.url)?.url === norm(url) && from) || tabs.find(t => norm(t.url) === norm(url));
  if (same) {
    // A link to one comment (#discussion_r…) takes the PR's tab there; a link to the PR only brings its tab forward.
    const jump = /#./.test(url) && same.url !== url;
    await chrome.tabs.update(same.id, jump ? { active: true, url } : { active: true });
    await chrome.windows.update(same.windowId, { focused: true });
    return;
  }
  const t = await chrome.tabs.create({ url, active: true, ...(from ? { windowId: from.windowId, index: from.index + 1, openerTabId: from.id } : {}) });
  if (from && from.groupId >= 0) await chrome.tabs.group({ tabIds: [t.id], groupId: from.groupId }).catch(() => {});
  if (from) await chrome.windows.update(from.windowId, { focused: true }).catch(() => {});
}
