# Task board

The CEO's task: "Next thing that needs me": a shortcut or badge click that opens the oldest card waiting on you.

The studio writes this file. Do not edit it. The project brief is in .ducks/BRIEF.md.

## t1: Add a pure nextNeedsYou(cards) rule in src/lib/badge.js that picks the oldest waiting card

- Status: done
- Owner: Builder One
- Done means: nextNeedsYou returns the counted card (same rules as cardReason) that started waiting earliest, using the met/needs_you/done/CI time on its watcher or run, or null when nothing is counted. Tests in test/badge.test.js cover ordering, ties, missing timestamps and the empty case, and they pass with node --test.
- Builder One (handoff): I added the pure rule `nextNeedsYou(cards)` to src/lib/badge.js. It returns the counted card that has waited longest, or null when nothing is counted. The 3 new tests in test/badge.test.js pass, along with the 7 existing ones: `node --test test/badge.test.js` shows 10 of 10 passing. I ran only that file, not the whole suite.

- **Which cards count:** it uses `cardReason`, so a card counts under the same rules as the badge.
- **How the wait is dated:** a helper, `waitingSince(card)`, takes the earliest time among the items that make the card count.
  - Runs that need you use `updatedAt`, then `endedAt`, then `startedAt`.
  - Unseen finished runs use `endedAt` first, then the same fallbacks.
  - Unseen met watchers use `lastChange`, then `metAt`.
  - A failing-CI card uses `card.ciAt`, then `ci.at`.
- **Missing and tied times:** a card with no usable time sorts last. Ties keep the order of the input list.
- **Open gap:** `buildCards` does not set `ciAt` yet, so a CI-only card currently counts as having no time. I noted this in .ducks/DECISIONS.md. Whoever wires `nextNeedsYou` into the shortcut or badge click should pass the cards from `buildCards`, and a later job could stamp `ciAt`.
- **Tests added:** the empty case, an uncounted older card being ignored, ordering across run, watcher and CI cards, ties, and missing timestamps.
- QA Duck (passed): nextNeedsYou in src/lib/badge.js skips any card where cardReason is empty. For the rest, it picks the card with the earliest waitingSince time. waitingSince takes the earliest of the run, watcher and CI times. A card with no time sorts last, and ties keep list order. It returns null for an empty list, undefined, or when nothing is counted. test/badge.test.js has 3 new tests covering the empty case, ordering, ties and missing timestamps. The full suite passes: 189 of 189 with node --test. buildCards does not set ciAt, so a CI-only card has no time and sorts last. That was disclosed and logged in DECISIONS.md, and the done-means does not require it.

## t2: Wire an Alt+Shift+N shortcut and a toolbar right-click item that open the next card waiting on you

- Status: doing
- Owner: Builder One
- Done means: manifest.json has an 'open-next-needs-you' command (Alt+Shift+N), and the action has a context-menu item 'Open next thing that needs me'. Both open the dashboard on the card nextNeedsYou picks: the agent=<id> view for an agent run, otherwise group=<id> for its tab group. When nothing is waiting they show a short notification instead. A left click on the icon still opens the side panel. A line is a
- Builder One (huddle): Plan (no files changed yet; I haven't re-read the code, so file names are from the task text):
1. manifest.json: add the `open-next-needs-you` command (Alt+Shift+N), and add the `contextMenus` and `notifications` permissions if they are missing.
2. Background service worker: add a handler `openNextNeedsYou()`. It loads cards and calls the existing `nextNeedsYou`. For an agent run it opens the dashboard at `?agent=<id>`, and otherwise at `?group=<id>`. If nothing is waiting it shows a short notification. Register it for both `chrome.commands.onCommand` and a context-menu item on the action ("Open next thing that needs me"), created in `onInstalled`. The left click must still open the side panel, so I won't touch the `openPanelOnActionClick` behaviour.
3. Add unit tests for the routing: agent vs group URL, and the empty case.
4. Add one line to .ducks/DECISIONS.md if I make a shared choice.
Risks: Alt+Shift+N may clash with another extension's shortcut or be unset on install. Context-menu items must be re-created safely, because service-worker restarts can cause duplicate IDs. Notifications need an icon and a permission. The dashboard URL parameters must match what the dashboard already reads. The `nextNeedsYou` signature may differ from what the task text assumes.
- QA Duck (huddle): Check: (1) read manifest.json for the `open-next-needs-you` command (suggested key Alt+Shift+N) and the permissions. (2) Run the unit tests and add my own for agent vs group URL, empty case, and the oldest-first pick. (3) Read the code to confirm that the URL params match what the dashboard reads, that the left click still opens the side panel, and that the context menu is created safely on restart. (4) If Chrome is available, do a real-browser check of the shortcut, the right-click item and the notification.
Worries: the plan is untested against the real `nextNeedsYou` signature and the dashboard params. Context-menu creation must tolerate duplicate IDs (remove first, or ignore the error). The notification needs an icon and a permission. The shortcut may be unassigned if another extension holds it, so there should be a fallback. Tests must call the real handler, not a copy of its logic.
- Lead Duck (huddle): Approach settled (one line added to DECISIONS.md):
1. Builder: put a pure `nextTarget(card, groups)` in src/lib/badge.js and test it. It returns `agent=<runId>` when the card has a needs_you/done run, otherwise `group=<id>`, where `<id>` is the numeric tab group id found by matching `.group` to a tabGroups title. With no open group it returns '' (plain dashboard), and with no card it returns null. It builds on t1's `nextNeedsYou`.
2. Builder, in background.js: one `openNextNeedsYou()` loads cards like `updateBadge`, calls `nextNeedsYou` then `nextTarget`, and then either calls the existing `openDashboard({view})` or uses `note('Nothing needs you', ...)` when nothing is waiting. Navigation is by URL hash (#agent= / #group=), not ?query, and the dashboard already handles both hashes for new and existing tabs.
3. Builder, in manifest.json: `contextMenus` and `notifications` are already in the permissions. Add only the `open-next-needs-you` command (suggested_key Alt+Shift+N) to `commands`, and handle it in `commands.onCommand`. Add the action menu item `open-next-needs-you` inside the existing `buildMenus()`, which already runs `removeAll` before re-creating, so a restart is safe. Handle it in the existing `contextMenus.onClicked`. Leave `setPanelBehavior({openPanelOnActionClick:true})` alone.
4. QA checks: the tests call the real `nextTarget` and `nextNeedsYou` (agent vs group, group not open, empty case, older card first) and `node --test` passes. Reading the code confirms that `nextTarget` returns hash views and that the menu uses `buildMenus`. The smoke check still sees openPanelOnActionClick set to true. In Chrome, using the t3 guide, the shortcut and the menu item open the older card first and the empty case shows the notification.

## t3: Add the next-card shortcut and menu item to the real-Chrome badge check guide

- Status: doing
- Owner: Builder One
- Done means: The existing real-Chrome badge check guide has steps QA can follow to set up two waiting cards of different ages and see that Alt+Shift+N and the right-click item open the older one first. It also checks that the notification shows when nothing is waiting.
- Builder One (told QA Duck): Case G in docs/qa/badge-chrome-check.md checks Alt+Shift+N and the right-click 'Next thing that needs me' item. It can only pass once the background.js command and menu wiring exists. When I checked, only nextNeedsYou in src/lib/badge.js was in src/.
- Builder One (handoff): I added "Case G" to docs/qa/badge-chrome-check.md. It covers: two named tab groups (Older, Newer) with two waiting cards of different ages; Alt+Shift+N and the right-click "Next thing that needs me" item both opening the older card; swapped ages, to show order follows age and not list order; a watcher-versus-run mix; the closed-group fallback to the plain dashboard; and the Chrome notification, with no dashboard, when nothing is waiting or everything is seen. I also added the new failure conditions to the pass/fail section and mentioned `nextNeedsYou` in the Code line. I only edited the guide. Of the commands I tried, only `node --test test/badge.test.js` ran (10/10 pass), and it covers the pure rule, not the guide steps. I did not run the guide in real Chrome. I didn't commit, because git commands were blocked in this session. I also couldn't add the DECISIONS.md line I'd planned.

Heads-up for QA/lead: when I checked, src/ had no `open-next-needs-you` handler, command or menu item in background.js. Only `nextNeedsYou` in src/lib/badge.js exists. Case G can only pass once that wiring task lands. I wrote the notification step generically ("says nothing is waiting"), since the exact text isn't defined yet.
