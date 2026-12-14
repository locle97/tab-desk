// Quick delegate from a page's right-click menu (Delegate to an agent ›): start a preset task
// (lib/quick-delegate.js) on the right-clicked tab without opening Tab Desk. The run works in its own
// git worktree, from the pull request's (or run's) branch, in the folder you last used for that repo.
// With no folder known yet, the Delegate sheet opens with the preset filled in instead.

import * as AI from './ai.js';
import { startRun, loadAgents, loadFolders } from './agent-runs.js';
import { PRESETS, presetById, pageOf, agentFor, itemOf, groupTitleFor } from './quick-delegate.js';
import { prKey, summarizePr } from './pr.js';
import { summarizeRun } from './run.js';
import { UNTITLED } from './model.js';

const PR_PAGES = ['https://github.com/*/*/pull/*'];
const RUN_PAGES = ['https://github.com/*/*/actions/runs/*'];

/** The submenu: presets on the pages they fit, then More options… everywhere. */
export const QUICK_MENU = [
  ...PRESETS.map(p => ({ id: `delegate:${p.id}`, title: p.title, documentUrlPatterns: [...(p.on.includes('pr') ? PR_PAGES : []), ...(p.on.includes('run') ? RUN_PAGES : [])] })),
  { id: 'delegate:sep', type: 'separator', documentUrlPatterns: [...PR_PAGES, ...RUN_PAGES] },
  { id: 'delegate:more', title: 'Write a task…' },
];

const MAIN = /^(main|master)$/;

/** Branch, base and title of the page's PR or run: from the PR badge cache, else read with gh (best effort). */
async function detailsOf(page) {
  if (page.kind === 'pr') {
    const cached = (await chrome.storage.local.get('prBadges').catch(() => ({}))).prBadges?.[prKey(page.repo, page.number)]?.data;
    if (cached?.head) return { head: cached.head, base: cached.base || '', title: cached.title || '' };
    try { const d = summarizePr(await AI.readPrBadge(page.repo, page.number)); return { head: d?.head || '', base: d?.base || '', title: d?.title || '' }; } catch { return {}; }
  }
  try { const d = summarizeRun(await AI.readRunBadge({ kind: 'run', repo: page.repo, run: page.run })); return { branch: d?.branch || '', title: d?.name || '' }; } catch { return {}; }
}

/** The task (tab group) the tab belongs to; a tab outside any group gets a group of its own, named after the page. */
async function groupOf(tab, page, details) {
  if (tab.groupId != null && tab.groupId >= 0) {
    const g = await chrome.tabGroups.get(tab.groupId).catch(() => null);
    if (g) return { name: g.title || UNTITLED, id: g.id, made: false };
  }
  const id = await chrome.tabs.group({ tabIds: [tab.id] });
  const name = page ? groupTitleFor(page, { title: details.title, tabTitle: tab.title }) : String(tab.title || 'Agent task').slice(0, 50);
  await chrome.tabGroups.update(id, { title: name, color: 'purple' });
  return { name, id, made: true };
}

/**
 * Run a menu item. which: a preset id, or 'more' for the Delegate sheet. h: { note(title, msg), openDashboard(o) }.
 */
export async function delegateFromMenu(which, tab, h) {
  if (!tab?.id || tab.id < 0) return;
  // The helper is reached through native messaging: ask for it inside the click, before any await.
  const native = AI.requestNativeAccess();
  const page = pageOf(tab.url || tab.pendingUrl);
  const preset = presetById(which);
  if (!preset || !page || !preset.on.includes(page.kind)) {
    await groupOf(tab, page, {});
    return h.openDashboard({ view: `delegate=${tab.id}`, windowId: tab.windowId });
  }
  const agent = agentFor(preset, await loadAgents());
  const folder = (await loadFolders())[page.repo] || agent?.folder || '';
  const details = await detailsOf(page);
  const g = await groupOf(tab, page, details);
  // No folder for this repo yet: the sheet, with the preset filled in, asks for it once.
  if (!agent || !folder) return h.openDashboard({ view: `delegate=${tab.id}:${preset.id}`, windowId: tab.windowId });
  if (!(await native)) return h.note('Agents need the Claude Code helper', 'Chrome didn’t allow talking to it. Set it up in Tab Desk › Settings › General › Cloud › Claude Code.');
  const branch = page.kind === 'pr' ? details.head : details.branch;
  const run = await startRun({
    agent, group: g.name, groupId: g.id, task: preset.task(page), items: [itemOf(page, details)], folder,
    worktree: true, branch: branch && !MAIN.test(branch) ? branch : '', repo: page.repo, prUrl: page.kind === 'pr' ? page.url : '',
  });
  chrome.notifications.create(`agent:${run.id}:start`, {
    type: 'basic', iconUrl: chrome.runtime.getURL('icons/icon128.png'), priority: 0,
    title: `${run.name} started on ${g.name}`,
    message: `${g.made ? 'Put in a new tab group for it. ' : ''}It works in its own copy of ${folder}${branch ? `, from ${branch}` : ''}. You’ll get a notification when it’s done or needs you.`,
    buttons: [{ title: 'Follow it' }],
  }, () => void chrome.runtime.lastError);
  return run;
}
