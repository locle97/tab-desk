// The toolbar icon opens the Tab Desk side panel. The full Tab Desk page opens from the panel's
// "Full dashboard" button, the icon's right-click menu or a shortcut, reusing an existing Tab Desk
// tab when there is one.

import { getTabStrip, groupsToCollapse } from './lib/tab-strip.js';
import {
  ALERTS_KEY, ASSISTANT_SETTINGS_KEY, DEFAULT_ASSISTANT_SETTINGS, diffInsights, mergeAlerts, resolveAlert, wakeSnoozed,
  badgeText, notificationFor, insightKey,
} from './lib/assistant-core.js';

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

// Assistants: every open tab group is an assistant that watches its tabs. When a page that sits
// in a group gets a new summary or status (written by the side panel or the full page), turn the
// change into an alert in the Inbox, update the toolbar badge, and show a Chrome notification for
// things that need you. The background is the only writer of the alert list, so the panel and the
// full page never race over it: they send 'assistant-alert' messages instead.


const INSIGHTS_KEY = 'aiTabInsights';
let alertChain = Promise.resolve();
/** Run one change to the saved alert list at a time. fn(list) → { list, notify? }. */
function editAlerts(fn) {
  alertChain = alertChain.then(async () => {
    const { [ALERTS_KEY]: list = [] } = await chrome.storage.local.get(ALERTS_KEY);
    const r = await fn(list);
    if (!r || r.list === list) return;
    await chrome.storage.local.set({ [ALERTS_KEY]: r.list });
    await paintBadge(r.list);
    if (r.notify?.length) await notify(r.notify);
  }).catch(e => console.error('Assistant alerts', e));
  return alertChain;
}

async function assistantSettings() {
  const { [ASSISTANT_SETTINGS_KEY]: s } = await chrome.storage.local.get(ASSISTANT_SETTINGS_KEY);
  return { ...DEFAULT_ASSISTANT_SETTINGS, ...(s || {}) };
}

async function paintBadge(list) {
  const text = badgeText(list);
  await chrome.action.setBadgeText({ text });
  if (text) await chrome.action.setBadgeBackgroundColor({ color: '#d93025' });
  await chrome.action.setTitle({ title: text ? `Tab Desk: ${text} need${text === '1' ? 's' : ''} you` : 'Open the Tab Desk side panel' });
}

async function notify(alerts) {
  if (!chrome.notifications || !(await assistantSettings()).notify) return;
  for (const a of alerts.filter(x => x.kind === 'action')) {
    const n = notificationFor(a);
    chrome.notifications.create(`tabdesk:${a.id}`, {
      type: 'basic', iconUrl: 'icons/icon128.png', title: n.title, message: n.message, contextMessage: n.contextMessage,
      buttons: [{ title: 'Review' }, { title: 'Snooze 1 h' }], priority: 1,
    }, () => void chrome.runtime.lastError);
  }
}

/** Open tabs by saved-insight key, with their group's name and color. */
async function tabsByKey() {
  const [tabs, groups] = await Promise.all([chrome.tabs.query({}), chrome.tabGroups.query({})]);
  const gs = new Map(groups.map(g => [g.id, g]));
  const map = new Map();
  for (const t of tabs) {
    const k = insightKey(t.url || t.pendingUrl || '');
    const g = gs.get(t.groupId);
    if (!map.has(k)) map.set(k, []);
    map.get(k).push({ id: t.id, title: t.title, groupName: g ? (g.title || 'Untitled group') : null, groupColor: g?.color });
  }
  return map;
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  if (INSIGHTS_KEY in changes) {
    const { oldValue, newValue } = changes[INSIGHTS_KEY];
    if (!newValue) return;
    editAlerts(async list => {
      const tabs = await tabsByKey();
      const added = diffInsights(oldValue || {}, newValue, k => tabs.get(k) || []);
      const next = mergeAlerts(list, added, { newMap: newValue });
      return JSON.stringify(next) === JSON.stringify(list) ? null : { list: next, notify: added };
    });
  }
  if (ALERTS_KEY in changes && !changes[ALERTS_KEY].newValue) paintBadge([]);
});

// From the side panel and the full page: Review, Snooze, Dismiss.
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg?.type !== 'assistant-alert') return;
  handleAlert(msg.id, msg.how).then(() => reply(true), e => reply(String(e)));
  return true;
});

async function handleAlert(id, how) {
  let target = null;
  await editAlerts(list => {
    target = list.find(x => x.id === id) || null;
    return target ? { list: resolveAlert(list, id, how) } : null;
  });
  chrome.notifications?.clear(`tabdesk:${id}`);
  if (how === 'reviewed' && target) await openAlertTab(target);
}

/** Switch to the alert's tab; if it was closed, find the page by address or open it again. */
async function openAlertTab(a) {
  let tab = await chrome.tabs.get(a.tabId).catch(() => null);
  if (!tab || insightKey(tab.url || '') !== a.url) tab = (await chrome.tabs.query({})).find(t => insightKey(t.url || '') === a.url) || null;
  if (!tab) tab = await chrome.tabs.create({ url: a.url });
  await chrome.tabs.update(tab.id, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
}

chrome.notifications?.onClicked.addListener(nid => { if (nid.startsWith('tabdesk:')) handleAlert(nid.slice(8), 'reviewed'); });
chrome.notifications?.onButtonClicked.addListener((nid, i) => { if (nid.startsWith('tabdesk:')) handleAlert(nid.slice(8), i === 0 ? 'reviewed' : 'snoozed'); });

// Snoozed alerts come back after an hour; an alarm wakes the worker to check.
chrome.alarms?.create('assistant-snooze', { periodInMinutes: 5 });
chrome.alarms?.onAlarm.addListener(al => {
  if (al.name !== 'assistant-snooze') return;
  editAlerts(list => { const r = wakeSnoozed(list); return r.woke.length ? { list: r.list, notify: r.woke } : null; });
});
chrome.runtime.onStartup.addListener(() => editAlerts(list => { paintBadge(list); return null; }));
editAlerts(list => { paintBadge(list); return null; });
