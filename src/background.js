// The toolbar icon opens the Tab Desk side panel. The full Tab Desk page opens from the panel's
// "Full dashboard" button, the icon's right-click menu or a shortcut, reusing an existing Tab Desk
// tab when there is one.

import { getTabStrip, groupsToCollapse } from './lib/tab-strip.js';
import { runCheck, stopWatchersForTab, idOfAlarm, ensureAlarms, openWatched, buttonOf, idOfNotification, resumeWatcher, loadLastEvery, startWatcher, viewedTab } from './lib/watch.js';
import { PAGE_ORIGINS } from './lib/ai.js';
import { pickElement } from './lib/picker.js';
import { cleanPick } from './lib/ai-core.js';
import { UNTITLED } from './lib/model.js';
import { ALARM as AGENT_ALARM, refreshRuns, runOfNotification, listRuns, loadAgents, addAssistant, ensureAlarm as ensureAgentAlarm } from './lib/agent-runs.js';
import { LIVE as AGENT_LIVE, AGENTS_KEY } from './lib/agents.js';
import { delegateFromMenu, menuItems } from './lib/quick-run.js';
import { pump, groupRenamed, PUMP_KEYS } from './lib/work-run.js';
import './lib/chat-run.js'; // sends the chats' messages in the same pump
import { CHATS_KEY, OLD_KEY } from './lib/chat.js';
import { chatFromMenu } from './lib/chat-menu.js';
import { updateBadge, openNextNeedsYou, BADGE_KEYS } from './lib/badge.js';

const PAGE = chrome.runtime.getURL('dashboard.html');

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(e => console.error(e));

/**
 * Open or focus the full page. `view` is a hash like "group=12", "inbox" or "workspaces" (see
 * viewFromHash in dashboard.js); `windowId` is where a new Tab Desk tab goes.
 */
async function openDashboard({ palette = false, view = '', windowId } = {}) {
  const tabs = await chrome.tabs.query({});
  const existing = tabs.find(t => (t.url || t.pendingUrl || '').startsWith(PAGE));
  if (existing) {
    await chrome.tabs.update(existing.id, { active: true });
    await chrome.windows.update(existing.windowId, { focused: true });
    if (palette) chrome.runtime.sendMessage({ type: 'open-palette' }).catch(() => {});
    else if (view) chrome.runtime.sendMessage({ type: 'show-view', view }).catch(() => {});
    return;
  }
  const hash = palette ? 'palette' : view;
  await chrome.tabs.create({ url: PAGE + (hash ? `#${hash}` : ''), ...(windowId != null && { windowId }) });
}

// Right-click menus: "Open full dashboard" on the toolbar icon; "Chat about this page" (or the words you
// marked), which opens its card's chat in the side panel (lib/chat-menu.js); "Watch this tab" on any page: pick a
// part to watch, any change on the page, or the page starting to say your selected words (all with no AI),
// and More options… for the full Watch sheet; and "Delegate this tab to" › your agents (lib/quick-run.js).
const PAGE_CONTEXTS = ['page', 'frame', 'selection', 'link', 'image'];
let menuChain = Promise.resolve();
function buildMenus() {
  menuChain = menuChain.then(async () => {
    await chrome.contextMenus.removeAll();
    const add = o => chrome.contextMenus.create(o, () => void chrome.runtime.lastError);
    add({ id: 'open-dashboard', title: 'Open full dashboard', contexts: ['action'] });
    add({ id: 'open-next-needs-you', title: 'Open next thing that needs me', contexts: ['action'] });
    add({ id: 'chat:page', title: 'Chat about this page', contexts: PAGE_CONTEXTS.filter(c => c !== 'selection') });
    add({ id: 'chat:words', title: 'Chat about “%s”', contexts: ['selection'] });
    add({ id: 'watch', title: 'Watch this tab', contexts: PAGE_CONTEXTS });
    add({ id: 'watch:pick', parentId: 'watch', title: 'Pick a part to watch…', contexts: PAGE_CONTEXTS });
    add({ id: 'watch:page', parentId: 'watch', title: 'Any change on the page', contexts: PAGE_CONTEXTS });
    add({ id: 'watch:sel', parentId: 'watch', title: 'When the page says “%s”', contexts: ['selection'] });
    add({ id: 'watch:sep', parentId: 'watch', type: 'separator', contexts: PAGE_CONTEXTS });
    add({ id: 'watch:more', parentId: 'watch', title: 'More options…', contexts: PAGE_CONTEXTS });
    // Delegate this tab to › your agents (one click starts it on the tab, no task to write), then Write a task….
    // On the page and on the toolbar icon: Chrome doesn't let extensions add to the tab strip's own menu.
    const DELEGATE_CONTEXTS = [...PAGE_CONTEXTS, 'action'];
    add({ id: 'delegate', title: 'Delegate this tab to', contexts: DELEGATE_CONTEXTS });
    for (const m of menuItems(await loadAgents().catch(() => []))) add({ ...m, parentId: 'delegate', contexts: DELEGATE_CONTEXTS });
  }).catch(e => console.error('Menus failed', e));
  return menuChain;
}
chrome.runtime.onInstalled.addListener(() => { buildMenus(); });
chrome.runtime.onStartup.addListener(() => { buildMenus(); });
// The delegate menu lists your agents: build it again when they change.
chrome.storage.onChanged.addListener((ch, area) => { if (area === 'local' && ch[AGENTS_KEY]) buildMenus(); });

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'open-dashboard') openDashboard({ windowId: tab?.windowId });
  else if (info.menuItemId === 'open-next-needs-you') nextNeedsYouNow();
  // Chrome opens the side panel only right inside the click, so this comes before anything that waits.
  else if (String(info.menuItemId).startsWith('chat:')) chatFromMenu(info, tab).catch(e => { console.error('Chat from the menu failed', e); note('Couldn’t open the chat', e?.message || String(e)); });
  else if (String(info.menuItemId).startsWith('watch:')) watchFromMenu(info, tab).catch(e => console.error('Watch from the menu failed', e));
  else if (String(info.menuItemId).startsWith('delegate:')) {
    delegateFromMenu(String(info.menuItemId).slice(9), tab, { note, openDashboard }).catch(e => { console.error('Delegate from the menu failed', e); note('Couldn’t start the agent', e?.message || String(e)); });
  }
});

/** Open the card that has waited longest on you, or say nothing is waiting. */
function nextNeedsYouNow() {
  return openNextNeedsYou({ open: view => openDashboard({ view }), say: note })
    .catch(e => { console.error('Next needs you failed', e); note('Couldn’t open the next card', e?.message || String(e)); });
}

/** A short Chrome notification from the right-click watch (no buttons). */
function note(title, message) {
  chrome.notifications.create(`watchmenu:${Date.now()}`, { type: 'basic', iconUrl: chrome.runtime.getURL('icons/icon128.png'), title, message, priority: 0 }, () => void chrome.runtime.lastError);
}

/** The task a right-clicked tab is watched as part of, and how often to check. */
async function menuTarget(tab) {
  // A tab in a group is watched as part of that task (its row on the board shows the watcher).
  const g = tab.groupId != null && tab.groupId >= 0 ? await chrome.tabGroups.get(tab.groupId).catch(() => null) : null;
  const group = g ? (g.title || UNTITLED) : (tab.title || tab.url || 'This tab').slice(0, 80);
  // Checks as often as you last picked in the Watch sheet (1 minute until you pick one).
  const every = await loadLastEvery().catch(() => 60);
  return { group, groupId: g?.id ?? null, url: tab.url || tab.pendingUrl || '', every };
}

/**
 * Start a watcher on the right-clicked tab without opening Tab Desk: a part you pick now (or the whole
 * page from the picker), any change on the page (or in the part saved on your page rule for pages like
 * it), or the page starting to say the selected words. No AI.
 */
async function watchFromMenu(info, tab) {
  if (!tab?.id || tab.id < 0) return;
  const which = String(info.menuItemId).slice(6);
  if (which === 'more') return openDashboard({ view: `watch=${tab.id}`, windowId: tab.windowId });
  // Ask for page access inside the click, before any await (already granted: no prompt).
  const perm = chrome.permissions.request({ origins: PAGE_ORIGINS }).catch(() => false);
  if (!(await perm)) return note('Watching needs page access', 'Tab Desk reads the page to see when it changes. Allow page access to watch it.');
  let pick = null, match = '';
  if (which === 'pick') {
    let got = null;
    try { got = await pickElement(tab); } catch { return note('Can’t pick on this page', 'Chrome keeps some pages closed to extensions.'); }
    if (!got) return; // You pressed Esc.
    if (!got.whole) {
      pick = cleanPick(got);
      if (!pick) return note('Couldn’t watch that part', 'Tab Desk couldn’t make a way to find it again. Try the part around it (↑).');
    }
  }
  if (which === 'sel') { match = String(info.selectionText || '').trim(); if (!match) return; }
  const { group, groupId, url, every } = await menuTarget(tab);
  const w = await startWatcher({ pick, match, group, groupId, tabId: tab.id, url, every, notify: true });
  note(`Watching ${group}`, `${w.guide}. You’ll get a notification when it ${match ? 'says it' : 'changes'}, then it stops.`);
}

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === 'open-dashboard') openDashboard({ windowId: tab?.windowId });
  if (command === 'open-next-needs-you') nextNeedsYouNow();
  if (command === 'open-palette') openDashboard({ palette: true, windowId: tab?.windowId });
});

// From the side panel.
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg?.type !== 'open-dashboard') return;
  openDashboard({ view: msg.view || '', windowId: msg.windowId }).then(() => reply(true), e => reply(String(e)));
  return true;
});

// Optional: when you switch to a tab in a group, collapse the other groups in that window's tab
// strip (Settings → General → Tab strip). Off by default.

async function collapseOtherGroups({ tabId, windowId }) {
  if (!(await getTabStrip()).collapseOthers) return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab || tab.groupId === -1) return;
  const ids = groupsToCollapse(await chrome.tabGroups.query({ windowId }), tab.groupId, windowId);
  for (const id of ids) {
    try {
      await chrome.tabGroups.update(id, { collapsed: true });
    } catch {
      // Chrome refuses edits while a tab is being dragged; try once more shortly after.
      setTimeout(() => chrome.tabGroups.update(id, { collapsed: true }).catch(() => {}), 300);
    }
  }
}
chrome.tabs.onActivated.addListener(info => { collapseOtherGroups(info).catch(e => console.error(e)); });

// Watchers (lib/watch.js): a Chrome alarm per running watcher wakes this worker for each check (no AI).

chrome.alarms.onAlarm.addListener(async alarm => {
  // Agents (lib/agent-runs.js): ask the helper how the working runs are going; notify when one settles.
  if (alarm.name === AGENT_ALARM) { await refreshRuns().catch(e => console.error('Agent check failed', e)); await runPump(); return; }
  const id = idOfAlarm(alarm.name);
  if (!id) return;
  await runCheck(id).catch(e => console.error('Watch check failed', e));
});
// Looking at a tab that changed clears its mark, however you got there (Tab Desk, the tab strip, a notification).
chrome.tabs.onActivated.addListener(({ tabId }) => { viewedTab({ tabId }).catch(e => console.error(e)); });
chrome.windows.onFocusChanged.addListener(windowId => { viewedTab({ windowId }).catch(e => console.error(e)); });
// A watcher watches one tab: closing that tab stops it.
chrome.tabs.onRemoved.addListener((tabId, info) => { stopWatchersForTab(tabId, info).catch(e => console.error(e)); });
chrome.runtime.onStartup.addListener(() => { ensureAlarms().catch(e => console.error(e)); });
// A run may have kept working while Chrome was closed: check on it again.
const agentsOnStart = () => listRuns().then(l => l.some(r => AGENT_LIVE.has(r.status)) && ensureAgentAlarm()).catch(() => {});
chrome.runtime.onStartup.addListener(agentsOnStart);
chrome.runtime.onInstalled.addListener(agentsOnStart);
chrome.runtime.onInstalled.addListener(() => { ensureAlarms().catch(e => console.error(e)); });
const openAgentRun = id => openDashboard({ view: `agent=${runOfNotification(id)}` }).catch(() => {});
chrome.notifications.onClicked.addListener(id => {
  if (id.startsWith('watch:')) openWatched(id).catch(() => {});
  if (id.startsWith('agent:')) openAgentRun(id);
  chrome.notifications.clear(id);
});
chrome.notifications.onButtonClicked.addListener((id, index) => {
  if (id.startsWith('agent:')) openAgentRun(id);
  if (id.startsWith('watch:')) {
    if (buttonOf(id, index) === 'resume') resumeWatcher(idOfNotification(id)).catch(e => console.error(e));
    else openWatched(id).catch(() => {});
  }
  chrome.notifications.clear(id);
});

// Work items (lib/work-run.js): this page alone sends the chat messages that wait, whenever a card, a run or an agent changes.
const runPump = () => pump().catch(e => console.error('The chat queue failed', e));
chrome.storage.onChanged.addListener((ch, area) => { if (area === 'local' && [...PUMP_KEYS, CHATS_KEY, OLD_KEY].some(k => ch[k])) runPump(); });
chrome.tabGroups.onUpdated.addListener(g => { groupRenamed(g).catch(e => console.error('Renaming a work item failed', e)).then(runPump); });
chrome.tabGroups.onCreated.addListener(runPump);
addAssistant().catch(e => console.error('Adding the Assistant failed', e));
runPump();

// Toolbar badge: cards that need you. Set at startup and whenever stored watchers or agent runs change,
// so answering an agent or opening a changed card lowers it without reloading the extension.
let badgeTimer = null;
const runBadge = () => updateBadge().catch(e => console.error('Badge failed', e));
const refreshBadge = () => { clearTimeout(badgeTimer); badgeTimer = setTimeout(runBadge, 200); }; // one short debounce for event bursts
chrome.storage.onChanged.addListener((ch, area) => { if (area === 'local' && BADGE_KEYS.some(k => ch[k])) refreshBadge(); });
// Tabs and tab groups decide which card a PR tab belongs to (and its failure favicon).
chrome.tabs.onCreated.addListener(refreshBadge);
chrome.tabs.onUpdated.addListener((id, info) => { if ('favIconUrl' in info || 'url' in info || 'groupId' in info) refreshBadge(); });
chrome.tabs.onRemoved.addListener(refreshBadge);
chrome.tabGroups.onCreated.addListener(refreshBadge);
chrome.tabGroups.onUpdated.addListener(refreshBadge);
chrome.tabGroups.onRemoved.addListener(refreshBadge);
chrome.runtime.onStartup.addListener(runBadge);
chrome.runtime.onInstalled.addListener(runBadge);
runBadge();
