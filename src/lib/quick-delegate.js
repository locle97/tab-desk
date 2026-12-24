// Quick delegate: one click on a tab's right-click menu in Tab Desk (Delegate this tab to ›) hands it to an agent
// with a preset task, e.g. "Babysit this PR" on a GitHub pull request or "Fix this failed run" on an
// Actions run. Which presets a page gets, which agent each uses, and the task it writes. Pure: no
// chrome.* here, so it can be unit tested in Node. The menu is in ../agents-ui.js, starting the run in quick-run.js.

import { parsePrUrl } from './pr.js';
import { parseActionsUrl } from './run.js';
import { cleanAgent, DEFAULT_AGENTS } from './agents.js';

/** The GitHub page an address shows, for presets: { kind: 'pr', repo, number, url } | { kind: 'run', repo, run, url } | null. */
export function pageOf(url) {
  const pr = parsePrUrl(url);
  if (pr) return { kind: 'pr', repo: pr.repo, number: pr.number, url: pr.url };
  const run = parseActionsUrl(url);
  if (run?.kind === 'run') return { kind: 'run', repo: run.repo, run: run.run, url: run.url };
  return null;
}

/**
 * The presets. on: the pages it shows on. agent: the starter agent it uses (your own agent with that id
 * or name when you have one). task(page): what you want done this time.
 */
export const PRESETS = [
  { id: 'babysit', title: 'Babysit this PR', on: ['pr'], agent: 'pr-babysitter',
    task: p => `Babysit pull request #${p.number} in ${p.repo} until it’s ready to merge. Watch its checks and its review comments. When a check fails because of the pull request, fix it and push; when a reviewer asks for a change, make it and push, or reply on the thread if you disagree. While checks run, wait for them (gh pr checks ${p.number} --watch) instead of guessing. Stop when every check passes and no review thread is unresolved, or as soon as something needs me.` },
  { id: 'ci', title: 'Fix the failing checks', on: ['pr', 'run'], agent: 'ci-fixer',
    task: p => (p.kind === 'pr'
      ? `Fix the failing checks on pull request #${p.number} in ${p.repo} and push to its branch.`
      : `Fix the failure in GitHub Actions run ${p.run} in ${p.repo} and push to the branch it ran on (not main or master).`) },
  { id: 'review', title: 'Answer the review comments', on: ['pr'], agent: 'review-answerer',
    task: p => `Answer the unresolved review comments on pull request #${p.number} in ${p.repo}.` },
  { id: 'why', title: 'Find out why it failed', on: ['pr', 'run'], agent: 'investigator',
    task: p => (p.kind === 'pr'
      ? `Find out why the checks on pull request #${p.number} in ${p.repo} fail. Don’t change anything.`
      : `Find out why GitHub Actions run ${p.run} in ${p.repo} failed. Don’t change anything.`) },
];
export const presetById = id => PRESETS.find(p => p.id === id) || null;

/** The presets for an address, in menu order. */
export const presetsFor = url => { const p = pageOf(url); return p ? PRESETS.filter(x => x.on.includes(p.kind)) : []; };

/** The agent a preset uses: yours with that id or name, else the starter agent itself. */
export function agentFor(preset, agents) {
  const def = DEFAULT_AGENTS.find(a => a.id === preset.agent);
  const mine = (agents || []).find(a => a.id === preset.agent) || (def && (agents || []).find(a => a.name.toLowerCase() === def.name.toLowerCase()));
  return mine || (def ? cleanAgent(def) : null);
}

/** The context item the agent gets for the page (same shape as the Delegate sheet's). */
export function itemOf(page, { head = '', base = '', title = '', branch = '' } = {}) {
  if (page.kind === 'pr') return { kind: 'pr', repo: page.repo, number: page.number, url: page.url, head, base, title };
  return { kind: 'run', repo: page.repo, run: page.run, url: page.url, branch };
}

/** The name of a new group for a tab that isn't in one: "#139 Retry payment webhooks", "Run 88231 · CI". */
export function groupTitleFor(page, { title = '', tabTitle = '' } = {}) {
  const t = String(title || '').trim();
  const raw = page.kind === 'pr' ? `#${page.number}${t ? ` ${t}` : ''}` : `Run ${page.run}${t ? ` · ${t}` : ''}`;
  const out = raw.length > 50 ? `${raw.slice(0, 49).trim()}…` : raw;
  return out || String(tabTitle || 'Agent task').slice(0, 50);
}

/** The preset an agent does on this page without being told: its starter preset when the page fits, else none. */
export function presetOfAgent(agent, page) {
  if (!agent || !page) return null;
  const starter = DEFAULT_AGENTS.find(a => a.id === agent.id || a.name.toLowerCase() === String(agent.name || '').toLowerCase());
  return (starter && PRESETS.find(p => p.agent === starter.id && p.on.includes(page.kind))) || null;
}

/**
 * The task for an agent you pick for a tab, with no task written: its preset when the page fits it,
 * else "do your job on this tab". The tab's address and title go along as context (see itemOf / tabItem).
 */
export function taskForTab(agent, tab) {
  const page = pageOf(tab?.url);
  const preset = presetOfAgent(agent, page);
  if (preset) return preset.task(page);
  const title = String(tab?.title || '').trim();
  const what = page?.kind === 'pr' ? `pull request #${page.number} in ${page.repo}` : page?.kind === 'run' ? `GitHub Actions run ${page.run} in ${page.repo}` : `the page ${title ? `“${title}” ` : ''}(${tab?.url || ''})`;
  return `Do what your instructions say for ${what}. Look it up yourself; the person didn’t write a task for this run.`;
}

/** The context item for a tab that isn't a PR or run page. */
export const tabItem = tab => ({ kind: 'tab', title: String(tab?.title || '').slice(0, 200), url: String(tab?.url || '') });
