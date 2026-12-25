// Delegate a tab to an agent in one click: right-click a tab in Tab Desk
// › Delegate this tab to › one of your agents. No task to write: the agent gets the tab's address and
// title (and, on a GitHub pull request or Actions run, its repo and branch) and does its own job on it;
// a starter agent on a page it fits does its preset (lib/quick-delegate.js), e.g. PR babysitter babysits
// the PR. It works in the card's worktree, made from the folder you last used for that repo (or the agent's own folder). With no
// folder known yet, the Delegate sheet opens with that agent picked instead.

import * as AI from './ai.js';
import { loadAgents, loadFolders, listRuns } from './agent-runs.js';
import { LIVE, MAX_RUNNING, inCloud } from './agents.js';
import { itemFor, startOnCard } from './work-run.js';
import { say } from './chat-run.js';
import { pageOf, itemOf, tabItem, taskForTab, groupTitleFor } from './quick-delegate.js';
import { prKey, summarizePr } from './pr.js';
import { summarizeRun } from './run.js';
import { UNTITLED } from './model.js';

const MAIN = /^(main|master)$/;

/** Branch, base and title of the page's PR or run: from the PR badge cache, else read with gh (best effort). */
async function detailsOf(page) {
  if (page.kind === 'pr') {
    const cached = (await chrome.storage.local.get('prBadges').catch(() => ({}))).prBadges?.[prKey(page.repo, page.number)]?.data;
    if (cached?.head) return { head: cached.head, base: cached.base || '', title: cached.title || '', state: cached.state || '' };
    try { const d = summarizePr(await AI.readPrBadge(page.repo, page.number)); return { head: d?.head || '', base: d?.base || '', title: d?.title || '', state: d?.state || '' }; } catch { return {}; }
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

/** Put a tab outside any group in a group of its own, named after its page (agent runs live on tasks). */
export const ensureGroup = tab => groupOf(tab, pageOf(tab.url || tab.pendingUrl), {});

/**
 * Start `agentId` on the tab with no task written. Returns { run, group, folder, branch } once it started,
 * { queued: agent name, group } when every slot is taken (it starts by itself later),
 * or { sheet: true } when the Delegate sheet must ask (no folder known, or the agent is gone). Throws with a plain message. Call it inside the click: it asks Chrome for the helper first.
 */
export async function delegateTabTo(tab, agentId) {
  // The helper is reached through native messaging: ask for it inside the click, before any await.
  const native = AI.requestNativeAccess();
  const url = tab.url || tab.pendingUrl || '';
  const page = pageOf(url);
  const agent = (await loadAgents()).find(a => a.id === agentId);
  const details = page ? await detailsOf(page) : {};
  const g = await groupOf(tab, page, details);
  const folder = (page && (await loadFolders())[page.repo]) || agent?.folder || '';
  if (!agent || !folder) return { sheet: true };
  if (!(await native)) throw new Error('Chrome didn’t allow talking to the Claude Code helper. Set it up in Tab Desk › Settings › General › Cloud › Claude Code.');
  const branch = page?.kind === 'pr' ? details.head : page?.kind === 'run' ? details.branch : '';
  const task = taskForTab(agent, { url, title: tab.title });
  const busy = !inCloud(agent) && (await listRuns()).filter(r => LIVE.has(r.status)).length >= MAX_RUNNING;
  if (busy) {
    // It waits its turn as a message in the card's chat.
    await say({ id: g.id, name: g.name }, { text: task, agent, edit: agent.level !== 'read' });
    return { queued: agent.name, group: g, folder, branch };
  }
  const item = await itemFor({ id: g.id, name: g.name });
  const run = await startOnCard(item, {
    pr: page?.kind === 'pr' ? { repo: page.repo, number: page.number, state: details.state } : null, agent, itemId: item.id, group: g.name, groupId: g.id, task, items: [page ? itemOf(page, details) : tabItem({ url, title: tab.title })], folder,
    branch: branch && !MAIN.test(branch) ? branch : '', repo: page?.repo || '', prUrl: page?.kind === 'pr' ? page.url : '',
  });
  return { run, group: g, folder, branch };
}
