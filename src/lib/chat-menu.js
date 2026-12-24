// "Chat about this page" in a page's right-click menu (or "Chat about “…”" with words marked): opens the side
// panel on the chat of the tab's card, with the page and the words put in the message. A tab without a group
// gets one, named after its page. The panel picks the request up from session storage (chatFromMenu, dashboard.js).

import { ensureGroup } from './quick-run.js';
import { CHAT_OPEN_KEY } from './chat.js';

/** Call it right inside the click: Chrome opens the side panel only then. */
export async function chatFromMenu(info, tab) {
  if (!tab?.id || tab.id < 0) return;
  const opened = chrome.sidePanel.open({ windowId: tab.windowId });
  const about = { url: tab.url || tab.pendingUrl || info.pageUrl || '', title: String(tab.title || '').slice(0, 200), quote: String(info.selectionText || '').trim().slice(0, 4000) };
  const g = await ensureGroup(tab);
  await chrome.storage.session.set({ [CHAT_OPEN_KEY]: { at: Date.now(), windowId: tab.windowId, groupId: g.id, about } });
  await opened;
}
