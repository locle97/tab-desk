// Agents on the board and in Settings: the agent chip on a task's row, the run on its card (steps, result,
// question, Reply, Stop, Open in terminal, Dismiss), the Delegate sheet, and Settings › Agents.
// Runs and agents: lib/agent-runs.js and lib/agents.js. The helper does the work: native-host/ "Agents".

import * as AR from './lib/agent-runs.js';
import {
  AGENTS_KEY, RUNS_KEY, PLACES, inCloud, FOLDERS_KEY, LIVE, LEVELS, LEVEL_SHORT, MODELS, MINUTES, MAX_AGENTS, MAX_TASK, MAX_INSTRUCTIONS, COLORS, DEFAULT_AGENTS,
  STATUS_LABEL, cleanAgents, runMeta, terminalCommand, money, runsOfGroup, isResolved, finishOf, groupChipText, groupChipShort, folderBusy, MAX_RUNNING, askOf,
} from './lib/agents.js';
import { factsOf } from './lib/guide.js';
import { markdown } from './lib/markdown.js';
import { CLAUDE_EFFORTS } from './lib/ai-core.js';
import { contextOfTabs, itemFor, startOnCard } from './lib/work-run.js';
import { treeIn } from './lib/work.js';
import * as WK from './work-ui.js';
import * as AI from './lib/ai.js';
import { PRESETS, presetById, agentFor, presetOfAgent, taskForTab } from './lib/quick-delegate.js';
import { delegateTabTo, ensureGroup } from './lib/quick-run.js';

let ctx = null;
let agents = cleanAgents(null);
let runs = [];
let folders = {};
let poll = null;

const OS = /Win/i.test(navigator.userAgentData?.platform || navigator.platform) ? 'win' : /Mac/i.test(navigator.userAgentData?.platform || navigator.platform) ? 'mac' : 'linux';
const BOT = '<svg class="ag-bot" viewBox="0 0 16 16" aria-hidden="true"><rect x="2.5" y="5" width="11" height="8" rx="2.5" fill="none" stroke="currentColor" stroke-width="1.5"/><circle cx="6" cy="9" r="1.1" fill="currentColor"/><circle cx="10" cy="9" r="1.1" fill="currentColor"/><path d="M8 5V2.5M6.5 2.5h3" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
export const botIcon = () => BOT;
const STEP_ICON = { read: 'R', edit: 'E', run: '$', search: '?', web: 'W', plan: '•', say: '“', you: '›', ok: '✓', no: '✕', other: '·' };
const CHIP = { starting: 'run', running: 'run', done: 'done', needs_you: 'ask', failed: 'fail', stopped: 'stop', cloud: 'done' };
const ago = at => { const s = Math.max(0, Math.round((Date.now() - at) / 1000)); return s < 60 ? 'now' : s < 3600 ? `${Math.round(s / 60)}m` : `${Math.round(s / 3600)}h`; };

export async function initAgents(c) {
  ctx = c;
  try {
    const got = await chrome.storage.local.get([AGENTS_KEY, RUNS_KEY, FOLDERS_KEY]);
    agents = cleanAgents(got[AGENTS_KEY]);
    runs = got[RUNS_KEY] || [];
    folders = got[FOLDERS_KEY] || {};
  } catch (e) { console.error('Agents failed to load', e); }
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area !== 'local') return;
    if (ch[AGENTS_KEY]) agents = cleanAgents(ch[AGENTS_KEY].newValue);
    if (ch[FOLDERS_KEY]) folders = ch[FOLDERS_KEY].newValue || {};
    if (ch[RUNS_KEY]) { runs = ch[RUNS_KEY].newValue || []; schedulePoll(); if (!typing()) ctx.renderBoardIfShown(); }
  });
  schedulePoll();
  document.addEventListener('visibilitychange', schedulePoll);
}

const typing = () => !!document.activeElement?.closest?.('.ag-reply, .ag-sheet');

/** While a run works and this page is visible, ask the helper every few seconds (the alarm covers the rest). */
function schedulePoll() {
  const want = !document.hidden && runs.some(r => LIVE.has(r.status));
  if (want && !poll) poll = setInterval(() => { AR.refreshRuns().catch(() => {}); }, 4000);
  if (!want && poll) { clearInterval(poll); poll = null; }
}

/** A task's runs: the ones that need you first, then the working ones, then the rest. */
export const runsOf = name => runsOfGroup(runs, name);
/** Those the card still tells about: not the ones you resolved. */
export const openRunsOf = name => runsOf(name).filter(r => !isResolved(r));
/** Runs you opened or closed on a card, so a redraw keeps them that way. */
const toggled = new Map();
/** Show a run open on its card (a notification click). */
export const unfold = id => { toggled.set(id, true); };
/** Mark a task's finished runs as seen (its card was opened). */
export function markSeen(name) {
  for (const r of runsOf(name)) if (!r.seen && !LIVE.has(r.status)) AR.markSeen(r.id).catch(() => {});
}
export const workingCount = () => runs.filter(r => LIVE.has(r.status)).length;
export const allRuns = () => runs;
export const folderMap = () => folders;
export const agentList = () => agents;

/* ---------- on the board ---------- */

/** An agent's initial on its color. */
export const avatar = a => `<span class="wk-av" style="background:var(--g-${ctx.esc(a?.color || 'grey')})" aria-hidden="true">${ctx.esc((a?.name || '?').slice(0, 1).toUpperCase())}</span>`;

/** The agent chip on a task's row. */
export function rowChip(name) {
  const list = openRunsOf(name);
  const r = list[0];
  if (!r) return '';
  const esc = ctx.esc;
  const one = x => `${x.name}: ${STATUS_LABEL[x.status] || x.status}. ${runMeta(x)}\nTask: ${x.task}${x.question ? `\nQuestion: ${x.question}` : ''}${x.error ? `\n${x.error}` : ''}`;
  const tip = `${list.slice(0, 5).map(one).join('\n\n')}${list.length > 5 ? `\n\n+${list.length - 5} more` : ''}\nClick to see what ${list.length > 1 ? 'they' : 'it'} did.`;
  const who = agents.find(a => a.id === r.agentId) || { name: r.name, color: 'grey' };
  const working = list.filter(x => LIVE.has(x.status)).length;
  const lead = working > 1 && LIVE.has(r.status) && !askOf(r) ? '<span class="ai-spin" aria-hidden="true"></span>' : avatar(who);
  return `<button class="ag-chip st-${askOf(r) ? 'ask' : CHIP[r.status] || 'stop'}" data-act="b-open" type="button" title="${esc(tip)}" aria-label="${esc(groupChipText(list))}">${lead}<span>${esc(groupChipShort(list))}</span></button>`;
}

/** The button on a row that opens the card's chat. */
export function delegateButton({ compact = false } = {}) {
  return `<button class="b-act ag-deleg${compact ? ' icon' : ''}" data-act="b-chat" type="button" title="Chat with an agent about this card" aria-label="Chat with an agent">${BOT}${compact ? '' : '<span>Chat</span>'}</button>`;
}

/** A task's runs that no chat on its card tells about (told: their ids). With several, the ones that work or need you are open. */
export function cardSection(name, told = new Set()) {
  const list = runsOf(name).filter(r => !told.has(r.id));
  if (!list.length) return '';
  if (list.length === 1) return runHtml(list[0], true);
  return `<div class="ag-runs"><div class="b-label">Earlier agent work</div>${list.map((r, i) => runHtml(r, toggled.has(r.id) ? toggled.get(r.id) : (LIVE.has(r.status) || r.status === 'needs_you' || i === 0), { fold: true })).join('')}</div>`;
}
/** For the steps of an answer: go on with its session in a terminal. */
export const terminalLink = r => (r && terminalCommand(r, OS) ? `<div class="ch-tools" data-run="${ctx.esc(r.id)}"><button class="link" data-act="ag-term" type="button" title="Copy: ${ctx.esc(terminalCommand(r, OS))}">Open in terminal</button></div>` : '');

/** Under the message box: the same for the session of the agent you write to, to look into it with Claude Code's own commands. */
export const sessionLink = r => (r && terminalCommand(r, OS) ? `<button class="link" data-act="ag-term" data-run="${ctx.esc(r.id)}" type="button" title="${ctx.esc(`Copies the command that opens ${r.name}’s session in a terminal. There, /context shows what fills its context and /usage what it used.\n${terminalCommand(r, OS)}`)}">Open in terminal</button>` : '');

/** One run: who, how it's going, the task, its steps, the result or question, and what you can do. */
function runHtml(r, open, { fold = false } = {}) {
  const esc = ctx.esc;
  const live = LIVE.has(r.status);
  const steps = (r.steps || []).slice(-40);
  // While it works, its latest tool call is what it's doing now; between calls it's thinking.
  const thinking = live && (!r.now || /^Thinking/.test(r.now) || !steps.length);
  const stepLi = (s, i) => {
    const now = live && !thinking && i === steps.length - 1 && s.kind !== 'say' && s.kind !== 'you';
    return `<li class="k-${esc(s.kind)}${s.failed ? ' failed' : ''}${now ? ' now' : ''}"><span class="i" aria-hidden="true">${STEP_ICON[s.kind] || '·'}</span><span class="t" title="${esc(s.text)}">${esc(s.text)}${s.denied ? ' <em>(not allowed)</em>' : s.failed ? ' <em>(failed)</em>' : ''}</span><span class="at">${s.at ? ago(s.at) : ''}</span></li>`;
  };
  const text = t => `<div class="ag-text md">${markdown(t)}</div>`;
  const learned = LIVE.has(r.status) ? [] : factsOf(r.result);
  const body = finishOf(r.result).summary.replace(/\n?\**NEEDS YOU:?\**:?.*$/is, '').trim();
  let outcome = '';
  if (r.status === 'needs_you') outcome = `<div class="ag-out ask"><span class="b-label">Question</span><p>${esc(r.question)}</p>${body ? `<details><summary>What it said before</summary>${text(body)}</details>` : ''}</div>`;
  else if (r.status === 'done' && finishOf(r.result).notDone) outcome = `<div class="ag-out bad"><span class="b-label">Not done</span><p>${esc(finishOf(r.result).notDone)}</p>${body ? `${text(body)}` : ''}</div>`;
  else if (r.status === 'done') outcome = `<div class="ag-out ok"><span class="b-label">Result</span>${text(body || 'Finished without a summary.')}</div>`;
  else if (r.status === 'cloud' && /^https:\/\/claude\.ai\//.test(r.cloud?.url)) outcome = `<div class="ag-out"><span class="b-label">In the cloud</span><p>From <code>${esc(r.cloud.branch)}</code>. <a href="${esc(r.cloud.url)}" target="_blank" rel="noopener">Read its answer at claude.ai</a></p></div>`;
  else if (r.status === 'failed' || r.status === 'stopped') outcome = `<div class="ag-out bad"><span class="b-label">${r.status === 'failed' ? 'Failed' : 'Stopped'}</span><p>${esc(r.error || 'It ended early.')}</p>${body ? `${text(body)}` : ''}</div>`;
  const files = (r.files || []).length ? `<div class="ag-files">${r.files.slice(0, 12).map(f => `<code>${esc(f)}</code>`).join('')}${r.files.length > 12 ? `<span class="b-dim">+${r.files.length - 12} more</span>` : ''}</div>` : '';
  const where = [r.model, r.effort && `effort ${r.effort}`, LEVEL_SHORT[r.level], r.cwd || r.folder].filter(Boolean).join(' · ');
  const cmd = terminalCommand(r, OS);
  const head = `${BOT}<div class="ag-who"><b>${esc(r.name)}</b><span>${esc(runMeta(r))}</span></div><span class="ag-where" title="${esc(r.cwd || r.folder)}">${esc(where)}</span>`;
  if (fold && !open) {
    return `<div class="ag-run folded st-${CHIP[r.status] || 'stop'}" data-run="${esc(r.id)}"><button class="ag-head" data-act="ag-fold" type="button" aria-expanded="false" title="Show this run">${head}<span class="ag-fold-task">${esc(r.task)}</span></button></div>`;
  }
  return `<div class="ag-run st-${CHIP[r.status] || 'stop'}" data-run="${esc(r.id)}">
    ${fold ? `<button class="ag-head" data-act="ag-fold" type="button" aria-expanded="true" title="Fold this run">${head}</button>` : `<div class="ag-head">${head}</div>`}
    <div class="ag-task"><span class="b-label">Task</span><p>${esc(r.task)}</p></div>
    ${r.note ? `<p class="ag-note">${esc(r.note)}</p>` : ''}
    ${steps.length ? `<ol class="ag-steps" aria-label="What the agent did">${steps.map(stepLi).join('')}${thinking ? `<li class="now"><span class="i" aria-hidden="true"><span class="ai-spin"></span></span><span class="t">${esc(r.now || 'Thinking…')}</span><span class="at">now</span></li>` : ''}</ol>` : live ? '<p class="ag-note"><span class="ai-spin" aria-hidden="true"></span> Starting Claude Code…</p>' : ''}
    ${outcome}${learned.length ? `<div class="ag-out"><span class="b-label">Remembered for next time</span>${learned.map(f => `<p>${esc(f)}</p>`).join('')}</div>` : ''}${files}
    ${live ? '' : `<div class="ag-reply"><input type="text" id="agReply-${esc(r.id)}" maxlength="${MAX_TASK}" placeholder="${r.status === 'needs_you' ? `Answer ${esc(r.name)}…` : r.status === 'done' ? `Ask ${esc(r.name)} for more…` : `Tell ${esc(r.name)} how to continue…`}" aria-label="Reply to ${esc(r.name)}"><button class="btn sm${r.status === 'needs_you' ? ' primary' : ''}" data-act="ag-reply" type="button">${r.status === 'needs_you' ? 'Send' : 'Continue'}</button></div>`}
    <div class="ag-foot">
      ${r.prUrl ? '<button class="btn sm ghost" data-act="ag-pr" type="button">Open PR</button>' : ''}
      ${cmd ? `<button class="btn sm ghost" data-act="ag-term" type="button" title="Copy: ${esc(cmd)}">Open in terminal</button>` : ''}
      <span class="grow"></span>
      ${live ? '<button class="btn sm ghost danger" data-act="ag-stop" type="button">Stop</button>' : '<button class="btn sm ghost" data-act="ag-dismiss" type="button" title="Forget this run. Its changes stay in the folder.">Dismiss</button>'}
    </div>
  </div>`;
}

/** data-act="ag-…" clicks. r: the board row (task). Returns true when handled. */
export function handleAgentAction(a, el, e, r) {
  const id = el.closest('[data-run]')?.dataset.run;
  const run = id ? runs.find(x => x.id === id) : null;
  const esc = ctx.esc;
  const fail = err => ctx.toast(esc(err?.message || String(err)));
  switch (a) {
    case 'ag-delegate': e.stopPropagation(); if (r) openDelegate(r); return true;
    case 'ag-fold': if (id) { toggled.set(id, el.getAttribute('aria-expanded') !== 'true'); ctx.renderBoardIfShown(); } return true;
    case 'ag-stop': if (run) AR.stopRun(run.id).then(() => ctx.toast(`Stopping ${esc(run.name)}…`), fail); return true;
    case 'ag-reply': {
      const input = document.getElementById(`agReply-${id}`);
      const text = input?.value.trim();
      if (!run || !text) { input?.focus(); return true; }
      // The helper is reached through native messaging: ask for it inside the click.
      AI.requestNativeAccess();
      el.disabled = true;
      AR.replyRun(run.id, text).then(() => ctx.toast(`${esc(run.name)} is back at it.`), err => { el.disabled = false; fail(err); });
      return true;
    }
    case 'ag-term': {
      const cmd = terminalCommand(run, OS);
      navigator.clipboard.writeText(cmd).then(() => ctx.toast(`Copied. Paste it in a terminal to open the session. Type /context or /usage there to see what it uses.${run && LIVE.has(run.status) ? ' Stop the agent first, so two don’t work at once.' : ''}`), () => ctx.toast(esc(cmd)));
      return true;
    }
    case 'ag-pr': if (run?.prUrl) chrome.tabs.create({ url: run.prUrl, active: true }); return true;
    case 'ag-dismiss':
      if (run) AR.dismissRun(run.id).then(res => ctx.toast(res.kept ? `Dismissed. Its old worktree has uncommitted changes, so it’s kept at ${esc(res.kept)}.` : 'Dismissed.'), fail);
      return true;
  }
  return false;
}

/* ---------- right-click a tab: Delegate this tab to › an agent ---------- */

let menuEl = null;
function closeTabMenu() { menuEl?.remove(); menuEl = null; document.removeEventListener('pointerdown', outside, true); document.removeEventListener('keydown', onKey, true); }
const outside = e => { if (menuEl && !menuEl.contains(e.target)) closeTabMenu(); };
const onKey = e => { if (e.key === 'Escape') { e.preventDefault(); closeTabMenu(); } };

/**
 * The menu on a tab in Tab Desk (right-click): your agents; a click starts that agent on the tab with no
 * task to write. openSheet(tabId, agentId?): the Delegate sheet, for Write a task… or when it must ask for a folder.
 */
export function openTabMenu(tabId, x, y, { openSheet }) {
  closeTabMenu();
  const esc = ctx.esc;
  menuEl = document.createElement('div');
  menuEl.className = 'ag-menu';
  menuEl.setAttribute('role', 'menu');
  menuEl.innerHTML = `<div class="ag-menu-h">Delegate this tab to</div>${agents.map(a => `<button type="button" role="menuitem" data-agent="${esc(a.id)}" style="--ac:var(--g-${esc(a.color)})"><span class="ag-av"></span><span class="n">${esc(a.name)}</span><span class="m">${esc(LEVEL_SHORT[a.level])}</span></button>`).join('')}
    ${agents.length ? '<hr>' : ''}<button type="button" role="menuitem" data-more>${agents.length ? 'Write a task…' : 'Set up an agent…'}</button>`;
  document.body.append(menuEl);
  const r = menuEl.getBoundingClientRect();
  menuEl.style.left = `${Math.max(4, Math.min(x, innerWidth - r.width - 4))}px`;
  menuEl.style.top = `${Math.max(4, Math.min(y, innerHeight - r.height - 4))}px`;
  menuEl.querySelector('button')?.focus();
  setTimeout(() => { document.addEventListener('pointerdown', outside, true); document.addEventListener('keydown', onKey, true); });
  menuEl.addEventListener('click', async e => {
    const b = e.target.closest('button');
    if (!b) return;
    closeTabMenu();
    if (!('agent' in b.dataset)) {
      if (agents.length) await chrome.tabs.get(tabId).then(ensureGroup).catch(() => {});
      openSheet(tabId); return;
    }
    const name = agents.find(a => a.id === b.dataset.agent)?.name || 'The agent';
    try {
      const tab = await chrome.tabs.get(tabId);
      const res = await delegateTabTo(tab, b.dataset.agent);
      if (res.sheet) { openSheet(tabId, b.dataset.agent); return; }
      if (res.queued) { ctx.toast(`${esc(res.queued)} is waiting its turn on ${esc(res.group.name)}: ${MAX_RUNNING} agents are already working. It starts by itself.`); return; }
      ctx.toast(`${esc(res.run.name)} started on ${esc(res.group.name)}${res.group.made ? ', a new group for this tab' : ''}. ${res.run.cloud ? 'It works in the cloud; the card links to its session.' : 'You’ll get a notification when it’s done or needs you.'}`);
    } catch (err) { ctx.toast(`${esc(name)} couldn’t start: ${esc(err?.message || String(err))}`); }
  });
}

/* ---------- the Delegate sheet ---------- */

/** What the sheet can give the agent from a task's tabs. */
async function contextOf(r) {
  const tabs = r.g.tabs;
  const cache = (await chrome.storage.local.get('prBadges').catch(() => ({}))).prBadges || {};
  return contextOfTabs(tabs, cache, ctx.titleOf);
}

/** The Delegate sheet for the task holding tab `tabId`. Returns false when no task holds it. */
export function openDelegateForTab(tabId, rows, preset = '') {
  const r = rows.find(x => x.g.tabs.some(t => t.id === tabId));
  if (!r) return false;
  openDelegate(r, { preset, tabId });
  return true;
}

export async function openDelegate(r, { preset: presetId = '', tabId: tabFor = null } = {}) {
  const esc = ctx.esc;
  if (!agents.length && !presetId) {
    ctx.toast('Set up an agent first, in Settings › Agents.');
    ctx.openSettings({ tab: 'agents' });
    return;
  }
  const live = runs.filter(x => LIVE.has(x.status));
  if (live.length >= MAX_RUNNING && !agents.some(inCloud)) { ctx.toast(`${MAX_RUNNING} agents are already working. Ask in the card’s chat instead: your message goes out when one finishes.`); return; }
  const here = live.filter(x => x.group === r.name);
  const c = await contextOf(r);
  const repo = c.prs[0]?.repo || c.runs[0]?.repo || '';
  // Quick tasks for the task's pull request or run: a click picks the agent and writes the task.
  const page = c.prs[0] ? { kind: 'pr', repo: c.prs[0].repo, number: c.prs[0].number, url: c.prs[0].url }
    : c.runs.find(x => x.run) ? { kind: 'run', repo: c.runs.find(x => x.run).repo, run: c.runs.find(x => x.run).run, url: c.runs.find(x => x.run).url } : null;
  const presets = page ? PRESETS.filter(p => p.on.includes(page.kind)) : [];
  // The agents to pick from: yours, plus a starter agent a quick task uses when you don't have it.
  const shown = [...agents];
  if (!shown.length) { const a = agentFor(presetById(presetId) || PRESETS[0], []); if (a) shown.push(a); }
  let pick = shown[0];
  const folderFor = a => a.folder || (repo && folders[repo]) || '';
  const known = [...new Set([...Object.values(folders), ...agents.map(a => a.folder)].filter(Boolean))];
  const item = (key, label, checked, sub = '') => `<label class="w-check"><input type="checkbox" data-ctx="${key}" ${checked ? 'checked' : ''}><span>${label}${sub ? ` <span class="w-hint">${sub}</span>` : ''}</span></label>`;
  const items = [
    ...c.prs.map((p, i) => item(`pr${i}`, `Pull request <b>#${p.number}</b> in ${esc(p.repo)}`, true, p.head ? `branch <code>${esc(p.head)}</code>` : 'address only')),
    ...c.runs.map((p, i) => item(`run${i}`, p.run ? `Actions run <b>${esc(p.run)}</b> in ${esc(p.repo)}` : `Workflow <b>${esc(p.file)}</b> in ${esc(p.repo)}`, true, 'the agent reads it with gh')),
    ...c.others.map((p, i) => item(`tab${i}`, esc(p.title), c.prs.length + c.runs.length === 0, esc(String(p.url).replace(/^https?:\/\//, '').slice(0, 60)))),
  ];
  const cardsHtml = () => shown.map(a => `<button class="ag-pick" type="button" data-agent="${esc(a.id)}" aria-pressed="${a.id === pick.id}" style="--ac:var(--g-${esc(a.color)})"><b>${esc(a.name)}</b><span>${esc(a.instructions.split(/(?<=[.!?])\s/)[0].slice(0, 90))}</span><span class="m">${esc(a.model)} · ${esc(LEVEL_SHORT[a.level])}</span></button>`).join('');
  const modelOpts = a => [...new Set([a.model, ...MODELS])].map(m => `<option value="${esc(m)}"${m === a.model ? ' selected' : ''}>${esc(m)}${m === a.model ? ' (agent default)' : ''}</option>`).join('');
  ctx.openModal(`<div class="dialog-head"><h2>Delegate “${esc(r.name)}” to an agent</h2><p id="agHow"></p></div>
    <div class="dialog-body w-sheet ag-sheet">
      ${here.length ? `<p class="ag-also">${BOT}<span>${here.map(x => `<b>${esc(x.name)}</b>`).join(', ')} ${here.length === 1 ? 'is' : 'are'} already working on this task. This one runs alongside${here.length === 1 ? ' it' : ''}.</span></p>` : ''}
      ${presets.length ? `<div class="w-field"><span class="w-label">Quick tasks</span><div class="ag-presets" id="agPresets">${presets.map(p => `<button class="chip" type="button" data-preset="${p.id}" aria-pressed="false">${esc(p.title)}</button>`).join('')}</div></div>` : ''}
      <div class="w-field"><span class="w-label">Agent</span><div class="ag-picks" id="agPicks">${cardsHtml()}</div><span class="w-hint">Add or change agents in Settings › Agents.</span></div>
      <label class="w-field"><span class="w-label">Task</span><textarea id="agTask" rows="3" maxlength="${MAX_TASK}" placeholder="For example: fix the failing check on the PR and push to its branch. Don’t change the public API."></textarea>
        <span class="w-hint">The agent’s own instructions come first; this is what you want done this time.</span></label>
      ${items.length ? `<div class="w-field"><span class="w-label">Give it these from the task</span><div class="ag-ctx">${items.join('')}</div><span class="w-hint">Addresses and facts, not page text: the agent looks things up itself.</span></div>` : ''}
      <div class="w-grid">
        <label class="w-field"><span class="w-label">Folder</span><input type="text" id="agFolder" list="agFolders" spellcheck="false" placeholder="~/code/app" value="${esc(folderFor(pick))}"><datalist id="agFolders">${known.map(f => `<option value="${esc(f)}"></option>`).join('')}</datalist>
          <span class="w-hint" id="agFolderMsg">${repo ? `The repo on your computer for ${esc(repo)}.` : 'The repo or folder it works in, on this computer.'}</span></label>
        <div class="w-field"><span class="w-label">Model</span><select id="agModel">${modelOpts(pick)}</select>
          <select id="agEffort" aria-label="Effort"><option value="">Effort: ${pick.effort ? `${esc(pick.effort)} (agent default)` : 'from Settings'}</option>${CLAUDE_EFFORTS.map(x => `<option value="${x}">Effort: ${x}</option>`).join('')}</select></div>
      </div>
      <p class="ag-shared" id="agShared" hidden></p>
    </div>
    <div class="dialog-foot"><span class="w-hint ag-perm" id="agPerm"></span><span class="grow"></span><button class="btn" data-m="cancel" type="button">Cancel</button><button class="btn primary" data-m="ok" type="button">Start agent</button></div>`,
  box => {
    const $b = q => box.querySelector(q);
    let folderTouched = false;
    const paintPerm = () => {
      const cloud = inCloud(pick);
      $b('#agHow').textContent = cloud ? 'It runs as a session at claude.ai/code, from the pull request’s branch, else the card’s, else the main one. You read its answer there.' : 'It runs as a Claude Code session on this computer, in the background, even with Chrome closed. You’ll see its steps on this task’s card and get a notification when it’s done or needs you.';
      $b('#agPerm').textContent = cloud ? (pick.level === 'read' ? 'Runs in the cloud. Told to only look.' : 'Runs in the cloud. Pushes its work to a branch, never to main.') : `May ${LEVEL_SHORT[pick.level]}. Stops after ${pick.minutes} min${pick.usd ? ` or ${money(pick.usd)} of usage` : ''}.`;
    };
    paintPerm();
    // Say so when another agent works in the same place now, the folder or the card's worktree (they share one checkout).
    const paintShared = () => {
      const v = $b('#agFolder').value, tree = treeIn(WK.itemOf(r), v), busy = tree === undefined || inCloud(pick) ? [] : folderBusy(runs, v, tree);
      const el = $b('#agShared');
      el.hidden = !busy.length;
      el.innerHTML = busy.length ? `${BOT}<span><b>${busy.map(x => esc(x.name)).join(', ')}</b> ${busy.length === 1 ? 'is' : 'are'} working in this ${tree ? 'worktree' : 'folder'} too. They share one checkout: give them tasks on different files, and this one won’t switch branches.</span>` : '';
    };
    paintShared();
    function choose(a) {
      pick = a;
      box.querySelectorAll('[data-agent]').forEach(x => x.setAttribute('aria-pressed', String(x.dataset.agent === a.id)));
      $b('#agModel').innerHTML = modelOpts(pick);
      $b('#agEffort').options[0].textContent = `Effort: ${pick.effort ? `${pick.effort} (agent default)` : 'from Settings'}`;
      if (!folderTouched) $b('#agFolder').value = folderFor(pick);
      paintPerm(); paintShared();
    }
    $b('#agPicks').addEventListener('click', e => {
      const b = e.target.closest('[data-agent]');
      if (!b) return;
      choose(shown.find(a => a.id === b.dataset.agent) || pick);
    });
    // A quick task: its agent (added to the list when you don't have it) and its task.
    const usePreset = (id, agent = null) => {
      const p = presetById(id);
      const a = agent || (p && agentFor(p, agents));
      if (!a) return;
      if (!shown.some(x => x.id === a.id)) { shown.push(a); $b('#agPicks').innerHTML = cardsHtml(); }
      choose(a);
      $b('#agTask').value = p.task(page);
      box.querySelectorAll('[data-preset]').forEach(x => x.setAttribute('aria-pressed', String(x.dataset.preset === id)));
    };
    $b('#agPresets')?.addEventListener('click', e => { const b = e.target.closest('[data-preset]'); if (b) usePreset(b.dataset.preset); });
    $b('#agFolder').addEventListener('input', () => { folderTouched = true; paintShared(); });
    // Say whether the folder is there and which repo it is, once you leave the field.
    $b('#agFolder').addEventListener('change', async () => {
      const v = $b('#agFolder').value.trim();
      const msg = $b('#agFolderMsg');
      if (!v) return;
      try {
        const f = await AR.checkFolder(v);
        if (!f.exists) { msg.innerHTML = `<span class="ai-bad">${esc(f.message)}</span>`; return; }
        msg.innerHTML = f.git ? `A git repo${f.repo ? ` for <b>${esc(f.repo)}</b>` : ''}${f.branch ? `, on ${esc(f.branch)}` : ''}.${repo && f.repo && f.repo.toLowerCase() !== repo.toLowerCase() ? ` <span class="ai-bad">The task’s PR is in ${esc(repo)}.</span>` : ''}` : 'Not a git repo: it works in the folder as it is.';
      } catch (e) { msg.textContent = e.message; }
    });
    $b('[data-m=cancel]').onclick = () => ctx.closeModal();
    $b('#agTask').focus();
    // From the right-click menu: an agent you picked (and the folder to ask for), or a preset.
    const asked = !presets.some(p => p.id === presetId) && shown.find(a => a.id === presetId);
    if (asked) {
      choose(asked);
      const t = r.g.tabs.find(x => x.id === tabFor) || r.g.tabs[0] || {};
      $b('#agTask').value = taskForTab(asked, { url: t.url || t.pendingUrl || '', title: ctx.titleOf(t) });
      const pre = presetOfAgent(asked, page);
      box.querySelectorAll('[data-preset]').forEach(x => x.setAttribute('aria-pressed', String(x.dataset.preset === pre?.id)));
      if (!$b('#agFolder').value) $b('#agFolder').focus();
    }
    else if (presetId && presets.some(p => p.id === presetId)) { usePreset(presetId); if (!$b('#agFolder').value) $b('#agFolder').focus(); }
    $b('[data-m=ok]').onclick = async () => {
      // The helper is reached through native messaging: ask for it inside the click, before any await.
      const native = AI.requestNativeAccess();
      const task = $b('#agTask').value.trim();
      const folder = $b('#agFolder').value.trim();
      if (!task) { ctx.toast('Write what you want the agent to do.'); $b('#agTask').focus(); return; }
      if (!folder) { ctx.toast('Pick the folder it works in.'); $b('#agFolder').focus(); return; }
      const on = k => !!box.querySelector(`[data-ctx="${k}"]`)?.checked;
      const chosen = [...c.prs.filter((_, i) => on(`pr${i}`)), ...c.runs.filter((_, i) => on(`run${i}`)), ...c.others.filter((_, i) => on(`tab${i}`))];
      const pr = chosen.find(x => x.kind === 'pr');
      const btn = $b('[data-m=ok]');
      if (!(await native)) { ctx.toast('Chrome didn’t allow talking to the Claude Code helper. Set it up in Settings › General › Cloud › Claude Code.'); return; }
      btn.disabled = true; btn.textContent = 'Starting…';
      try {
        const item = await itemFor({ id: r.g.id, name: r.name });
        const run = await startOnCard(item, { pr, agent: pick, itemId: item.id, group: r.name, groupId: r.g.id, task, items: chosen, folder, model: $b('#agModel').value, effort: $b('#agEffort').value,
          branch: pr?.head || '', repo, prUrl: pr?.url || '' });
        ctx.closeModal();
        toggled.set(run.id, true);
        ctx.openCard?.(r.g.id);
        ctx.renderBoardIfShown?.();
        ctx.toast(run.cloud ? `${esc(run.name)} started in the cloud from ${esc(run.cloud.branch)}. The card links to its session.` : `${esc(run.name)} is working on ${esc(r.name)}${here.length ? `, alongside ${here.length === 1 ? esc(here[0].name) : `${here.length} other agents`}` : ''}. You’ll get a notification when it’s done or needs you.`);
      } catch (e) {
        btn.disabled = false; btn.textContent = 'Start agent';
        ctx.toast(esc(e.message || String(e)));
      }
    };
  });
}

/* ---------- Settings › Agents ---------- */

export function agentsPanelHtml() {
  return `<h3 class="first">Agents</h3>
    <p class="ai-muted ai-small">Hand a task to an agent from a task’s <b>Delegate</b> button. Each run is a Claude Code session on this computer, through the Claude Code helper (Settings › General › Cloud), with your Claude Code sign-in. In a git repo it works in a worktree of the task’s own, which Claude Code makes, so your folder stays as it is. It keeps going with Chrome closed, and notifies you when it’s done or needs you. A task can have several agents working at once (up to 5 in all). Usage counts toward that Claude account.</p>
    <p class="ai-muted ai-small">An agent can also run in <b>the cloud</b>: a session at claude.ai/code that starts from a branch on GitHub, the card’s or one you pick in its chat. Keep agents that need this computer’s programs, such as a browser, here.</p>
    <div class="ag-list" id="agList"></div>
    <div class="wp-foot"><button class="link ai-small" id="agAdd" type="button">+ Add an agent</button><button class="link ai-small" id="agReset" type="button">Add the starter agents</button></div>
    <p class="ai-muted ai-small">What it may do is enforced with Claude Code’s own permission rules: a guard against mistakes, not a sandbox. For anything else the agent asks you in the chat; what you always allow is under <b>Permissions</b>.</p>`;
}

/** Wire the editor. Returns { collect() → { agents } | { error }, changed() }. */
export function wireAgents(box, saved, { esc, toast }) {
  let list = saved.map(a => ({ ...a }));
  let dirty = false;
  const el = box.querySelector('#agList');
  const add = box.querySelector('#agAdd');
  const radio = (i, a, v) => `<label class="ai-radio"><input type="radio" name="agLevel${i}" data-f="level" value="${v}" ${a.level === v ? 'checked' : ''}><span><b>${LEVELS[v].label}</b><span>${LEVELS[v].sub}</span></span></label>`;
  function render() {
    el.innerHTML = list.length ? list.map((a, i) => `<details class="ag-edit" data-i="${i}" ${a.open ? 'open' : ''}><summary><span class="ag-av" style="background:var(--g-${esc(a.color)})">${esc((a.name || '?').slice(0, 1).toUpperCase())}</span><span class="ag-sum"><b>${esc(a.name || 'New agent')}</b><span>${esc(a.model)} ${inCloud(a) ? ' · in the cloud' : ''} · ${esc(a.folder || 'asks for a folder')} · ${esc(LEVEL_SHORT[a.level])}</span></span></summary>
        <div class="ag-form">
          <div class="ai-grid2"><label class="ai-field"><span>Name</span><input type="text" data-f="name" maxlength="40" value="${esc(a.name)}" placeholder="CI fixer"></label>
          <label class="ai-field"><span>Model</span><input type="text" data-f="model" list="agModels" spellcheck="false" maxlength="80" value="${esc(a.model)}" placeholder="sonnet"></label></div>
          <label class="ai-field"><span>Instructions</span><textarea data-f="instructions" rows="5" maxlength="${MAX_INSTRUCTIONS}" placeholder="What this agent does and how. For example: You fix failing CI on a pull request. Read the failed run, reproduce it, make the smallest fix, run the tests, commit and push.">${esc(a.instructions)}</textarea></label>
          <label class="ai-field"><span>Runs on</span><select data-f="where">${Object.entries(PLACES).map(([v, t]) => `<option value="${v}"${v === (a.where || 'local') ? ' selected' : ''}>${t}</option>`).join('')}</select></label>
          <p class="ai-muted ai-small ag-cloudnote"${inCloud(a) ? '' : ' hidden'}>It gets the repo of its folder from GitHub, without this computer’s files and programs. You read its answers at claude.ai/code. The limits under Stop after don’t apply there, and what it may do is only told to it: with either of the two edit options it pushes its work to a branch. The first time, open Claude Code once in the folder and trust it.</p>
          <div class="ai-grid2"><label class="ai-field"><span>Folder</span><input type="text" data-f="folder" spellcheck="false" maxlength="500" value="${esc(a.folder)}" placeholder="Empty: pick one each time"></label>
          <label class="ai-field"><span>Effort</span><select data-f="effort"><option value="">From Settings › General</option>${CLAUDE_EFFORTS.map(x => `<option value="${x}"${a.effort === x ? ' selected' : ''}>${x}</option>`).join('')}</select></label></div>
          <div class="ai-grid2"><label class="ai-field"><span>Stop after</span><select data-f="minutes">${[...new Set([...MINUTES, a.minutes])].sort((x, y) => x - y).map(m => `<option value="${m}"${m === a.minutes ? ' selected' : ''}>${m >= 60 ? `${m / 60} h` : `${m} min`}</option>`).join('')}</select></label>
          <label class="ai-field"><span>Or this much usage ($, 0 = no limit)</span><input type="number" data-f="usd" min="0" max="1000" step="0.5" value="${a.usd}"></label></div>
          <div class="ai-field"><span>What it may do without asking</span>${['read', 'edit', 'push'].map(v => radio(i, a, v)).join('')}</div>
          <div class="ag-colors" role="radiogroup" aria-label="Color">${COLORS.map(c => `<button type="button" class="ag-color" data-color="${c}" aria-pressed="${a.color === c}" style="background:var(--g-${c})" aria-label="${c}"></button>`).join('')}<span class="grow"></span><button class="link ai-small ai-bad" data-del="${i}" type="button">Remove ${esc(a.name || 'this agent')}</button></div>
        </div></details>`).join('') + `<datalist id="agModels">${MODELS.map(m => `<option value="${m}"></option>`).join('')}</datalist>`
      : '<p class="ai-muted ai-small">No agents yet. Add one, or add the starter agents.</p>';
    add.disabled = list.length >= MAX_AGENTS;
  }
  const rowOf = t => list[+t.closest('.ag-edit')?.dataset.i];
  el.addEventListener('input', e => {
    const a = rowOf(e.target);
    const f = e.target.dataset.f;
    if (!a || !f) return;
    a[f] = f === 'minutes' || f === 'usd' ? +e.target.value : e.target.value;
    dirty = true;
  });
  el.addEventListener('change', e => { const a = rowOf(e.target); if (a && e.target.dataset.f === 'level') { a.level = e.target.value; dirty = true; } if (a && e.target.dataset.f === 'where') e.target.closest('.ag-form').querySelector('.ag-cloudnote').hidden = !inCloud(a); });
  el.addEventListener('toggle', e => { const a = rowOf(e.target); if (a) a.open = e.target.open; }, true);
  el.addEventListener('click', e => {
    const c = e.target.closest('[data-color]');
    if (c) { const a = rowOf(c); a.color = c.dataset.color; dirty = true; render(); return; }
    const d = e.target.closest('[data-del]');
    if (d) { list.splice(+d.dataset.del, 1); dirty = true; render(); }
  });
  add.onclick = () => {
    list.forEach(a => { a.open = false; });
    list.push({ id: '', name: '', instructions: '', model: 'sonnet', effort: '', folder: '', where: 'local', level: 'edit', minutes: 45, usd: 3, color: COLORS[list.length % COLORS.length], open: true });
    dirty = true; render();
    el.querySelector('.ag-edit:last-of-type input')?.focus();
  };
  box.querySelector('#agReset').onclick = () => {
    const names = new Set(list.map(a => a.name.toLowerCase()));
    const more = DEFAULT_AGENTS.filter(a => !names.has(a.name.toLowerCase()));
    if (!more.length) { toast('The starter agents are already here.'); return; }
    list.push(...more.map(a => ({ ...a, effort: '', folder: '' }))); dirty = true; render();
    toast(`Added ${more.map(a => esc(a.name)).join(', ')}. Save to keep them.`);
  };
  render();
  return {
    changed: () => dirty,
    collect() {
      const names = new Set();
      for (const [i, a] of list.entries()) {
        const name = String(a.name || '').trim();
        if (!name) return fail(i, 'Every agent needs a name.');
        if (names.has(name.toLowerCase())) return fail(i, `Two agents are called “${name}”. Give each its own name.`);
        if (!/^[A-Za-z0-9._:\[\]-]{1,80}$/.test(String(a.model || '').trim())) return fail(i, `“${name}” needs a Claude Code model, like sonnet, opus or haiku.`);
        names.add(name.toLowerCase());
      }
      return { agents: list.map(({ open, ...a }) => ({ ...a, name: a.name.trim(), model: a.model.trim(), folder: String(a.folder || '').trim() })) };
    },
  };
  function fail(i, error) {
    box.querySelector('#setTab-agents')?.click();
    const d = el.querySelectorAll('.ag-edit')[i];
    if (d) { d.open = true; d.scrollIntoView({ block: 'center' }); d.querySelector('input')?.focus(); }
    return { error };
  }
}
