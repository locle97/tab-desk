# Decisions

Choices that affect more than one duck. One line each, newest last.
Read this before you start. Add a line when you decide something others must know.
- 2026-12-17 Toolbar badge: counts task cards (not runs/watchers) where an agent run is `needs_you`, or a watcher is `met` and unseen, or an agent finished (`done`) unseen. The count comes from one pure function in src/lib/board.js beside cardState; background.js sets it with chrome.action and shows no text when it is 0.
- 2026-12-17 Badge wiring lives in src/lib/badge.js (updateBadge reads storage `watchers` + `agentRuns`, groups by `.group`, colour #d93025); background.js calls it at startup/install and on storage change.
- 2026-12-18 Badge colour + hover: a card also counts when a PR tab in its group has CI `fail` (prBadges data.ci.state, or favicon fail). Colour = red #d93025 if any counted card has failing CI, else orange #e8710a if any agent run is needs_you, else blue #1a73e8 (watcher changed / agent done). Hover title (chrome.action.setTitle) lists each counted card as "<group>: <reason>", one per line; 'Tab Desk' when none.
- 2026-12-18 Live badge CI wiring: a tab's card = its tab group's title (same name as watcher/run `.group`); PR tabs are matched to storage.local `prBadges[prKey(repo, number)].data.ci.state`, and pr.js faviconCi is used only when that entry has no data. Tab/group/prBadges events re-run updateBadge through one short debounce.
