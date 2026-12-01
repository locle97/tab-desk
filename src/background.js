// The toolbar icon opens the Tab Desk side panel. The full Tab Desk page opens from the panel's
// "Full dashboard" button, the icon's right-click menu or a shortcut, reusing an existing Tab Desk
// tab when there is one.

import { getTabStrip, groupsToCollapse } from './lib/tab-strip.js';
import { runCheck, idOfAlarm, ensureAlarms, openWatched, buttonOf, idOfNotification, resumeWatcher } from './lib/watch.js';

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

chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({ id: 'open-dashboard', title: 'Open full dashboard', contexts: ['action'] }, () => void chrome.runtime.lastError);
});
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'open-dashboard') openDashboard({ windowId: tab?.windowId });
});

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === 'open-dashboard') openDashboard({ windowId: tab?.windowId });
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

// Watchers (lib/watch.js): a Chrome alarm per running watcher wakes this worker for each check. When the
// on-device model is the engine and can't run here, an open Tab Desk page runs the check instead.

chrome.alarms.onAlarm.addListener(async alarm => {
  const id = idOfAlarm(alarm.name);
  if (!id) return;
  try {
    await runCheck(id);
  } catch (e) {
    if (e?.code !== 'no-local') { console.error('Watch check failed', e); return; }
    chrome.runtime.sendMessage({ type: 'watch-run', id }).catch(() => {});
  }
});
chrome.runtime.onStartup.addListener(() => { ensureAlarms().catch(e => console.error(e)); });
chrome.runtime.onInstalled.addListener(() => { ensureAlarms().catch(e => console.error(e)); });
chrome.notifications.onClicked.addListener(id => { if (id.startsWith('watch:')) openWatched(id).catch(() => {}); chrome.notifications.clear(id); });
chrome.notifications.onButtonClicked.addListener((id, index) => {
  if (id.startsWith('watch:')) {
    if (buttonOf(id, index) === 'resume') resumeWatcher(idOfNotification(id)).catch(e => console.error(e));
    else openWatched(id).catch(() => {});
  }
  chrome.notifications.clear(id);
});
