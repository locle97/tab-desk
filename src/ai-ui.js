// AI summaries on the Tab Desk page: a one-sentence summary under every tab, a one-sentence
// summary per group, AI settings, and custom instructions (general, per group, per URL pattern).
// The engines live in lib/ai.js.

import { lanesPanelHtml, wireLanes } from './lanes-ui.js';
import { currentLanes } from './lib/board.js';
import { LANES_KEY } from './lib/lanes.js';
import { presetsPanelHtml, wirePresets } from './watch-presets-ui.js';
import { loadPresets, savePresets } from './lib/watch.js';
import * as AI from './lib/ai.js';
import * as KEYS from './lib/keys.js';
import {
  groupKey, chooseEngine, DEFAULT_MODEL, DEFAULT_CLAUDE_MODEL, DEFAULT_CLAUDE_CODE_MODEL, CLAUDE_CODE_MODEL_RE, claudeCodeInstallCommand, CLOUDS, cloudOf, cloudConsent, usageSummary, USAGE_PROVIDERS, consentKey, MAX_INSTRUCTIONS, MAX_RULES,
  staleCheck, addMark, stableTitle, nextRefreshAt, REFRESH, EVERY_MIN, EVERY_MAX, insightKey, isReadableUrl, notLoaded, compilePattern, suggestPattern, rulesFor,
  INSTRUCTION_TEMPLATE, DEFAULT_TAB_INSTRUCTIONS, baseTabPrompt,
} from './lib/ai-core.js';
import { getTabStrip, saveTabStrip } from './lib/tab-strip.js';
import { parseFields, factsLine, PRESETS } from './lib/fields.js';
import { JEV_ORIGINS, JEV_KEY_PAGE, JEV_MIN_CONFIDENCE } from './lib/jev.js';

const ORIGINS = { gemini: ['https://generativelanguage.googleapis.com/*'], claude: ['https://api.anthropic.com/*'] };
const KEY_PAGE = { gemini: 'https://aistudio.google.com/apikey', claude: 'https://platform.claude.com/settings/keys' };
const KEY_CLOUDS = ['gemini', 'claude']; // the clouds that use an API key (Claude Code uses the helper instead)
/** Who made a saved summary, for its badge: "On-device", "Gemini · cloud", "Claude · cloud", "Claude Code" or "No AI". */
const engineLabel = ins => (ins.engine === 'cloud' ? CLOUDS[cloudOf(ins)].badge : ins.engine === 'none' ? 'No AI' : 'On-device');

const IC = {
  lanes: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="5" height="16" rx="1.5"/><rect x="10" y="4" width="5" height="11" rx="1.5"/><rect x="17" y="4" width="4" height="7" rx="1.5"/></svg>',
  spark: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l1.8 4.7L18.5 9.5l-4.7 1.8L12 16l-1.8-4.7L5.5 9.5l4.7-1.8L12 3Z"/><path d="M19 15l.8 2.2L22 18l-2.2.8L19 21l-.8-2.2L16 18l2.2-.8L19 15Z"/></svg>',
  gear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1"/></svg>',
  note: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20h4L19 9l-4-4L4 16v4Z"/><path d="M13.5 6.5l4 4"/></svg>',
  refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 5v6h-6"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>',
  info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><circle cx="12" cy="7.8" r=".6" fill="currentColor"/></svg>',
  chart: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/></svg>',
  gauge: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 18a9 9 0 1 1 17 0"/><path d="m12 14 4-5"/><circle cx="12" cy="14" r="1.2" fill="currentColor"/></svg>',
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 5 5 9-10"/></svg>',
};

let ctx = null;
let state = { settings: AI.DEFAULT_SETTINGS, hasKey: false, local: 'unavailable', localApi: null, access: false };

/* ---------- per-tab work queue ---------- */
const queue = [];            // [{ tabId, force, wake }]
const queued = new Set();    // tab ids waiting
const busy = new Set();      // tab ids running
const tabErrors = new Map(); // tab id -> message
const waking = new Set();    // tab ids being loaded so they can be read (see wakeTab)
const waiters = new Map();   // tab id -> [resolve]
const groupRuns = new Map(); // group id -> { status, text, statusText, progress, error, code, ctrl }
let workers = 0;

/* ---------- setup ---------- */

export async function initAi(c) {
  ctx = c;
  // Debugging without UI: in Tab Desk's DevTools console, tabDeskAiLog() lists the prompts sent to
  // the AI and its answers (newest last); tabDeskAiLog(n) prints the full text of entry n.
  const log = async n => {
    const list = await AI.promptLog();
    if (n != null) { const e = list.at(n); if (e) console.log(`--- ${e.kind} · ${e.engine} · ${e.at}\n\n[system]\n${e.system}\n\n[user]\n${e.user}\n\n[output]\n${e.output}${e.error ? `\n\n[error]\n${e.error}` : ''}`); return e; }
    console.table(list.map((e, i) => ({ n: i, at: e.at, kind: e.kind, engine: e.engine, model: e.model || e.api || '', page: e.title || e.group || '', ms: e.ms, output: (e.error ? `ERROR: ${e.error}` : e.output).slice(0, 120) })));
    return list;
  };
  log.clear = () => AI.clearPromptLog();
  window.tabDeskAiLog = log;
  await Promise.all([refreshState(), AI.loadInsights()]);
  AI.onSettingsChanged(async () => { await refreshState(); ctx.render(); kickAuto(); });
  AI.onInsightsChanged(schedulePaint);
  watchTabs();
  followWatchers();
  loadLastRefresh();
  chrome.permissions.onAdded.addListener(refreshAccess);
  chrome.permissions.onRemoved.addListener(refreshAccess);
  document.getElementById('settingsBtn')?.addEventListener('click', () => openAiSettings());
  warnPlainKeys();
  paintSideButton();
}

async function refreshState() {
  const [st, access] = await Promise.all([AI.engineState(), AI.hasPageAccess()]);
  state = { ...st, access };
  paintSideButton();
}
async function refreshAccess() { state.access = await AI.hasPageAccess(); }

function paintSideButton() {
  const b = document.getElementById('settingsBtn');
  if (!b) return;
  b.innerHTML = `${IC.gear}<span>Settings</span>`;
}

const esc = s => ctx.esc(s);
export const aiEnabled = () => state.settings.enabled;
const urlOf = t => t.url || t.pendingUrl || '';

/* ---------- markup hooks used by dashboard.js ---------- */

/** Sparkle button on a tab row: summarize this tab again. */
export function tabSumButton(t) {
  if (!aiEnabled()) return '';
  return `<button class="icon-btn" data-act="ai-tab" type="button" title="Summarize tab" aria-label="Summarize ${esc(t.title || 'tab')}">${IC.spark}</button>`;
}

/** Kept for older call sites: tab summaries now show as a line under the title (tabLine). */
export const tabSumRow = () => '';

/** A button that opens Settings on a page rule for pages like this tab (its instructions, fields, watch words). */
export function tabRuleButton(t) {
  if (!aiEnabled() || !isReadableUrl(urlOf(t))) return '';
  const n = rulesFor(state.settings.rules, urlOf(t)).length;
  return `<button class="icon-btn" data-act="ai-rule" type="button" title="AI instructions for pages like this${n ? ` (${n} ${n === 1 ? 'rule' : 'rules'})` : ''}" aria-label="AI instructions for pages like this">${IC.note}</button>`;
}

/** The line under a tab's title: where the page stands, in one sentence. */
export function tabLine(t) {
  if (!aiEnabled()) return '';
  return `<span class="ai-line" data-ai-tab="${t.id}">${tabLineInner(t)}</span>`;
}
function tabLineInner(t) {
  if (waking.has(t.id)) return '<span class="ai-spin" aria-hidden="true"></span><span class="ai-dim">Loading the tab to read it…</span>';
  if (busy.has(t.id)) return '<span class="ai-spin" aria-hidden="true"></span><span class="ai-dim">Summarizing…</span>';
  if (tabErrors.has(t.id)) return `<span class="ai-bad" title="${esc(tabErrors.get(t.id))}">${esc(tabErrors.get(t.id))}</span>`;
  const ins = AI.tabInsight(urlOf(t));
  if (ins?.summary) {
    if (ins.stale) return `<span class="ai-sum is-stale" title="${esc(ins.summary)}\n${esc(STALE)}"><span class="ai-stale-tag">Outdated</span> ${esc(ins.summary)}</span>`;
    const meta = `${writtenLine(ins)}${ins.readable === false ? ' · from the title only' : ''}${ins.facts ? `\n${ins.facts}` : ''}`;
    return `<span class="ai-sum" title="${esc(ins.summary)}\n${esc(meta)}">${esc(ins.summary)}</span>`;
  }
  if (queued.has(t.id)) return '<span class="ai-dim">Waiting to summarize…</span>';
  if (notLoaded(t) && isReadableUrl(urlOf(t))) return '<span class="ai-dim" title="Chrome hasn’t loaded this tab yet. Summarize loads it to read it.">Not loaded yet</span>';
  return '';
}

/**
 * Summarize several groups, one after another, after one access / consent check.
 * `onProgress({ done, total, current })` is called as each tab finishes (total = tabs in all the groups),
 * `onDone({ stopped })` once every group ran or `stopAll()` stopped the pass. Returns false when
 * nothing started (AI off, or a consent or access question is showing instead).
 */
let allPass = null;
export function summarizeAll(ids, { onProgress, onDone } = {}) {
  if (!aiEnabled() || !ids.length) return false;
  const s = state.settings;
  const engine = chooseEngine({ kind: 'group', setting: s.engine, local: state.local, hasKey: state.hasKey });
  if (!state.access && !s.pageAccessDeclined) { explainAccess(() => summarizeAll(ids, { onProgress, onDone })); return false; }
  if (engine === 'cloud' && !cloudConsent(s)) { askCloudConsent('group', () => summarizeAll(ids, { onProgress, onDone })); return false; }
  const pass = allPass = { stopped: false, done: 0, skipped: 0, total: ids.reduce((n, id) => n + (ctx.groupById(id)?.tabs.length || 0), 0) };
  (async () => {
    for (const id of ids) {
      if (pass.stopped) break;
      const g = ctx.groupById(id);
      onProgress?.({ done: pass.done, total: pass.total, current: g?.name || '' });
      await runGroup(id, false, skipped => { pass.done++; if (skipped) pass.skipped++; onProgress?.({ done: pass.done, total: pass.total, current: g?.name || '' }); });
    }
    if (allPass === pass) allPass = null;
    onDone?.({ stopped: pass.stopped, done: pass.done, skipped: pass.skipped, total: pass.total });
  })();
  return true;
}
/** Stop a running summarizeAll pass: no further group starts, and the current one is stopped. */
export function stopAll() {
  if (!allPass) return;
  allPass.stopped = true;
  for (const r of groupRuns.values()) r.ctrl?.abort();
}
/** A tab's one-line summary, or ''. */
export function tabSummary(t) {
  if (!aiEnabled()) return '';
  return AI.tabInsight(urlOf(t))?.summary || '';
}
/** When the tab's summary was last written (ms), or 0. */
export function tabWrittenAt(t) {
  if (!aiEnabled()) return 0;
  return AI.tabInsight(urlOf(t))?.at || 0;
}
/** The tab is being read or summarized right now. */
export const tabBusy = t => busy.has(t.id) || waking.has(t.id) || queued.has(t.id);
/** Summarize one group and its tabs (call from a click). */
export const summarizeGroup = g => start('group', g.id);
export const sparkIcon = () => IC.spark;
export const anyGroupRunning = () => [...groupRuns.values()].some(r => r.status === 'running');

export function groupSumButtons() {
  if (!aiEnabled()) return '';
  return `<button class="btn" data-act="ai-group" type="button" title="Summarize this group and each of its tabs">${IC.spark} Summarize</button>`;
}

/** Compact Summarize button for a group card on the dashboard. */
export function cardSumButton(g) {
  if (!aiEnabled()) return '';
  const run = g && groupRuns.get(g.id)?.status === 'running';
  const tip = run ? 'Summarizing…' : 'Summarize this group and each of its tabs';
  return `<button class="icon-btn ai-card-btn${run ? ' is-busy' : ''}" data-act="ai-group" type="button" title="${esc(tip)}" aria-label="Summarize ${esc(g?.name || 'this group')}"${run ? ' disabled' : ''}>${IC.spark}</button>`;
}

/** The group's one-sentence summary. `detail` also shows the instructions chip when there's no summary. */
export function groupSumCard(g, { detail = false } = {}) {
  if (!aiEnabled()) return '';
  const run = groupRuns.get(g.id);
  const ins = AI.groupInsight(g.name);
  if (!run && !ins) {
    const own = state.settings.groups[groupKey(g.name)];
    return detail && own ? `<div class="ai-instr-chip">${IC.note}<span>This group has its own AI instructions.</span><button class="link" data-act="ai-instr" type="button">Edit</button></div>` : '';
  }
  return `<div data-sum="group:${g.id}"${detail ? '' : ' class="ai-gline-wrap"'}>${detail ? groupSumInner(g, true) : groupLineInner(g)}</div>`;
}

/** On a dashboard card: the group's summary as one muted line, with refresh and edit on hover. */
function groupLineInner(g) {
  const run = groupRuns.get(g.id);
  const ins = AI.groupInsight(g.name);
  if (run?.status === 'running') {
    const text = run.text || run.statusText || 'Working…';
    return `<div class="ai-gline is-running" role="status"><span class="ai-spin" aria-hidden="true"></span><p class="ai-gtext dim">${esc(text)}</p>
      <span class="ai-tools"><button class="icon-btn" data-act="ai-stop" type="button" title="Stop" aria-label="Stop summarizing">${IC.close}</button></span></div>`;
  }
  if (run?.status === 'error') {
    const fix = ['key', 'model', 'no-engine', 'locked', 'keychain'].includes(run.code) ? 'ai-settings' : 'ai-refresh';
    return `<div class="ai-gline is-error"><p class="ai-gtext ai-bad" title="${esc(run.error)}">${esc(run.error)}</p>
      <span class="ai-tools always"><button class="link" data-act="${fix}" type="button">${fix === 'ai-settings' ? 'Settings' : 'Try again'}</button></span></div>`;
  }
  if (!ins?.summary) return '';
  const meta = `${engineLabel(ins)} · ${ago(ins.at)}`;
  return `<div class="ai-gline"><p class="ai-gtext" data-act="ai-expand" title="${esc(ins.summary)}\n${esc(meta)}">${esc(ins.summary)}</p>
    <span class="ai-tools">
      <button class="icon-btn" data-act="ai-refresh" type="button" title="Summarize again" aria-label="Summarize again">${IC.refresh}</button>
      <button class="icon-btn" data-act="ai-instr" type="button" title="AI instructions for this group" aria-label="AI instructions for this group">${IC.note}</button>
    </span></div>`;
}

function groupSumInner(g, detail) {
  const run = groupRuns.get(g.id);
  const ins = AI.groupInsight(g.name);
  const running = run?.status === 'running';
  let body = '';
  if (running) {
    body = run.text ? `<p class="ai-gtext">${esc(run.text)}</p>` : '';
    body += `<div class="ai-status" role="status">${run.progress != null ? `<span class="ai-bar"><i style="width:${Math.round(run.progress * 100)}%"></i></span>` : '<span class="ai-spin" aria-hidden="true"></span>'}${esc(run.statusText || 'Working…')}</div>`;
  } else if (run?.status === 'error') {
    const fix = ['key', 'model', 'no-engine', 'locked', 'keychain'].includes(run.code) ? '<button class="btn sm" data-act="ai-settings" type="button">Open Settings</button>' : '<button class="btn sm" data-act="ai-refresh" type="button">Try again</button>';
    body = `${ins?.summary ? `<p class="ai-gtext">${esc(ins.summary)}</p>` : ''}<div class="ai-error">${esc(run.error)} ${fix}</div>`;
  } else if (ins?.summary) {
    body = `<p class="ai-gtext">${esc(ins.summary)}</p>`;
  }
  const engine = ins && !running ? `<span class="ai-engine${ins.engine === 'cloud' ? ' cloud' : ''}">${esc(engineLabel(ins))}</span><span class="ai-when">${esc(ago(ins.at))}</span>` : '';
  const tools = running
    ? '<button class="btn ghost sm" data-act="ai-stop" type="button">Stop</button>'
    : `<button class="icon-btn" data-act="ai-refresh" type="button" title="Summarize again" aria-label="Summarize again">${IC.refresh}</button>
       <button class="icon-btn" data-act="ai-instr" type="button" title="AI instructions for this group" aria-label="AI instructions for this group">${IC.note}</button>
       <button class="icon-btn" data-act="ai-dismiss" type="button" title="Remove this summary" aria-label="Remove this summary">${IC.close}</button>`;
  const notes = [];
  if (detail && ins && !running) {
    if (ins.unreadable?.length) notes.push(`${ins.unreadable.length === 1 ? '1 tab' : `${ins.unreadable.length} tabs`} couldn’t be read and counted by title only.`);
    if (ins.skipped) notes.push(`Used the 20 most recent tabs; ${ins.skipped} more were left out.`);
  }
  return `<section class="ai-gsum${detail ? ' detail' : ''}" aria-label="Group summary" aria-busy="${running}">
    <div class="ai-ghead"><span class="ai-title">${IC.spark}${detail ? 'What this group is about' : 'Summary'}</span>${engine}<span class="ai-tools">${tools}</span></div>
    ${body}${notes.length ? `<div class="ai-note">${notes.join(' ')}</div>` : ''}</section>`;
}

export function aiCommands(cur) {
  if (!aiEnabled()) return [{ type: 'cmd', label: 'Settings', sub: 'AI summaries are off', ico: IC.gear, run: () => openAiSettings() }];
  const c = [];
  if (cur) {
    c.push({ type: 'cmd', label: `Summarize “${cur.name}”`, sub: 'One sentence for the group and each tab', ico: IC.spark, run: () => start('group', cur.id) });
    c.push({ type: 'cmd', label: `AI instructions for “${cur.name}”`, sub: 'Tell the AI how to summarize this group', ico: IC.note, run: () => openGroupInstructions(cur) });
  }
  c.push({ type: 'cmd', label: 'Settings', sub: 'AI engine, Gemini or Claude API key, Claude Code, summary instructions', ico: IC.gear, run: () => openAiSettings() });
  return c;
}

/** Extra items for the group "more" menu. */
export function groupMenuItems(g) {
  if (!aiEnabled()) return [];
  const has = !!state.settings.groups[groupKey(g.name)];
  const items = [];
  items.push({ html: `<span>${has ? 'Edit' : 'Add'} AI instructions for this group…</span>`, run: () => openGroupInstructions(g) });
  return items;
}

/** Keep a group's instructions (and summary) when it is renamed. */
export async function onGroupRenamed(oldName, newName) {
  const from = groupKey(oldName), to = groupKey(newName);
  const groups = { ...state.settings.groups };
  if (!groups[from] || from === to || groups[to]) return;
  groups[to] = groups[from];
  delete groups[from];
  await AI.saveSettings({ groups });
}

/** Clicks on data-act="ai-*". Returns true when handled. */
export function handleAiAction(a, el, row, g) {
  const key = el.closest('[data-sum]')?.dataset.sum;
  const tid = row ? +row.dataset.id : null;
  switch (a) {
    case 'ai-tab': start('tab', tid); return true;
    case 'ai-group': if (g) start('group', g.id); return true;
    case 'ai-refresh': if (key) { const [kind, id] = key.split(':'); start(kind, +id, { force: true }); } return true;
    case 'ai-stop': if (key) groupRuns.get(+key.split(':')[1])?.ctrl?.abort(); return true;
    case 'ai-dismiss': if (g) { groupRuns.delete(g.id); AI.clearGroupInsight(g.name); } return true;
    case 'ai-instr': if (g) openGroupInstructions(g); return true;
    case 'ai-settings': openAiSettings(); return true;
    case 'ai-refresh-now': refreshNow(); return true;
    case 'ai-rule': { const x = tid != null ? ctx.tabById(tid) : null; if (x) openAiSettings({ newRule: suggestPattern(urlOf(x.t)), rulesFor: urlOf(x.t) }); return true; }
    case 'ai-expand': el.classList.toggle('is-open'); return true;
  }
  return false;
}

/* ---------- running ---------- */

/**
 * Start from a click, so Chrome sees a user gesture (needed for the permission prompt and the first
 * on-device model download).
 */
function start(kind, id, { force = false } = {}) {
  const s = state.settings;
  const engine = chooseEngine({ kind, setting: s.engine, local: state.local, hasKey: state.hasKey });
  if (!state.access && !s.pageAccessDeclined) return explainAccess(() => start(kind, id, { force }));
  if (engine === 'cloud' && !cloudConsent(s)) return askCloudConsent(kind, () => start(kind, id, { force }));
  if (kind === 'tab') {
    tabErrors.delete(id);
    enqueue(id, true, true, true);
  } else runGroup(id, force);
}

/**
 * Queue a tab to summarize. `wake`: you asked for it (a click), so a tab Chrome hasn't loaded is loaded
 * to read it, then put back to sleep. Without it (automatic refresh) such a tab keeps its summary.
 */
function enqueue(tabId, force = false, front = false, wake = false) {
  if (busy.has(tabId)) return new Promise(r => addWaiter(tabId, r));
  const p = new Promise(r => addWaiter(tabId, r));
  if (queued.has(tabId)) {
    const i = queue.findIndex(q => q.tabId === tabId);
    if (force && i >= 0) queue[i].force = true;
    if (wake && i >= 0) queue[i].wake = true;
    return p;
  }
  queued.add(tabId);
  front ? queue.unshift({ tabId, force, wake }) : queue.push({ tabId, force, wake });
  paintTab(tabId);
  pump();
  return p;
}
function addWaiter(id, r) { (waiters.get(id) || waiters.set(id, []).get(id)).push(r); }
function settle(id) { (waiters.get(id) || []).forEach(r => r()); waiters.delete(id); }

function pump() {
  const cloud = chooseEngine({ kind: 'tab', setting: state.settings.engine, local: state.local, hasKey: state.hasKey }) === 'cloud';
  const max = cloud ? 3 : 1;
  while (workers < max && queue.length) {
    const job = queue.shift();
    queued.delete(job.tabId);
    workers++;
    runTab(job).finally(() => { workers--; pump(); });
  }
}

/**
 * Is this page open in more than one group? Its summary is saved once per address, so two groups
 * share it. Each group's instructions would give a different summary, and summarizing one group
 * would rewrite the summary of the tab under the other group, back and forth.
 */
function sharedPage(t) {
  const k = insightKey(urlOf(t));
  const owners = new Set(ctx.allTabs().filter(x => insightKey(urlOf(x.t)) === k).map(x => x.owner?.id ?? 'inbox'));
  return owners.size > 1;
}

async function runTab({ tabId, force, wake }) {
  const x = ctx.tabById(tabId);
  if (!x) { settle(tabId); return; }
  // A page shared by several groups keeps its summary while the page itself hasn't changed.
  const reuse = !force && sharedPage(x.t);
  busy.add(tabId);
  tabErrors.delete(tabId);
  paintTab(tabId);
  let tab = x.t, slept = false;
  try {
    if (wake && state.access && isReadableUrl(urlOf(tab)) && (notLoaded(tab) || tab.status !== 'complete')) {
      slept = notLoaded(tab);
      tab = await wakeTab(tabId, slept);
    }
    // Still not loaded (it failed to load in time): summarizeTab keeps the saved summary.
    await AI.summarizeTab(tab, { force, reuse, access: state.access, groupName: x.owner?.name ?? null, history: x.owner ? ctx.boardContextFor?.(x.owner.name) || '' : '' });
    marks.delete(tabId);
  } catch (e) {
    if (e?.name !== 'AbortError') { console.warn('Summary failed', e); tabErrors.set(tabId, e?.message || String(e)); }
  }
  // It was asleep before we loaded it: put it back to sleep, unless you opened it meanwhile or
  // asked to keep such tabs loaded (Settings › Performance).
  if (slept && !state.settings.keepLoaded) await chrome.tabs.get(tabId).then(t => (t.active ? null : chrome.tabs.discard(tabId))).catch(() => {});
  busy.delete(tabId);
  if (state.local !== 'available') refreshState();
  paintTab(tabId);
  paintNext();
  settle(tabId);
}

const LOAD_TIMEOUT = 20 * 1000;
/**
 * Load a tab Chrome hasn't loaded (asleep, or restored after a restart and not opened yet) or wait for
 * one that is still loading, so its text can be read. Resolves with the tab as it is then, loaded or not.
 */
async function wakeTab(tabId, reload) {
  waking.add(tabId);
  paintTab(tabId);
  try {
    const loaded = new Promise(resolve => {
      const timer = setTimeout(done, LOAD_TIMEOUT);
      function done() { clearTimeout(timer); chrome.tabs.onUpdated.removeListener(on); resolve(); }
      function on(id, info) { if (id === tabId && info.status === 'complete') done(); }
      chrome.tabs.onUpdated.addListener(on);
      // It may have finished loading before the listener was added.
      chrome.tabs.get(tabId).then(t => { if (!notLoaded(t) && t.status === 'complete') done(); }, done);
    });
    if (reload) await chrome.tabs.reload(tabId).catch(() => {});
    await loaded;
    return await chrome.tabs.get(tabId);
  } finally {
    waking.delete(tabId);
  }
}

async function runGroup(id, force, onTab = null) {
  const g = ctx.groupById(id);
  if (!g) return;
  groupRuns.get(id)?.ctrl?.abort();
  const run = { status: 'running', text: '', statusText: 'Summarizing tabs…', progress: null, ctrl: new AbortController() };
  groupRuns.set(id, run);
  ctx.renderMain();
  const paint = () => paintGroup(id);
  try {
    // Every tab first, so the group sentence uses fresh tab summaries.
    let done = 0;
    const tabs = g.tabs.filter(t => isReadableUrl(urlOf(t)) || !state.access);
    for (let i = tabs.length; i < g.tabs.length; i++) onTab?.(true); // pages Tab Desk can't read (chrome:// and the like)
    run.statusText = `Summarizing tabs: 0 of ${tabs.length}`;
    paint();
    // Summarize again redoes the group's own tabs, not pages it shares with another group (see sharedPage).
    await Promise.all(tabs.map(t => enqueue(t.id, force && !sharedPage(t), false, true).then(() => { done++; onTab?.(); run.statusText = `Summarizing tabs: ${done} of ${tabs.length}`; paint(); })));
    if (run.ctrl.signal.aborted) throw new DOMException('Stopped', 'AbortError');
    const live = ctx.groupById(id) || g;
    await AI.summarizeGroup({ name: live.name, tabs: live.tabs }, {
      force, signal: run.ctrl.signal, access: state.access,
      onChunk: text => { run.text = text; run.statusText = 'Writing…'; paint(); },
      onProgress: f => { run.progress = f; run.statusText = `Downloading the on-device model… ${Math.round(f * 100)}%`; paint(); },
      onStatus: text => { run.statusText = text; paint(); },
    });
    groupRuns.delete(id);
  } catch (e) {
    if (e?.name === 'AbortError') groupRuns.delete(id);
    else { console.error(e); Object.assign(run, { status: 'error', error: e?.message || String(e), code: e?.code }); }
  }
  if (state.local !== 'available') refreshState();
  paint();
}

/* ---------- keeping summaries up to date ---------- */
// Summaries are rewritten only when you press Summarize, or by the interval refresh every
// `settings.every` minutes. Between those, a tab that gives a change signal (a new address, a reload,
// a title change with unread counts aside) is read once it settles, and its summary is marked outdated
// if the page changed in a way that matters (AI.checkTab, no model call). Leaving a tab you were on for
// a few seconds summarizes it (when the refresh setting allows a model), so its summary is current;
// the model is skipped if the page didn't change. When Tab Desk opens, tabs visited since their last check are read too. Every Tab Desk page
// records the signals, but only one acts on them (the full page when it is open).

const LAST_REFRESH_KEY = 'aiLastRefresh';
const marks = new Map();     // tab id -> { reason, due } change signal not acted on yet
const checking = new Set();  // tab ids being read for a staleness check
const sighted = new Set();   // tab ids this page has looked at since it opened
const titles = new Map();    // tab id -> last title seen
const activeIn = new Map();  // window id -> { tabId, since }
let items = [], runner = false, autoTimer = null, lastRefresh = null;

function mark(tabId, reason) {
  marks.set(tabId, addMark(marks.get(tabId), reason));
  kickAuto(REFRESH.settle + 100);
}

function watchTabs() {
  chrome.tabs.onUpdated.addListener((id, info) => {
    if (waking.has(id)) return; // Tab Desk is loading it to read it: not a change in the page
    if (info.url) mark(id, 'nav');
    else if (info.status === 'loading') mark(id, 'reload');
    if (info.title != null) {
      const before = titles.get(id);
      titles.set(id, info.title);
      if (before != null && stableTitle(before) !== stableTitle(info.title)) mark(id, 'title');
    }
    // Settled counts from when loading ends.
    if (info.status === 'complete' && marks.has(id)) mark(id, marks.get(id).reason);
  });
  chrome.tabs.onActivated.addListener(({ tabId, windowId }) => {
    const prev = activeIn.get(windowId), now = Date.now();
    if (prev && prev.tabId !== tabId && now - prev.since >= REFRESH.left) mark(prev.tabId, 'left');
    activeIn.set(windowId, { tabId, since: now });
  });
  chrome.tabs.onRemoved.addListener(id => { marks.delete(id); sighted.delete(id); titles.delete(id); });
}

/* ---------- watched tabs: no summaries while watching ---------- */
// A watched tab changes all the time while its agent or pipeline runs. Summarizing it on every change
// spends tokens on news the watcher is already following, so the automatic summaries skip it while a
// watcher checks it. When the watcher settles (done, failed, needs you), the tab is summarized once.
const watchedTabIds = new Set();     // tab ids with a running watcher
let watcherStates = new Map();       // watcher id -> state, to notice the moment one settles

function followWatchers() {
  const apply = (list, first) => {
    const prev = watcherStates;
    watcherStates = new Map((list || []).map(w => [w.id, w.state]));
    watchedTabIds.clear();
    for (const w of list || []) if (w.state === 'on' && w.tabId != null) watchedTabIds.add(w.tabId);
    if (first) return;
    // Settled just now: summarize its tab once, with the result in.
    for (const w of list || []) {
      if (w.state === 'on' || prev.get(w.id) !== 'on' || w.tabId == null || watchedTabIds.has(w.tabId)) continue;
      if (runner && state.settings.enabled && state.access && refreshAllowed()) { tabErrors.delete(w.tabId); enqueue(w.tabId, false); }
    }
  };
  chrome.storage.local.get('watchers').then(r => apply(r.watchers, true)).catch(() => {});
  chrome.storage.onChanged.addListener((ch, area) => { if (area === 'local' && ch.watchers) apply(ch.watchers.newValue, false); });
}
/** True while a watcher checks this tab: the automatic summaries leave it alone. */
export const isWatchedTab = id => watchedTabIds.has(id);

/** Look again after `ms`, unless a pass is already due sooner. */
function kickAuto(ms = 250) {
  const at = Date.now() + ms;
  if (autoTimer && autoTimer.at <= at) return;
  clearTimeout(autoTimer?.id);
  autoTimer = { at, id: setTimeout(() => { autoTimer = null; autoPass(); }, ms) };
}

/** May the interval refresh call a model now? Never downloads a model or uses the cloud without consent. */
function refreshAllowed() {
  const s = state.settings;
  if (s.auto === 'off') return false;
  const engine = chooseEngine({ kind: 'tab', setting: s.engine, local: state.local, hasKey: state.hasKey });
  if (!engine) return false;
  if (engine === 'local' && state.local !== 'available') return false;
  if (engine === 'cloud' && (s.auto !== 'all' || !cloudConsent(s))) return false;
  return true;
}

const liveTab = t => t.status === 'complete' && !t.discarded && !t.frozen && !t.incognito && isReadableUrl(urlOf(t));

/**
 * Called after every refresh with all open tabs. `run`: this page is the one that acts on change
 * signals and runs the interval refresh.
 */
export function noticeTabs(list, { run = true } = {}) {
  items = list;
  runner = run;
  for (const { t } of list) {
    if (!titles.has(t.id)) titles.set(t.id, t.title || '');
    if (t.active && activeIn.get(t.windowId)?.tabId !== t.id) activeIn.set(t.windowId, { tabId: t.id, since: t.lastAccessed || Date.now() });
  }
  autoPass();
}

async function autoPass() {
  const s = state.settings;
  if (!runner || !s.enabled || !state.access) return;
  const now = Date.now();
  let next = Infinity;

  const canRun = refreshAllowed();
  // Change signals: read the tab and mark its summary outdated if the page changed.
  for (const { t, owner } of items) {
    if (!liveTab(t) || checking.has(t.id) || queued.has(t.id) || busy.has(t.id)) continue;
    // Watched: no summary until the watcher has a result (it summarizes the tab then).
    if (watchedTabIds.has(t.id)) { marks.delete(t.id); continue; }
    const m = marks.get(t.id);
    // You left this tab: summarize it (the model is skipped when the page didn't change).
    if (m?.reason === 'left' && canRun && !t.active) {
      if (now < m.due) { next = Math.min(next, m.due); continue; }
      marks.delete(t.id);
      sighted.add(t.id);
      tabErrors.delete(t.id);
      enqueue(t.id, false);
      continue;
    }
    const r = staleCheck({ ins: AI.tabInsight(urlOf(t)), mark: m, active: t.active, lastAccessed: t.lastAccessed, firstSight: !sighted.has(t.id), now });
    sighted.add(t.id);
    if (r.at) { next = Math.min(next, r.at); continue; }
    if (!r.reason) { if (!r.waiting) marks.delete(t.id); continue; }
    marks.delete(t.id);
    checking.add(t.id);
    AI.checkTab(t, { access: state.access, groupName: owner?.name ?? null })
      .catch(e => console.warn('Check failed', e))
      .finally(() => { checking.delete(t.id); paintTab(t.id); });
  }

  // Interval refresh: summarize again where the page changed (the model is skipped where it didn't).
  if (canRun) {
    if (lastRefresh == null) {
      // The first time, start counting now rather than summarizing every tab at once.
      lastRefresh = (await chrome.storage.local.get(LAST_REFRESH_KEY))[LAST_REFRESH_KEY];
      if (!lastRefresh) { lastRefresh = Date.now(); chrome.storage.local.set({ [LAST_REFRESH_KEY]: lastRefresh }); }
    }
    const due = nextRefreshAt(lastRefresh, s.every);
    if (Date.now() >= due) {
      lastRefresh = Date.now();
      chrome.storage.local.set({ [LAST_REFRESH_KEY]: lastRefresh });
      for (const { t } of items) if (liveTab(t) && !tabErrors.has(t.id) && !watchedTabIds.has(t.id)) { refreshing.add(t.id); enqueue(t.id, false); }
      next = Math.min(next, nextRefreshAt(lastRefresh, s.every));
    } else next = Math.min(next, due);
  }
  paintNext();
  if (next < Infinity) kickAuto(Math.max(1000, next - Date.now()));
}

/* ---------- next refresh countdown ---------- */
// "Next refresh in 12 min" in the dashboard and side panel headers. Clicking it refreshes now.

const refreshing = new Set(); // tab ids queued by the running interval refresh
let nextTimer = null;

async function loadLastRefresh() {
  if (lastRefresh == null) lastRefresh = (await chrome.storage.local.get(LAST_REFRESH_KEY))[LAST_REFRESH_KEY] || null;
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area !== 'local' || !(LAST_REFRESH_KEY in ch)) return;
    lastRefresh = ch[LAST_REFRESH_KEY].newValue || null;
    paintNext();
    kickAuto();
  });
  nextTimer = setInterval(paintNext, 15 * 1000);
}

function nextInner() {
  const s = state.settings;
  if (!s.enabled || !state.access || !refreshAllowed()) return null;
  const left = [...refreshing].filter(id => queued.has(id) || busy.has(id)).length;
  if (left) return { text: `Refreshing… ${left} left`, tip: 'Summarizing tabs whose page changed' };
  if (!lastRefresh) return { text: `Next refresh in ${s.every} min`, tip: 'Refresh now' };
  const ms = nextRefreshAt(lastRefresh, s.every) - Date.now();
  const text = ms <= 30 * 1000 ? 'Refreshing soon' : ms < 60 * 60 * 1000 ? `Next refresh in ${Math.ceil(ms / 60000)} min` : `Next refresh in ${Math.floor(ms / 3600000)} h ${Math.ceil((ms % 3600000) / 60000)} min`;
  return { text, tip: `Tabs that changed are summarized again every ${s.every} min. Click to refresh now.` };
}

/** The countdown chip for a header, or '' when there is no automatic refresh. */
export function nextRefreshChip() {
  if (!aiEnabled()) return '';
  return `<span class="ai-next-wrap" data-ai-next>${nextChipInner()}</span>`;
}
function nextChipInner() {
  const n = nextInner();
  if (!n) return '';
  return `<button class="ai-next" data-act="ai-refresh-now" type="button" title="${esc(n.tip)}">${IC.refresh}<span>${esc(n.text)}</span></button>`;
}
function paintNext() {
  for (const id of [...refreshing]) if (!queued.has(id) && !busy.has(id)) refreshing.delete(id);
  document.querySelectorAll('[data-ai-next]').forEach(el => { const h = nextChipInner(); if (el.innerHTML !== h) el.innerHTML = h; });
}

/** Run the interval refresh now, in whichever Tab Desk page runs it (the others hear it through storage). */
function refreshNow() {
  lastRefresh = 1;
  chrome.storage.local.set({ [LAST_REFRESH_KEY]: 1 });
  kickAuto(50);
}

/* ---------- painting ---------- */

let paintTimer = null;
function schedulePaint() {
  if (paintTimer) return;
  paintTimer = setTimeout(() => {
    paintTimer = null;
    new Set([...document.querySelectorAll('[data-ai-tab]')].map(el => +el.dataset.aiTab)).forEach(paintTab);
    document.querySelectorAll('[data-sum^="group:"]').forEach(el => paintGroup(+el.dataset.sum.split(':')[1]));
    ctx.onPainted?.();
  }, 60);
}

function paintTab(id) {
  const x = ctx.tabById(id);
  if (!x) return;
  document.querySelectorAll(`[data-ai-tab="${id}"]`).forEach(el => { el.innerHTML = tabLineInner(x.t); });
}

function paintGroup(id) {
  const g = ctx.groupById(id);
  const els = document.querySelectorAll(`[data-sum="group:${id}"]`);
  if (!g) return;
  if (!els.length && (groupRuns.has(id) || AI.groupInsight(g.name))) { ctx.renderMain(); return; }
  els.forEach(el => {
    if (!groupRuns.has(id) && !AI.groupInsight(g.name)) { el.remove(); return; }
    el.innerHTML = el.closest('.card') ? groupLineInner(g) : groupSumInner(g, true);
  });
}

const STALE = 'Outdated: the page changed since this summary. Summarize again to update it.';
/** "On-device · 2 h ago", plus when the page was last checked if that is later and nothing changed. */
function writtenLine(ins) {
  const checked = ins.checkedAt && ins.checkedAt - (ins.at || 0) > 60 * 1000 ? ` · checked ${ago(ins.checkedAt)}, no change` : '';
  return `${engineLabel(ins)} · ${ago(ins.at)}${checked}`;
}

function ago(at) {
  if (!at) return '';
  const m = Math.round((Date.now() - at) / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h} h ago`;
  return `${Math.round(h / 24)} d ago`;
}

/* ---------- permission + consent dialogs ---------- */

function explainAccess(then) {
  ctx.openModal(`<div class="dialog-head"><h2>Let Tab Desk read the pages you summarize?</h2>
      <p>To summarize a page, Tab Desk reads its text. It never reloads sleeping tabs.</p></div>
    <div class="dialog-body"><p class="ai-muted">Chrome will ask to “read and change your data on all websites”. Tab Desk only reads the text of tabs it summarizes. Without it, summaries use page titles and addresses only, and tabs aren’t summarized automatically.</p></div>
    <div class="dialog-foot"><button class="btn" data-m="titles" type="button">Use titles only</button><button class="btn primary" data-m="ok" type="button">Allow page access</button></div>`,
  box => {
    box.querySelector('[data-m=titles]').onclick = async () => {
      ctx.closeModal();
      state.settings = await AI.saveSettings({ pageAccessDeclined: true });
      then();
    };
    box.querySelector('[data-m=ok]').onclick = () => {
      // Must run inside the click: Chrome only shows the prompt during a user gesture.
      const req = AI.requestPageAccess();
      ctx.closeModal();
      req.then(async ok => {
        state.access = ok;
        if (!ok) state.settings = await AI.saveSettings({ pageAccessDeclined: true });
        then();
      });
    };
  });
}

function askCloudConsent(kind, then) {
  const localOk = state.local !== 'unavailable';
  const cloud = state.settings.cloud;
  const c = CLOUDS[cloud];
  const terms = cloud === 'claude'
    ? 'Anthropic handles it under the terms of the Anthropic account your key belongs to.'
    : cloud === 'claudecode'
    ? 'Anthropic handles it under the terms of the Claude account you signed in to Claude Code with, and it counts toward that account’s usage.'
    : 'Google handles it under the Gemini API terms for your key. On the free tier, Google may use what you send to improve its products.';
  const what = kind === 'group' ? 'For a group summary, the text of the readable tabs in the group' : 'The text of this page';
  const how = cloud === 'claudecode'
    ? `will be passed to Claude Code on this computer, which sends it to Anthropic with your Claude Code sign-in.`
    : `will be sent to ${c.company}’s ${c.api} using your API key.`;
  ctx.openModal(`<div class="dialog-head"><h2>Send page content to ${c.company} ${c.name}?</h2>
      <p>${what} ${how}</p></div>
    <div class="dialog-body ai-muted"><p>${terms} Tab Desk has no server of its own and never sees your data.</p>
      <p>Summaries made by ${c.name} are marked <span class="ai-engine cloud">${c.badge}</span>. You’ll only be asked once; you can turn the cloud off any time in Settings.</p></div>
    <div class="dialog-foot">${localOk ? '<button class="btn" data-m="local" type="button">Use on-device instead</button>' : ''}<button class="btn" data-m="cancel" type="button">Cancel</button><button class="btn primary" data-m="ok" type="button">Send to ${c.name}</button></div>`,
  box => {
    box.querySelector('[data-m=cancel]').onclick = ctx.closeModal;
    box.querySelector('[data-m=local]')?.addEventListener('click', async () => {
      ctx.closeModal();
      state.settings = await AI.saveSettings({ engine: 'local' });
      ctx.toast('Summaries will stay on this device. You can change this in Settings.');
      then();
    });
    box.querySelector('[data-m=ok]').onclick = async () => {
      ctx.closeModal();
      state.settings = await AI.saveSettings({ [consentKey(cloud)]: Date.now() });
      then();
    };
  });
}

/* ---------- group instructions ---------- */

export function openGroupInstructions(g) {
  const s = state.settings;
  const cur = s.groups[groupKey(g.name)] || '';
  ctx.openModal(`<div class="dialog-head"><h2>AI instructions for “${esc(g.name)}”</h2>
      <p>Used for this group’s sentence and its tabs, in place of the general instructions. A matching page rule still wins for its pages. Saved by group name, so it also applies after a restart or when you restore it from Workspaces.</p></div>
    <div class="dialog-body">
      <label class="ai-field"><span>Instructions for this group</span>
        <textarea id="aiGroupInstr" rows="9" maxlength="${MAX_INSTRUCTIONS}" placeholder="${esc(INSTRUCTION_TEMPLATE)}">${esc(cur)}</textarea></label>
      <div class="ai-muted ai-small">${cur ? '' : '<button class="link" data-m="tpl" type="button">Insert template</button> · '}<button class="link" data-m="general" type="button">How instructions are picked</button></div>
    </div>
    <div class="dialog-foot">${cur ? '<button class="btn danger" data-m="clear" type="button" style="margin-right:auto">Remove</button>' : ''}<button class="btn" data-m="cancel" type="button">Cancel</button><button class="btn primary" data-m="ok" type="button">Save</button></div>`,
  box => {
    const ta = box.querySelector('#aiGroupInstr');
    ta.focus();
    const save = async text => {
      const groups = { ...state.settings.groups };
      const k = groupKey(g.name);
      if (text.trim()) groups[k] = text.trim(); else delete groups[k];
      state.settings = await AI.saveSettings({ groups });
      ctx.closeModal();
      ctx.renderMain();
      ctx.toast(text.trim() ? `Saved AI instructions for “${esc(g.name)}”` : `Removed AI instructions for “${esc(g.name)}”`);
    };
    box.querySelector('[data-m=cancel]').onclick = ctx.closeModal;
    box.querySelector('[data-m=ok]').onclick = () => save(ta.value);
    box.querySelector('[data-m=clear]')?.addEventListener('click', () => save(''));
    box.querySelector('[data-m=general]').onclick = () => openAiSettings({ focus: 'general' });
    box.querySelector('[data-m=tpl]')?.addEventListener('click', e => { ta.value = INSTRUCTION_TEMPLATE; e.target.remove(); ta.focus(); });
  });
}

/* ---------- settings ---------- */

// Remembers (in this browser only) that Test connection once worked, so the install steps start folded.
const CC_OK = 'tabdesk.claudeCodeOk';
const ccWorked = () => { try { return !!localStorage.getItem(CC_OK); } catch { return false; } };

/* ---------- Settings › Usage ---------- */

const PROVIDER_LABEL = { local: 'On-device', gemini: 'Gemini API', claude: 'Claude API', claudecode: 'Claude Code', jev: 'Jev (TypeSafe)' };
const fmtN = n => (n >= 1e6 ? `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(Math.round(n)));
const fmtUsd = n => (n >= 0.01 ? `$${n.toFixed(2)}` : n > 0 ? `$${n.toFixed(4)}` : '$0');
const tokensOf = t => t.input + t.output + t.cacheRead + t.cacheWrite;

/** The body of the Usage tab for the last `days` days, from the stored tally. */
export function usageHtml(store, days, now = Date.now()) {
  const { providers, total, daily } = usageSummary(store, days, now);
  if (!total.calls) return '<p class="ai-muted usage-empty">No AI calls in this period yet.</p>';
  const cc = providers.claudecode;
  const tiles = [
    ['Calls', fmtN(total.calls), total.errors ? `${total.errors} failed` : 'none failed'],
    ['Tokens', fmtN(tokensOf(total)), `${fmtN(total.input + total.cacheRead + total.cacheWrite)} in · ${fmtN(total.output)} out`],
    ...(cc ? [['Claude Code at API prices', fmtUsd(cc.costUsd), 'An estimate; plans aren’t billed per call']] : []),
  ];
  const max = Math.max(1, ...daily.map(d => d.calls));
  const label = d => new Date(`${d.day}T12:00:00`).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const bars = days > 1 ? `<div class="usage-chart" role="img" aria-label="Calls per day, last ${days} days">
      ${daily.map(d => `<div class="usage-col" title="${esc(`${label(d)}: ${d.calls} ${d.calls === 1 ? 'call' : 'calls'}, ${fmtN(d.tokens)} tokens`)}"><i style="height:${d.calls ? Math.max(4, Math.round(d.calls / max * 100)) : 0}%"></i></div>`).join('')}
    </div><div class="usage-axis ai-muted"><span>${esc(label(daily[0]))}</span><span>Calls per day · most ${max}</span><span>${esc(label(daily.at(-1)))}</span></div>` : '';
  const rows = USAGE_PROVIDERS.filter(p => providers[p]).map(p => {
    const t = providers[p];
    const tok = p === 'local' ? '<td colspan="3" class="ai-muted">not counted on-device</td>'
      : `<td>${fmtN(t.input + t.cacheWrite)}</td><td>${fmtN(t.cacheRead)}</td><td>${fmtN(t.output)}</td>`;
    const cost = p === 'claudecode' || p === 'jev' ? fmtUsd(t.costUsd) : p === 'local' ? 'free' : '—';
    return `<tr data-provider="${p}"><th scope="row">${PROVIDER_LABEL[p]}</th><td>${t.calls}${t.errors ? ` <span class="ai-bad">(${t.errors} failed)</span>` : ''}</td>${tok}<td>${cost}</td><td>${(t.ms / t.calls / 1000).toFixed(1)} s</td></tr>`;
  }).join('');
  return `<div class="usage-tiles">${tiles.map(([k, v, sub]) => `<div class="usage-tile"><div class="ai-muted ai-small">${k}</div><b>${v}</b><div class="ai-muted ai-small">${sub}</div></div>`).join('')}</div>
    ${bars}
    <div class="usage-table-wrap"><table class="usage-table"><thead><tr><th scope="col">Provider</th><th scope="col">Calls</th><th scope="col">Input</th><th scope="col">Cached input</th><th scope="col">Output</th><th scope="col">Est. cost</th><th scope="col">Avg time</th></tr></thead><tbody>${rows}</tbody></table></div>
    <p class="ai-muted ai-small">Tokens are what each provider reported. <b>Claude Code</b>’s cost is its own estimate of what the same calls would cost on the API: on a Pro or Max plan you aren’t charged per call, but they count toward your plan’s usage limits. Gemini and Claude API calls are billed to your key at your plan’s prices; their consoles show the exact amount. <b>Jev</b>’s cost is worked out from its input tokens at $0.042 per million (output is free).</p>`;
}

function wireUsage(box) {
  const body = box.querySelector('#usageBody');
  let days = 7, store = {};
  const paint = () => { body.innerHTML = usageHtml(store, days); };
  AI.usageStore().then(s => { store = s; paint(); });
  box.querySelectorAll('#usageRange [data-days]').forEach(b => b.onclick = () => {
    days = +b.dataset.days;
    box.querySelectorAll('#usageRange [data-days]').forEach(x => { x.classList.toggle('on', x === b); x.setAttribute('aria-selected', String(x === b)); });
    paint();
  });
  box.querySelector('#usageClear').onclick = async () => { await AI.clearUsage(); store = {}; paint(); };
}

/** The Claude Code (local) part of Settings: Test connection, and the install command for each OS. */
function wireClaudeCode(box, os, extId) {
  const $b = sel => box.querySelector(sel);
  const cmd = $b('#ccCmd'), msg = $b('#ccMsg'), dot = $b('#ccDot');
  box.querySelectorAll('[data-os]').forEach(b => b.onclick = () => {
    box.querySelectorAll('[data-os]').forEach(x => { x.classList.toggle('on', x === b); x.setAttribute('aria-selected', String(x === b)); });
    cmd.value = claudeCodeInstallCommand(b.dataset.os, extId);
    $b('#ccUn').textContent = b.dataset.os === 'win' ? '-Uninstall' : '--uninstall';
  });
  $b('#ccCopy').onclick = async e => {
    try { await navigator.clipboard.writeText(cmd.value); } catch { cmd.select(); document.execCommand('copy'); }
    e.target.textContent = 'Copied';
    setTimeout(() => { e.target.textContent = 'Copy'; }, 1500);
  };
  $b('#ccTest').onclick = async e => {
    // Ask for the permission inside the click, before any other await.
    const granted = AI.requestNativeAccess();
    const btn = e.target;
    btn.disabled = true;
    dot.className = 'ai-dot downloading';
    msg.textContent = 'Checking the helper and Claude Code… (the first answer can take a few seconds)';
    try {
      if (!(await granted)) throw new Error('Chrome didn’t allow Tab Desk to talk to the helper. Press Test connection again and choose Allow.');
      const model = $b('#aiModel-claudecode').value.trim() || DEFAULT_CLAUDE_CODE_MODEL;
      const r = await AI.testClaudeCode(model);
      dot.className = 'ai-dot available';
      msg.innerHTML = `<span class="ai-ok">Connected.</span> ${esc(r.claude || 'Claude Code')} answered with ${esc(r.model)}.`;
      try { localStorage.setItem(CC_OK, '1'); } catch {}
    } catch (err) {
      dot.className = 'ai-dot unavailable';
      msg.innerHTML = `<span class="ai-bad">${esc(err.message)}</span>`;
      if (err.code === 'host') $b('.ai-cc-install').open = true;
    } finally { btn.disabled = false; }
  };
}

const LOCAL_LABEL = {
  available: 'Ready on this device.',
  downloadable: 'Supported. Chrome needs to download the model once (a few GB) before first use.',
  downloading: 'Chrome is downloading the model…',
  unavailable: 'Not available here. It needs desktop Chrome 138 or later with enough memory and free disk space.',
};

const FIELDS_HINT = `# One per line: name: CSS selector (add @attribute to read an attribute)
# name[]: … reads every match as a list. name: label: Status reads the value next to a label.
viewer: meta[name="user-login"] @content
state: .State
reviewers[]: .reviewer .name`;
const presetOptions = () => PRESETS.map(p => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
// Help text hidden behind an (i) button: info(label) gives the button, hint(html) the text it shows.
let hintSeq = 0;
const info = label => `<button class="ai-info" type="button" data-info aria-expanded="false" aria-controls="aiHint${++hintSeq}" title="About ${esc(label)}" aria-label="About ${esc(label)}">${IC.info}</button>`;
const hint = (html, extra = '') => `<div class="ai-hint ai-muted ai-small${extra ? ' ' + extra : ''}" id="aiHint${hintSeq}" hidden>${html}</div>`;
const rowsFor = t => (t ? Math.min(12, Math.max(3, t.split('\n').length + 1)) : 3);

function ruleRow(r = { pattern: '', instructions: '' }) {
  const hasFields = !!r.fields;
  return `<div class="ai-rule">
    <div class="ai-rule-top"><input class="ai-rule-pat" type="text" spellcheck="false" value="${esc(r.pattern)}" placeholder="github.com/*/*/pull/*" aria-label="Page pattern">
      <button class="icon-btn" data-m="rdel" type="button" title="Remove rule" aria-label="Remove rule">${IC.close}</button></div>
    <div class="ai-rule-count ai-small"></div>
    <textarea class="ai-rule-ins" rows="${r.instructions ? Math.min(10, Math.max(3, r.instructions.split('\n').length + 1)) : 3}" maxlength="${MAX_INSTRUCTIONS}" placeholder="${esc(INSTRUCTION_TEMPLATE)}" aria-label="Instructions">${esc(r.instructions)}</textarea>
    <div class="ai-rule-actions"><button class="btn sm" data-m="rdraft" type="button" title="Look at a matching open tab and draft instructions from the template">${IC.spark}<span>Draft with AI</span></button>
      <button class="link ai-small" data-m="rtpl" type="button">Insert template</button>
      <span class="ai-rule-msg ai-small" aria-live="polite"></span>
      <button class="link ai-small" data-m="rundo" type="button" hidden>Undo</button></div>
    <details class="ai-fields"${hasFields ? ' open' : ''}>
      <summary class="ai-small">Page fields${hasFields ? '' : ' <span class="ai-muted">(optional)</span>'}</summary>
      <div class="ai-label-row"><label class="ai-small ai-muted">Fields</label>${info('page fields')}</div>
      ${hint('Read these values from the page by code. Summaries, watchers and stage checks get them first, as facts to trust; a watcher can also read only these. Leave empty to send just the page text to the AI.')}
      <textarea class="ai-rule-fields mono" rows="${rowsFor(r.fields)}" maxlength="${MAX_INSTRUCTIONS}" spellcheck="false" placeholder="${esc(FIELDS_HINT)}" aria-label="Page fields">${esc(r.fields || '')}</textarea>
      <div class="ai-rule-actions">
        <button class="btn sm" data-m="ftest" type="button" title="Read these fields from a matching open tab">Test on an open tab</button>
        <label class="ai-small ai-muted">Start from <select class="ai-preset" aria-label="Start from a preset"><option value="">a preset…</option>${presetOptions()}</select></label>
      </div>
      <div class="ai-fields-out ai-small" aria-live="polite"></div>
    </details>
    <details class="ai-watch"${r.watch || r.watchRead ? ' open' : ''}>
      <summary class="ai-small">Watching and stage checks${r.watch || r.watchRead ? '' : ' <span class="ai-muted">(optional)</span>'}</summary>
      ${hint('Watchers and “ready for the next stage” checks always get this rule’s instructions and page fields. Add words just for them here.')}
      <textarea class="ai-rule-watch" rows="${rowsFor(r.watch)}" maxlength="${MAX_INSTRUCTIONS}" placeholder="For example: Ignore the codecov and Vercel preview checks. A check that is skipped counts as passed. Only the Status field decides whether the run finished." aria-label="Words for watchers and stage checks">${esc(r.watch || '')}</textarea>
      <label class="ai-check ai-small"><input type="checkbox" class="ai-rule-wread" ${r.watchRead === 'fields' ? 'checked' : ''}><span>Read only the page fields, not the page text (needs page fields above). The AI is asked only when a field changes.</span></label>
    </details>
  </div>`;
}

/** Page fields on a rule: validate as you type, start from a preset, and test on a matching open tab. */
function wireFields(el, pat) {
  const fTa = el.querySelector('.ai-rule-fields');
  const out = el.querySelector('.ai-fields-out');
  const errorsHtml = () => parseFields(fTa.value).errors.slice(0, 4).map(e => `<div class="ai-bad">Fields, line ${e.line}: ${esc(e.message)}</div>`).join('');
  const check = () => { out.innerHTML = errorsHtml(); };
  fTa.addEventListener('input', check);
  el.querySelector('.ai-preset').onchange = e => {
    const p = PRESETS.find(x => x.id === e.target.value);
    e.target.value = '';
    if (!p) return;
    if (fTa.value.trim() && !out.dataset.confirm) {
      out.dataset.confirm = p.id;
      out.innerHTML = `<div>This replaces the fields here. <button class="link ai-small" type="button" data-pc="${esc(p.id)}">Replace</button></div>`;
      out.querySelector('[data-pc]').onclick = () => { delete out.dataset.confirm; apply(p); };
      return;
    }
    apply(p);
  };
  const apply = p => {
    if (!pat.value.trim()) { pat.value = p.pattern; pat.dispatchEvent(new Event('input')); }
    fTa.value = p.fields; fTa.rows = rowsFor(p.fields);
    out.textContent = `Copied the ${p.name} preset. Edit it as you like.`;
  };
  el.querySelector('[data-m=ftest]').onclick = async e => {
    const btn = e.currentTarget;
    const errs = errorsHtml();
    if (errs) { out.innerHTML = errs; return; }
    const { fields } = parseFields(fTa.value);
    if (!fields.length) { out.textContent = 'Add at least one field first.'; fTa.focus(); return; }
    const m = compilePattern(pat.value.trim());
    if (!m) { out.textContent = 'Write a valid pattern first.'; pat.focus(); return; }
    if (!state.access) { out.textContent = 'Testing needs page access (Settings › General › Privacy).'; return; }
    const tab = ctx.allTabs().map(x => x.t).find(t => m.test(urlOf(t)) && isReadableUrl(urlOf(t)) && !t.discarded && !t.frozen);
    if (!tab) { out.textContent = 'No open, awake tab matches this pattern. Open one and try again.'; return; }
    btn.disabled = true;
    try {
      const values = await AI.readFields(tab, fields);
      const show = v => (Array.isArray(v) ? (v.length ? v.join(' | ') : '') : v);
      const rows = fields.map(f => { const v = show(values[f.name]); return `<tr><th>${esc(f.name)}</th><td>${v ? esc(v) : '<span class="ai-bad">not found</span>'}</td></tr>`; }).join('');
      out.innerHTML = `<div>From “${esc((tab.title || urlOf(tab)).slice(0, 70))}”</div><table class="ai-fields-tbl">${rows}</table>${factsLine(fields, values) ? `<div class="ai-muted">Facts: ${esc(factsLine(fields, values))}</div>` : ''}`;
    } catch (err) {
      out.innerHTML = `<div class="ai-bad">Couldn’t read that tab: ${esc(err?.message || err)}</div>`;
    } finally { btn.disabled = false; }
  };
}

function ruleCount(pattern) {
  const p = pattern.trim();
  if (!p) return { text: '', bad: false };
  const m = compilePattern(p);
  if (!m) return { text: 'Not a valid pattern.', bad: true };
  const n = ctx.allTabs().filter(({ t }) => m.test(urlOf(t))).length;
  const kind = m.kind === 'site' ? 'Whole site' : m.kind === 'regex' ? 'Regular expression' : 'Page pattern';
  return { text: `${kind} · matches ${n === 1 ? '1 open tab' : `${n} open tabs`}`, bad: false };
}

/* ---------- where API keys are kept ---------- */

/** Keys an older version stored as plain text: move them when the helper can take them, else say so once. */
async function warnPlainKeys() {
  await KEYS.migrateQuietly();
  const ks = await KEYS.keyState().catch(() => null);
  const plain = ks ? KEYS.KEY_NAMES.filter(n => ks.keys[n] === 'plain') : [];
  if (plain.length) ctx.toast(`Your ${nameList(plain)} API key${plain.length > 1 ? 's are' : ' is'} stored as plain text. Secure ${plain.length > 1 ? 'them' : 'it'} in Settings › General › API keys.`);
}

const nameList = names => {
  const l = names.map(n => KEYS.KEY_LABELS[n]);
  return l.length < 2 ? l.join('') : `${l.slice(0, -1).join(', ')} and ${l.at(-1)}`;
};
/** Where a saved key is, in words. */
function whereText(ks, name) {
  const w = ks.keys[name];
  if (w === 'keychain') return `Saved in ${esc(ks.keychain?.backend || 'your system keychain')}; the helper adds it to each call.`;
  if (w === 'vault') return `Saved, encrypted with your passphrase${ks.unlocked ? '' : ' (locked: unlock it under API keys)'}.`;
  if (w === 'plain') return '<span class="ai-bad">Saved as plain text. Secure it under API keys.</span>';
  return '';
}
const keyPlaceholder = (ks, name, from) => (ks.keys[name] ? 'Saved. Paste a new key to replace it' : `Paste a key from ${from}`);

function keyStoreHtml(ks) {
  const plain = KEYS.KEY_NAMES.filter(n => ks.keys[n] === 'plain');
  const inVault = KEYS.KEY_NAMES.filter(n => ks.keys[n] === 'vault');
  const kc = ks.keychain?.backend;
  const them = plain.length === 1 ? 'it' : 'them';
  return `${plain.length ? `<div class="ai-warn" role="alert"><b>Your ${nameList(plain)} ${plain.length === 1 ? 'key is' : 'keys are'} stored as plain text.</b> Anything that can read your Chrome profile can read ${them}. Move ${them} to your system keychain, or set a passphrase to encrypt ${them}.</div>` : ''}
    <p class="ai-muted ai-small">With the helper installed (see Claude Code above), keys go in your system keychain and the helper makes the API calls, so Tab Desk never holds them. Without it, keys are encrypted with a passphrase you type once each time Chrome starts.</p>
    <div class="ai-status-line"><span class="ai-dot ${kc ? 'available' : 'unavailable'}" id="kcDot"></span><span id="kcMsg">${kc ? `System keychain: ${esc(kc)}, through the helper.` : 'System keychain: not checked yet.'}</span><button class="btn sm" id="kcUse" type="button">${plain.length || inVault.length ? 'Move keys to keychain' : 'Check keychain'}</button></div>
    ${!ks.vault ? `<div class="ai-status-line"><span class="ai-dot unavailable"></span><span>Passphrase: not set.</span></div>
      <div class="ai-key-row"><input id="vaultPass" type="password" autocomplete="new-password" spellcheck="false" placeholder="New passphrase (8+ characters)" aria-label="New passphrase"><input id="vaultPass2" type="password" autocomplete="new-password" spellcheck="false" placeholder="Type it again" aria-label="Type the passphrase again"><button class="btn sm" id="vaultSet" type="button">Set passphrase</button></div>`
    : ks.unlocked ? `<div class="ai-status-line"><span class="ai-dot available"></span><span>Passphrase: unlocked until Chrome closes.${inVault.length ? ` It protects your ${nameList(inVault)} key${inVault.length > 1 ? 's' : ''}.` : ''}</span><button class="btn sm" id="vaultLock" type="button">Lock</button><button class="btn sm" id="vaultForget" type="button">Forget</button></div>`
    : `<div class="ai-status-line"><span class="ai-dot unavailable"></span><span>Passphrase: locked. Unlock it to use ${inVault.length ? `your ${nameList(inVault)} key${inVault.length > 1 ? 's' : ''}` : 'your keys'} until Chrome closes.</span></div>
      <div class="ai-key-row"><input id="vaultPass" type="password" autocomplete="current-password" spellcheck="false" placeholder="Passphrase" aria-label="Passphrase"><button class="btn sm" id="vaultUnlock" type="button">Unlock</button><button class="btn sm" id="vaultForget" type="button">Forget</button></div>`}
    <div class="ai-muted ai-small" id="vaultMsg" aria-live="polite"></div>`;
}

/** Wire the API keys section. onChange(ks) runs after anything moved, so the key rows can say where keys are. */
function wireKeyStore(box, onChange) {
  const $k = sel => box.querySelector(sel);
  const msg = html => { const m = $k('#vaultMsg'); if (m) m.innerHTML = html; };
  const redraw = async note => {
    const ks = await KEYS.keyState();
    $k('#keyStore').innerHTML = keyStoreHtml(ks);
    wireKeyStore(box, onChange);
    if (note) msg(note);
    onChange(ks);
    return ks;
  };
  const moved = r => (r?.moved?.length ? ` Moved your ${nameList([...new Set(r.moved)])} key${r.moved.length > 1 ? 's' : ''} and wiped the plain copy.` : '') +
    (r?.left?.length ? ` <span class="ai-bad">Couldn’t move your ${nameList([...new Set(r.left)])} key: ${esc(r.problem || 'unknown error')}</span>` : '');
  $k('#kcUse').onclick = async e => {
    // Ask for the permission inside the click, before any other await.
    const granted = AI.requestNativeAccess();
    const btn = e.target, dot = $k('#kcDot'), m = $k('#kcMsg');
    btn.disabled = true;
    dot.className = 'ai-dot downloading';
    m.textContent = 'Asking the helper about your system keychain…';
    try {
      if (!(await granted)) throw new Error('Chrome didn’t allow Tab Desk to talk to the helper. Press the button again and choose Allow.');
      const kc = await KEYS.keychainStatus();
      if (!kc.ok) {
        const hint = kc.code === 'host' && !/too old/.test(kc.message) ? ' Install the helper (Cloud › Claude Code › Install the helper), or set a passphrase below.' : '';
        throw new Error(kc.message + hint);
      }
      const r = await KEYS.migrateKeys({ fromVault: true, kc });
      await redraw();
      $k('#kcMsg').innerHTML = `<span class="ai-ok">Keys are kept in ${esc(kc.backend)}.</span>${moved(r)}`;
    } catch (err) {
      dot.className = 'ai-dot unavailable';
      m.innerHTML = `<span class="ai-bad">${esc(err.message)}</span>`;
      btn.disabled = false;
    }
  };
  $k('#vaultSet')?.addEventListener('click', async e => {
    const a = $k('#vaultPass').value, b = $k('#vaultPass2').value;
    if (a !== b) { msg('<span class="ai-bad">The two passphrases don’t match.</span>'); return; }
    e.target.disabled = true;
    msg('Encrypting…');
    try {
      const r = await KEYS.setupVault(a);
      await redraw(`<span class="ai-ok">Passphrase set.</span> You’ll type it once each time Chrome starts. There’s no way to recover it: if you forget it, paste your keys again.${moved(r)}`);
    } catch (err) { e.target.disabled = false; msg(`<span class="ai-bad">${esc(err.message)}</span>`); }
  });
  const unlock = async () => {
    const btn = $k('#vaultUnlock');
    btn.disabled = true;
    msg('Unlocking…');
    try {
      const r = await KEYS.unlockVault($k('#vaultPass').value);
      await redraw(`<span class="ai-ok">Unlocked until Chrome closes.</span>${moved(r)}`);
    } catch (err) { btn.disabled = false; msg(`<span class="ai-bad">${esc(err.message)}</span>`); }
  };
  $k('#vaultUnlock')?.addEventListener('click', unlock);
  $k('#vaultPass')?.addEventListener('keydown', e => { if (e.key === 'Enter' && $k('#vaultUnlock')) { e.preventDefault(); unlock(); } });
  $k('#vaultLock')?.addEventListener('click', async () => { await KEYS.lockVault(); await redraw('Locked. Calls that need these keys wait until you unlock them.'); });
  $k('#vaultForget')?.addEventListener('click', async e => {
    if (e.target.dataset.sure !== '1') {
      e.target.dataset.sure = '1';
      e.target.textContent = 'Forget passphrase and keys';
      msg('This removes the passphrase and the keys it protects. You’ll paste those keys again. Press again to confirm.');
      return;
    }
    await KEYS.forgetVault();
    await redraw('Forgotten. Paste your keys again, after you set a new passphrase or install the helper.');
  });
}

const TAB_KEY = 'tabdesk.settingsTab';
const lastTab = () => { try { const t = localStorage.getItem(TAB_KEY); return ['board', 'instructions', 'performance', 'usage'].includes(t) ? t : 'general'; } catch { return 'general'; } };

export async function openAiSettings(opts = {}) {
  const { focus, newRule, rulesFor: forUrl } = opts;
  await refreshState();
  const s = state.settings;
  await KEYS.migrateQuietly();
  let ks = await KEYS.keyState();
  const extId = chrome.runtime.id;
  const os = /Win/i.test(navigator.userAgentData?.platform || navigator.platform) ? 'win' : /Mac/i.test(navigator.userAgentData?.platform || navigator.platform) ? 'mac' : 'linux';
  const saved = await AI.insightCount();
  const strip = await getTabStrip();
  const watchPresets = await loadPresets().catch(() => []);
  const groupRows = Object.entries(s.groups);
  const rules = [...s.rules];
  if (newRule != null && !rules.some(r => r.pattern === newRule)) rules.push({ pattern: newRule, instructions: '' });
  const radio = (name, v, cur, label, sub) => `<label class="ai-radio"><input type="radio" name="${name}" value="${v}" ${cur === v ? 'checked' : ''}><span><b>${label}</b><span>${sub}</span></span></label>`;
  const tab = focus === 'general' || newRule != null || forUrl ? 'instructions' : (opts.tab || lastTab());
  ctx.openModal(`<div class="dialog-head"><h2>Settings</h2></div>
    <div class="settings-layout">
      <nav class="settings-nav" role="tablist" aria-label="Settings sections" aria-orientation="vertical">
        <button class="settings-tab" role="tab" id="setTab-general" data-tab="general" aria-controls="setPanel-general" aria-selected="${tab === 'general'}" tabindex="${tab === 'general' ? 0 : -1}" type="button">${IC.gear}<span>General</span></button>
        <button class="settings-tab" role="tab" id="setTab-board" data-tab="board" aria-controls="setPanel-board" aria-selected="${tab === 'board'}" tabindex="${tab === 'board' ? 0 : -1}" type="button">${IC.lanes}<span>Stages</span></button>
        <button class="settings-tab" role="tab" id="setTab-instructions" data-tab="instructions" aria-controls="setPanel-instructions" aria-selected="${tab === 'instructions'}" tabindex="${tab === 'instructions' ? 0 : -1}" type="button">${IC.note}<span>Summary instructions</span></button>
        <button class="settings-tab" role="tab" id="setTab-performance" data-tab="performance" aria-controls="setPanel-performance" aria-selected="${tab === 'performance'}" tabindex="${tab === 'performance' ? 0 : -1}" type="button">${IC.gauge}<span>Performance</span></button>
        <button class="settings-tab" role="tab" id="setTab-usage" data-tab="usage" aria-controls="setPanel-usage" aria-selected="${tab === 'usage'}" tabindex="${tab === 'usage' ? 0 : -1}" type="button">${IC.chart}<span>Usage</span></button>
      </nav>
      <div class="dialog-body ai-settings settings-panels">
      <section class="settings-panel" role="tabpanel" id="setPanel-general" aria-labelledby="setTab-general" ${tab === 'general' ? '' : 'hidden'}>
      <h3 class="first">Tab strip</h3>
      <label class="ai-check"><input type="checkbox" id="stripCollapseOthers" ${strip.collapseOthers ? 'checked' : ''}><span>Collapse other groups when I switch to a tab in a group</span></label>
      <p class="ai-muted ai-small ai-indent">Keeps only the active tab’s group open in Chrome’s tab bar, in that window. Ungrouped tabs leave the groups as they are.</p>

      <h3>AI summaries</h3>
      <p class="ai-muted ai-small">One sentence for every tab and group, following your instructions. Runs on your device by default; add your own Gemini or Claude API key, or use Claude Code on this computer.</p>
      <label class="ai-check"><input type="checkbox" id="aiEnabled" ${s.enabled ? 'checked' : ''}><span>Show AI summaries</span></label>

      <h3>Engine</h3>
      ${radio('aiEngine', 'auto', s.engine, 'Auto', 'On-device for tabs when ready. The cloud for groups when you’ve set one up below.')}
      ${radio('aiEngine', 'local', s.engine, 'On-device only', 'Nothing leaves your computer.')}
      ${radio('aiEngine', 'cloud', s.engine, 'Cloud only', 'Always use your key for the cloud chosen below.')}
      <div class="ai-status-line"><span class="ai-dot ${state.local}"></span><span>On-device model (Gemini Nano): ${esc(LOCAL_LABEL[state.local] || state.local)}${state.localApi === 'summarizer' ? ' Chrome’s Prompt API isn’t available here, so on-device summaries ignore your instructions’ format.' : ''}</span>
        ${state.local === 'downloadable' ? '<button class="btn sm" id="aiDownload" type="button">Download</button>' : ''}</div>
      <div class="ai-bar wide" id="aiDlBar" hidden><i></i></div>

      <h3>Refresh summaries</h3>
      <p class="ai-muted ai-small">When a page changes, its summary is marked outdated; it isn’t rewritten until you press Summarize or the refresh below runs.</p>
      ${radio('aiAuto', 'local', s.auto, 'On a timer, on this device', 'Tabs that changed, or have no summary yet, are summarized on a timer with the on-device model only.')}
      ${radio('aiAuto', 'all', s.auto, 'On a timer, any engine', 'Also uses your cloud key when the cloud is the engine for tabs. Changed pages are sent to the cloud.')}
      ${radio('aiAuto', 'off', s.auto, 'Only when I press Summarize', 'Outdated summaries are still marked.')}
      <label class="ai-field ai-every"><span>Refresh every (minutes)</span><input id="aiEvery" type="number" min="${EVERY_MIN}" max="${EVERY_MAX}" step="5" value="${s.every}" inputmode="numeric"></label>
      ${!state.access ? '<div class="ai-muted ai-small">Refreshing and outdated marks need page access (see Privacy below).</div>' : ''}

      <h3>Cloud <span class="ai-muted">(optional)</span></h3>
      ${radio('aiCloud', 'gemini', s.cloud, 'Gemini API', 'Google’s Gemini, with your key from Google AI Studio.')}
      ${radio('aiCloud', 'claude', s.cloud, 'Claude Haiku', 'Anthropic’s Claude Haiku, with your key from the Claude Console.')}
      ${radio('aiCloud', 'claudecode', s.cloud, 'Claude Code (local)', 'Claude Code on this computer, with the account you’re signed in to it with. No API key; needs a small helper installed once.')}
      <div class="ai-cloud" data-cloud="claudecode" ${s.cloud === 'claudecode' ? '' : 'hidden'}>
      <div class="ai-status-line"><span class="ai-dot unavailable" id="ccDot"></span><span class="ai-cc-msg" id="ccMsg">Press Test connection to check the helper and your Claude Code sign-in.</span><button class="btn sm" id="ccTest" type="button">Test connection</button></div>
      <label class="ai-field"><span>Claude Code model</span><input id="aiModel-claudecode" type="text" spellcheck="false" value="${esc(s.claudeCodeModel)}" placeholder="${DEFAULT_CLAUDE_CODE_MODEL}"></label>
      <div class="ai-muted ai-small">An alias like <code>haiku</code> or <code>sonnet</code>, or a full model name. Haiku is fastest and uses the least of your plan.</div>
      <details class="ai-cc-install" ${ccWorked() ? '' : 'open'}><summary>Install the helper</summary>
        <p class="ai-small">Tab Desk can’t start programs on its own, so a small helper runs <code>claude -p</code> for it. It uses your existing Claude Code sign-in and never reads your credentials. You need <a href="https://nodejs.org" target="_blank" rel="noopener">Node.js 18+</a> and <a href="https://claude.com/claude-code" target="_blank" rel="noopener">Claude Code</a>, signed in (<code>claude</code> works in a terminal).</p>
        <p class="ai-small">In a terminal, from the Tab Desk folder (the one with <code>native-host</code> in it), run:</p>
        <div class="ai-cc-os" role="tablist" aria-label="Operating system">${[['mac', 'macOS'], ['linux', 'Linux'], ['win', 'Windows']].map(([k, l]) => `<button class="btn sm${k === os ? ' on' : ''}" type="button" role="tab" aria-selected="${k === os}" data-os="${k}">${l}</button>`).join('')}</div>
        <div class="ai-key-row"><input id="ccCmd" readonly spellcheck="false" value="${esc(claudeCodeInstallCommand(os, extId))}" aria-label="Install command"><button class="btn sm" id="ccCopy" type="button">Copy</button></div>
        <p class="ai-muted ai-small">This copy of Tab Desk has the ID <code>${esc(extId)}</code>, which the command includes. Then restart Chrome if Test connection says the helper isn’t installed. To remove it, run the same script with <code id="ccUn">${os === 'win' ? '-Uninstall' : '--uninstall'}</code>.</p>
      </details>
      </div>
      ${KEY_CLOUDS.map(c => `<div class="ai-cloud" data-cloud="${c}" ${s.cloud === c ? '' : 'hidden'}>
      <div class="ai-key-row">
        <input id="aiKey-${c}" class="ai-key" type="password" autocomplete="off" spellcheck="false" placeholder="${keyPlaceholder(ks, c, c === 'claude' ? 'the Claude Console' : 'Google AI Studio')}" aria-label="${CLOUDS[c].api} key">
        <button class="btn sm" data-keyshow type="button">Show</button>
        <button class="btn sm" data-keytest type="button">Test</button>
        <button class="btn sm" data-keyrm type="button" ${ks.keys[c] ? '' : 'hidden'}>Remove</button>
      </div>
      <div class="ai-muted ai-small ai-key-msg">Get a key at <a href="${KEY_PAGE[c]}" target="_blank" rel="noopener">${c === 'claude' ? 'the Claude Console' : 'Google AI Studio'}</a>. ${c === 'claude' ? 'Use a key from a workspace with a spend limit.' : 'Use a key limited to the Gemini API.'}</div>
      <div class="ai-muted ai-small ai-key-where">${whereText(ks, c)}</div>
      <label class="ai-field"><span>${CLOUDS[c].name} model</span><input id="aiModel-${c}" type="text" spellcheck="false" value="${esc(c === 'claude' ? s.claudeModel : s.model)}" placeholder="${c === 'claude' ? DEFAULT_CLAUDE_MODEL : DEFAULT_MODEL}"></label>
      </div>`).join('')}

      <h3>API keys</h3>
      <div id="keyStore">${keyStoreHtml(ks)}</div>

      <h3>GitHub</h3>
      <label class="ai-check"><input type="checkbox" id="aiGhCli" ${s.ghCli ? 'checked' : ''}><span>Read pull requests and Actions runs with the GitHub CLI when watching</span></label>
      <p class="ai-muted ai-small ai-indent">Watchers and stage checks on a <code>github.com/…/pull/…</code> or <code>…/actions/runs/…</code> tab ask <code>gh</code> on this computer instead of reading the page: every check, review and merge state, and the failed log of a run. Uses the Claude Code helper above (install it even if you don’t use Claude Code) and your <code>gh auth login</code>. Falls back to the page when <code>gh</code> isn’t there.</p>
      <div class="ai-status-line"><span class="ai-dot unavailable" id="ghDot"></span><span id="ghMsg">Press Test gh to check the helper and the GitHub CLI.</span><button class="btn sm" id="ghTest" type="button">Test gh</button></div>

      <h3>Watch and stage checks</h3>
      ${radio('aiJudge', 'ai', s.watchJudge, 'Your AI engine decides', 'Every watch check, and every “Ready for …” stage check, where the page changed asks your engine, and why.')}
      ${radio('aiJudge', 'jev', s.watchJudge, 'Jev classifies, your AI engine explains', `TypeSafe’s Jev decides first, fast and cheap: done (or ready for the next stage), failed, needs you or not yet. It does this for watchers and for the “Ready for …” stage checks. “Not yet” costs no AI call. Only when it’s decided does your engine write the one-sentence reason. When Jev is less sure than the threshold below, or fails, your engine decides as before.`)}
      <div class="ai-jev" ${s.watchJudge === 'jev' ? '' : 'hidden'}>
      <label class="ai-field ai-every"><span>Trust Jev from (% sure)</span><input id="aiJevConf" type="number" min="0" max="100" step="5" value="${s.jevConfidence}" inputmode="numeric"></label>
      <div class="ai-muted ai-small">Higher sends more checks to your AI engine (more accurate, costs more). Lower trusts Jev more often (cheaper). Default ${Math.round(JEV_MIN_CONFIDENCE * 100)}%.</div>
      <div class="ai-key-row">
        <input id="aiKey-jev" class="ai-key" type="password" autocomplete="off" spellcheck="false" placeholder="${keyPlaceholder(ks, 'jev', 'the TypeSafe console')}" aria-label="Jev API key">
        <button class="btn sm" id="jevShow" type="button">Show</button>
        <button class="btn sm" id="jevTest" type="button">Test</button>
        <button class="btn sm" id="jevRm" type="button" ${ks.keys.jev ? '' : 'hidden'}>Remove</button>
      </div>
      <div class="ai-muted ai-small" id="jevMsg">Get a key at <a href="${JEV_KEY_PAGE}" target="_blank" rel="noopener">the TypeSafe console</a>. With Jev on, the page text of watched tabs, and of tasks being stage-checked, is sent to TypeSafe on each check where it changed (about $0.04 per million tokens).</div>
      <div class="ai-muted ai-small ai-key-where" data-key="jev">${whereText(ks, 'jev')}</div>
      </div>

      <h3>Privacy</h3>
      <div class="ai-status-line"><span class="ai-dot ${state.access ? 'available' : 'unavailable'}"></span><span id="aiAccessText">Page access: ${state.access ? 'Tab Desk can read the text of pages it summarizes.' : 'Off. Summaries use titles and addresses only.'}</span>
        <button class="btn sm" id="aiAccess" type="button">${state.access ? 'Revoke' : 'Allow'}</button></div>
      <div class="ai-status-line"><span id="aiSavedText">${saved} saved tab ${saved === 1 ? 'summary' : 'summaries'} on this device.</span><button class="btn sm" id="aiClear" type="button" ${saved ? '' : 'disabled'}>Clear</button></div>
      ${Object.keys(CLOUDS).filter(c => s[consentKey(c)]).map(c => `<div class="ai-muted ai-small">You agreed to send page content to ${CLOUDS[c].name}. ${CLOUDS[c].keyless ? '' : `Removing your ${CLOUDS[c].name} key resets this.`}</div>`).join('')}
      </section>

      <section class="settings-panel" role="tabpanel" id="setPanel-board" aria-labelledby="setTab-board" ${tab === 'board' ? '' : 'hidden'}>
      ${lanesPanelHtml(esc)}
      ${presetsPanelHtml()}
      </section>

      <section class="settings-panel" role="tabpanel" id="setPanel-instructions" aria-labelledby="setTab-instructions" ${tab === 'instructions' ? '' : 'hidden'}>
      <h3 class="first">How the prompt is built ${info('how the prompt is built')}</h3>
      ${hint(`<p>Every tab summary starts with a fixed base prompt that asks for JSON in the order <code>facts</code>, <code>summary</code>. After it comes one set of instructions, the most specific one: a matching page rule, else the group’s, else the general instructions below, else the default ones. They replace each other; they don’t add up.</p>`)}
      <details class="ai-prompt-peek"><summary>Show the base prompt and the default instructions</summary>
        <div class="ai-small ai-muted">Base prompt (always used)</div><pre>${esc(baseTabPrompt('en'))}</pre>
        <div class="ai-small ai-muted">Default instructions (used when nothing else applies)</div><pre>${esc(DEFAULT_TAB_INSTRUCTIONS)}</pre>
      </details>

      <h3>General instructions ${info('general instructions')}</h3>
      ${hint('Used for tabs with no page rule or group instructions. Leave empty to use the default ones.')}
      <label class="ai-field">
        <textarea id="aiGeneral" aria-label="General instructions" rows="${s.general ? Math.min(10, s.general.split('\n').length + 1) : 3}" maxlength="${MAX_INSTRUCTIONS}" placeholder="${esc(INSTRUCTION_TEMPLATE)}">${esc(s.general)}</textarea></label>
      ${s.general ? '' : '<div class="ai-rule-actions"><button class="link ai-small" id="aiGeneralDefault" type="button">Start from the default instructions</button></div>'}

      <h3>Sites and pages ${info('page rules')}</h3>
      <div class="ai-field" id="aiRulesField">
        ${hint(`A site (<code>github.com</code>) covers all its pages. A page pattern matches the whole address without https:// — <code>*</code> is one part of the path, <code>**</code> is anything — so <code>github.com/*/*</code> is a repo’s home, <code>github.com/*/*/pulls</code> its pull request list and <code>github.com/*/*/pull/*</code> one pull request. Or write a <code>/regular expression/</code>. When several rules match a page, only the most specific one is used (a page pattern beats a whole site), and it replaces the group and general instructions there.`)}
        <div class="ai-label-row"><label class="ai-check"><input type="checkbox" id="aiPresets" ${s.presets ? 'checked' : ''}><span>Use built-in page fields for GitHub</span></label>${info('built-in page fields')}</div>
        ${hint(`Covers ${PRESETS.map(p => esc(p.name)).join(' and ')} pages. They read what the page shows (state, reviewers, checks, who you are) by code and give it to the AI first. A rule of yours with page fields replaces them. Open “Page fields” on a rule to read specific values from any site.`, 'ai-indent')}
        <div id="aiRules">${rules.map(ruleRow).join('')}</div>
        <button class="btn sm" id="aiAddRule" type="button" ${rules.length >= MAX_RULES ? 'disabled' : ''}>+ Add rule</button>
      </div>

      <h3>Groups</h3>
      <div class="ai-field">
        ${groupRows.length ? `<ul class="ai-glist">${groupRows.map(([k, v]) => `<li data-gk="${esc(k)}"><b>${esc(k)}</b><span>${esc(v.length > 90 ? v.slice(0, 90) + '…' : v)}</span><button class="icon-btn" data-m="gdel" type="button" title="Remove" aria-label="Remove instructions for ${esc(k)}">${IC.close}</button></li>`).join('')}</ul>`
          : '<div class="ai-muted ai-small">None yet. Open a group and choose “AI instructions” from its ⋯ menu.</div>'}
      </div>
      </section>

      <section class="settings-panel" role="tabpanel" id="setPanel-performance" aria-labelledby="setTab-performance" ${tab === 'performance' ? '' : 'hidden'}>
      <h3 class="first">Tabs Chrome hasn’t loaded</h3>
      <p class="ai-muted ai-small">After a restart, Chrome doesn’t load a tab until you open it, and it puts tabs you haven’t used in a while to sleep. Summarize loads such a tab in the background to read it. The automatic refresh never loads tabs.</p>
      <label class="ai-check"><input type="checkbox" id="aiKeepLoaded" ${s.keepLoaded ? 'checked' : ''}><span>Keep tabs loaded after Summarize loads them</span></label>
      <p class="ai-muted ai-small ai-indent">When off, each tab goes back to sleep once it’s summarized, to save memory. Turn on to have them ready when you switch to them.</p>
      </section>

      <section class="settings-panel" role="tabpanel" id="setPanel-usage" aria-labelledby="setTab-usage" ${tab === 'usage' ? '' : 'hidden'}>
      <h3 class="first">AI usage on this device</h3>
      <p class="ai-muted ai-small">Every summary, group sentence and draft is counted here as it runs. Nothing is sent anywhere.</p>
      <div class="ai-cc-os" role="tablist" aria-label="Period" id="usageRange">${[[1, 'Today'], [7, '7 days'], [30, '30 days']].map(([d, l]) => `<button class="btn sm${d === 7 ? ' on' : ''}" type="button" role="tab" aria-selected="${d === 7}" data-days="${d}">${l}</button>`).join('')}</div>
      <div id="usageBody"></div>
      <div class="ai-status-line"><span class="ai-muted ai-small">Usage is kept for 90 days.</span><button class="btn sm" id="usageClear" type="button">Clear usage</button></div>
      </section>
      </div>
    </div>
    <div class="dialog-foot"><button class="btn" data-m="cancel" type="button">Cancel</button><button class="btn primary" data-m="ok" type="button">Save</button></div>`,
  box => {
    const $b = sel => box.querySelector(sel);
    box.classList.add('settings-dialog');
    box.addEventListener('click', e => {
      const b = e.target.closest('[data-info]');
      if (!b) return;
      e.preventDefault();
      const h = box.querySelector('#' + b.getAttribute('aria-controls'));
      if (!h) return;
      h.hidden = !h.hidden;
      b.setAttribute('aria-expanded', String(!h.hidden));
    });
    // Sidebar tabs: click, or arrow keys while a tab is focused.
    const tabs = [...box.querySelectorAll('.settings-tab')];
    const show = (name, focusTab = false) => {
      tabs.forEach(t => {
        const on = t.dataset.tab === name;
        t.setAttribute('aria-selected', String(on));
        t.tabIndex = on ? 0 : -1;
        box.querySelector('#' + t.getAttribute('aria-controls')).hidden = !on;
        if (on && focusTab) t.focus();
      });
      box.querySelector('.settings-panels').scrollTop = 0;
      try { localStorage.setItem(TAB_KEY, name); } catch {}
    };
    tabs.forEach(t => {
      t.onclick = () => show(t.dataset.tab);
      t.onkeydown = e => {
        const i = tabs.indexOf(t);
        const j = { ArrowDown: i + 1, ArrowRight: i + 1, ArrowUp: i - 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
        if (j == null) return;
        e.preventDefault();
        show(tabs[(j + tabs.length) % tabs.length].dataset.tab, true);
      };
    });
    const lanesEd = wireLanes(box, currentLanes(), { esc, toast: ctx.toast });
    const presetsEd = wirePresets(box, watchPresets, { esc, toast: ctx.toast });
    const removedGroups = new Set();
    const wireRule = el => {
      const pat = el.querySelector('.ai-rule-pat');
      const count = () => { const c = ruleCount(pat.value); const out = el.querySelector('.ai-rule-count'); out.textContent = c.text; out.classList.toggle('ai-bad', c.bad); };
      pat.addEventListener('input', count);
      count();
      el.querySelector('[data-m=rdel]').onclick = () => { el.remove(); $b('#aiAddRule').disabled = false; };
      wireFields(el, pat);
      const ta = el.querySelector('.ai-rule-ins');
      const msg = el.querySelector('.ai-rule-msg');
      const undo = el.querySelector('[data-m=rundo]');
      let before = null;
      const fill = (text, note) => {
        before = ta.value;
        ta.value = text;
        ta.rows = Math.min(10, text.split('\n').length + 1);
        msg.textContent = note || '';
        undo.hidden = !before.trim();
        ta.focus();
      };
      undo.onclick = () => { if (before != null) ta.value = before; before = null; undo.hidden = true; msg.textContent = ''; };
      el.querySelector('[data-m=rtpl]').onclick = () => fill(INSTRUCTION_TEMPLATE, 'Replace each … with what you want.');
      el.querySelector('[data-m=rdraft]').onclick = async e => {
        const btn = e.currentTarget;
        const m = compilePattern(pat.value.trim());
        if (!m) { msg.textContent = 'Write a valid pattern first.'; pat.focus(); return; }
        const matching = ctx.allTabs().map(x => x.t).filter(t => m.test(urlOf(t)));
        const tab = matching.find(t => isReadableUrl(urlOf(t)) && !t.discarded) || matching[0] || null;
        btn.disabled = true;
        const label = btn.querySelector('span');
        label.textContent = 'Drafting…';
        msg.textContent = tab ? `Looking at “${(tab.title || urlOf(tab)).slice(0, 60)}”…` : 'No open tab matches, so drafting from the pattern only…';
        try {
          const text = await AI.draftInstructions({ pattern: pat.value.trim(), tab, access: state.access });
          fill(text, 'Drafted by AI. Edit it as you like.');
        } catch (err) {
          if (!ta.value.trim()) fill(INSTRUCTION_TEMPLATE, `${err?.message || 'The AI couldn’t draft this.'} Here’s the template to fill in.`);
          else msg.textContent = err?.message || 'The AI couldn’t draft this.';
        } finally {
          btn.disabled = false;
          label.textContent = 'Draft with AI';
        }
      };
    };
    box.querySelectorAll('.ai-rule').forEach(wireRule);
    $b('#aiGeneralDefault')?.addEventListener('click', e => {
      const g = $b('#aiGeneral');
      if (!g.value.trim()) g.value = DEFAULT_TAB_INSTRUCTIONS;
      g.rows = Math.min(10, g.value.split('\n').length + 1);
      g.focus();
      e.target.parentElement.remove();
    });
    $b('#aiAddRule').onclick = () => {
      $b('#aiRules').insertAdjacentHTML('beforeend', ruleRow());
      const el = box.querySelector('.ai-rule:last-child');
      wireRule(el);
      el.querySelector('.ai-rule-pat').focus();
      if (box.querySelectorAll('.ai-rule').length >= MAX_RULES) $b('#aiAddRule').disabled = true;
    };
    if (focus === 'general') { const g = $b('#aiGeneral'); g.focus(); g.scrollIntoView({ block: 'center' }); }
    if (newRule != null) {
      const el = [...box.querySelectorAll('.ai-rule')].find(r => r.querySelector('.ai-rule-pat').value === newRule);
      if (el) { el.scrollIntoView({ block: 'center' }); el.querySelector('.ai-rule-ins').focus(); el.classList.add('flash'); }
    } else if (forUrl) $b('#aiRulesField').scrollIntoView({ block: 'center' });
    $b('[data-m=cancel]').onclick = ctx.closeModal;
    box.querySelectorAll('input[name=aiCloud]').forEach(r => r.onchange = () => {
      box.querySelectorAll('.ai-cloud').forEach(el => { el.hidden = el.dataset.cloud !== r.value; });
    });
    wireClaudeCode(box, os, extId);
    wireUsage(box);
    // Remove marks a saved key for removal when you save; pressing it again undoes that.
    const wireRemove = (btn, input, whereEl) => {
      btn.onclick = () => {
        const on = input.dataset.remove !== '1';
        input.dataset.remove = on ? '1' : '';
        input.disabled = on;
        if (on) input.value = '';
        btn.textContent = on ? 'Undo' : 'Remove';
        whereEl.innerHTML = on ? 'Removed when you save.' : whereText(ks, input.id.replace('aiKey-', ''));
      };
    };
    // After keys move (keychain, passphrase), the rows say where each one is now.
    const keysMoved = next => {
      ks = next;
      for (const n of KEYS.KEY_NAMES) {
        const input = $b(`#aiKey-${n}`);
        if (!input || input.dataset.remove === '1') continue;
        const where = n === 'jev' ? $b('[data-key=jev]') : input.closest('.ai-cloud').querySelector('.ai-key-where');
        where.innerHTML = whereText(ks, n);
        (n === 'jev' ? $b('#jevRm') : input.closest('.ai-cloud').querySelector('[data-keyrm]')).hidden = !ks.keys[n];
        if (ks.keys[n]) input.placeholder = 'Saved. Paste a new key to replace it';
      }
    };
    wireKeyStore(box, keysMoved);
    box.querySelectorAll('.ai-cloud:has(.ai-key)').forEach(el => {
      const c = el.dataset.cloud;
      const input = el.querySelector('.ai-key');
      const msg = el.querySelector('.ai-key-msg');
      el.querySelector('[data-keyshow]').onclick = e => { const show = input.type === 'password'; input.type = show ? 'text' : 'password'; e.target.textContent = show ? 'Hide' : 'Show'; };
      wireRemove(el.querySelector('[data-keyrm]'), input, el.querySelector('.ai-key-where'));
      el.querySelector('[data-keytest]').onclick = async () => {
        const k = input.value.trim();
        if (!k && !ks.keys[c]) { msg.textContent = 'Paste a key first.'; return; }
        const granted = await chrome.permissions.request({ origins: ORIGINS[c] }).catch(() => false);
        msg.textContent = 'Checking…';
        try { await AI.testApiKey(k, c); msg.innerHTML = `<span class="ai-ok">${k ? 'The key works.' : 'Your saved key works.'}</span>`; }
        catch (e) { msg.innerHTML = `<span class="ai-bad">${esc(e.message)}</span>${granted ? '' : ` (Chrome didn’t allow contacting ${CLOUDS[c].name}.)`}`; }
      };
    });
    $b('#aiDownload')?.addEventListener('click', e => {
      const bar = $b('#aiDlBar');
      bar.hidden = false;
      e.target.disabled = true;
      e.target.textContent = 'Downloading…';
      AI.downloadLocalModel(f => { bar.firstElementChild.style.width = `${Math.round(f * 100)}%`; })
        .then(async () => { e.target.textContent = 'Ready'; await refreshState(); ctx.render(); })
        .catch(err => { e.target.disabled = false; e.target.textContent = 'Download'; ctx.toast(esc(err.message)); });
    });
    $b('#aiAccess').onclick = e => {
      const p = state.access ? AI.revokePageAccess() : AI.requestPageAccess();
      p.then(async () => {
        await refreshAccess();
        state.settings = await AI.saveSettings({ pageAccessDeclined: !state.access });
        e.target.textContent = state.access ? 'Revoke' : 'Allow';
        $b('#aiAccessText').textContent = `Page access: ${state.access ? 'Tab Desk can read the text of pages it summarizes.' : 'Off. Summaries use titles and addresses only.'}`;
        e.target.parentElement.querySelector('.ai-dot').className = `ai-dot ${state.access ? 'available' : 'unavailable'}`;
      });
    };
    box.querySelectorAll('input[name=aiJudge]').forEach(r => r.onchange = () => { $b('.ai-jev').hidden = r.value !== 'jev' || !r.checked; });
    $b('#jevShow').onclick = e => { const i = $b('#aiKey-jev'); const show = i.type === 'password'; i.type = show ? 'text' : 'password'; e.target.textContent = show ? 'Hide' : 'Show'; };
    wireRemove($b('#jevRm'), $b('#aiKey-jev'), $b('[data-key=jev]'));
    $b('#jevTest').onclick = async () => {
      const k = $b('#aiKey-jev').value.trim(), msg = $b('#jevMsg');
      if (!k && !ks.keys.jev) { msg.textContent = 'Paste a key first.'; return; }
      // Ask for the host inside the click, before any other await.
      const granted = await chrome.permissions.request({ origins: JEV_ORIGINS }).catch(() => false);
      msg.textContent = 'Checking…';
      try { const r = await AI.testJev(k); msg.innerHTML = `<span class="ai-ok">The key works.</span> ${esc(r.model)} answered.`; }
      catch (e) { msg.innerHTML = `<span class="ai-bad">${esc(e.message)}</span>${granted ? '' : ' (Chrome didn’t allow contacting api.typesafe.ai.)'}`; }
    };
    $b('#ghTest').onclick = async e => {
      // Ask for the permission inside the click, before any other await.
      const granted = AI.requestNativeAccess();
      const btn = e.target, dot = $b('#ghDot'), msg = $b('#ghMsg');
      btn.disabled = true;
      dot.className = 'ai-dot downloading';
      msg.textContent = 'Checking the helper and gh…';
      try {
        if (!(await granted)) throw new Error('Chrome didn’t allow Tab Desk to talk to the helper. Press Test gh again and choose Allow.');
        const r = await AI.testGh();
        dot.className = 'ai-dot available';
        msg.innerHTML = `<span class="ai-ok">Ready.</span> ${esc(r.gh)}. Run <code>gh auth status</code> in a terminal if checks say it isn’t signed in.`;
      } catch (err) {
        dot.className = 'ai-dot unavailable';
        msg.innerHTML = `<span class="ai-bad">${esc(err.message)}</span>`;
      } finally { btn.disabled = false; }
    };
    $b('#aiClear').onclick = async e => { await AI.clearInsights(); e.target.disabled = true; $b('#aiSavedText').textContent = 'No saved summaries on this device.'; };
    box.querySelectorAll('[data-m=gdel]').forEach(b => b.onclick = () => { const li = b.closest('li'); removedGroups.add(li.dataset.gk); li.remove(); });
    $b('[data-m=ok]').onclick = async () => {
      const lanesOut = lanesEd.collect();
      if (lanesOut.error) { ctx.toast(esc(lanesOut.error)); return; }
      const presetsOut = presetsEd.collect();
      if (presetsOut.error) { ctx.toast(esc(presetsOut.error)); return; }
      const cloud = box.querySelector('input[name=aiCloud]:checked')?.value || 'gemini';
      const ccModel = $b('#aiModel-claudecode').value.trim() || DEFAULT_CLAUDE_CODE_MODEL;
      if (!CLAUDE_CODE_MODEL_RE.test(ccModel)) { ctx.toast('The Claude Code model name can only have letters, numbers, dots, dashes and colons.'); return; }
      // Claude Code needs the native messaging permission. Ask inside the click, before any await.
      const native = cloud === 'claudecode' || ($b('#aiGhCli').checked && !state.settings.ghCli) ? AI.requestNativeAccess() : Promise.resolve(true);
      // A typed key replaces the saved one; an empty field keeps it; Remove removes it.
      const newKeys = { gemini: $b('#aiKey-gemini').value.trim(), claude: $b('#aiKey-claude').value.trim() };
      const removing = n => $b(`#aiKey-${n}`).dataset.remove === '1';
      const changed = c => !!newKeys[c] || removing(c);
      // Ask for the API hosts of new keys inside the click, before any await.
      const origins = KEY_CLOUDS.filter(c => newKeys[c]).flatMap(c => ORIGINS[c]);
      const judge = box.querySelector('input[name=aiJudge]:checked')?.value || 'ai';
      const newJev = $b('#aiKey-jev').value.trim();
      if (judge === 'jev' && newJev) origins.push(...JEV_ORIGINS);
      const perm = origins.length ? chrome.permissions.request({ origins }).catch(() => false) : Promise.resolve(true);
      const rulesOut = [...box.querySelectorAll('.ai-rule')].map(el => ({
        el,
        pattern: el.querySelector('.ai-rule-pat').value.trim(),
        instructions: el.querySelector('.ai-rule-ins').value.trim(),
        fields: el.querySelector('.ai-rule-fields').value.trim(),
        watch: el.querySelector('.ai-rule-watch').value.trim(),
        watchRead: el.querySelector('.ai-rule-wread').checked ? 'fields' : '',
      }));
      const problem = r => {
        if (!(r.pattern || r.instructions || r.fields || r.watch)) return '';
        if (!r.pattern) return 'A rule needs a pattern.';
        if (!compilePattern(r.pattern)) return 'One rule’s pattern isn’t valid.';
        if (!r.instructions && !r.fields && !r.watch) return 'A rule needs instructions, page fields or words for watching.';
        if (r.watchRead && !r.fields) return 'Reading only the page fields needs page fields on that rule.';
        const fe = parseFields(r.fields).errors[0];
        if (fe) return `Page fields, line ${fe.line}: ${fe.message}.`;
        return '';
      };
      const bad = rulesOut.find(r => problem(r));
      if (bad) {
        bad.el.scrollIntoView({ block: 'center' });
        bad.el.classList.add('flash');
        ctx.toast(esc(problem(bad)));
        return;
      }
      const groups = { ...state.settings.groups };
      removedGroups.forEach(k => delete groups[k]);
      await perm;
      if (!(await native)) ctx.toast('Chrome didn’t allow talking to the Claude Code helper. Press Test connection or Test gh to try again.');
      // New keys go in the system keychain (through the helper) or, without it, the unlocked passphrase vault.
      let target;
      if (KEY_CLOUDS.some(c => newKeys[c]) || newJev) {
        target = await KEYS.saveTarget();
        if (typeof target === 'object') {
          $b('#keyStore').scrollIntoView({ block: 'center' });
          ctx.toast(esc(target.error));
          return;
        }
      }
      try {
        for (const c of KEY_CLOUDS) {
          if (newKeys[c]) await AI.setApiKey(newKeys[c], c, target);
          else if (removing(c)) {
            await AI.setApiKey('', c);
            chrome.permissions.remove({ origins: ORIGINS[c] }).catch(() => {});
          }
        }
        if (newJev) await AI.setJevKey(newJev, target);
        else if (removing('jev')) await AI.setJevKey('');
      } catch (err) {
        $b('#keyStore').scrollIntoView({ block: 'center' });
        ctx.toast(`Couldn’t save your key: ${esc(err.message)}`);
        return;
      }
      if (judge === 'jev' && !(await AI.hasJevKey())) { ctx.toast('Jev needs an API key from the TypeSafe console. Your AI engine decides watch and stage checks until you add one.'); }
      await saveTabStrip({ collapseOthers: $b('#stripCollapseOthers').checked });
      // Every Tab Desk page applies the new lanes when this is stored (board-ui.js loadLanes).
      if (lanesEd.changed()) await chrome.storage.local.set({ [LANES_KEY]: lanesOut.lanes });
      if (presetsEd.changed()) await savePresets(presetsOut.presets);
      await AI.saveSettings({
        enabled: $b('#aiEnabled').checked,
        keepLoaded: $b('#aiKeepLoaded').checked,
        engine: box.querySelector('input[name=aiEngine]:checked')?.value || 'auto',
        auto: box.querySelector('input[name=aiAuto]:checked')?.value || 'local',
        every: +$b('#aiEvery').value || state.settings.every,
        cloud,
        claudeCodeModel: ccModel,
        model: $b('#aiModel-gemini').value.trim() || DEFAULT_MODEL,
        claudeModel: $b('#aiModel-claude').value.trim() || DEFAULT_CLAUDE_MODEL,
        general: $b('#aiGeneral').value.trim(),
        groups,
        rules: rulesOut.filter(r => r.pattern && (r.instructions || r.fields || r.watch)).map(({ el, ...r }) => r),
        presets: $b('#aiPresets').checked,
        ghCli: $b('#aiGhCli').checked,
        watchJudge: judge,
        jevConfidence: $b('#aiJevConf').value === '' ? state.settings.jevConfidence : +$b('#aiJevConf').value,
        ...Object.fromEntries(KEY_CLOUDS.filter(changed).map(c => [consentKey(c), 0])),
      });
      await refreshState();
      ctx.closeModal();
      ctx.render();
      ctx.toast(lanesEd.changed() ? 'Settings saved. Press Check all stages to check every task against the new stages.' : 'Settings saved');
    };
  });
}
