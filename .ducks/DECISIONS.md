# Decisions

Choices that affect more than one duck. One line each, newest last.
Read this before you start. Add a line when you decide something others must know.
- 2026-12-17 Toolbar badge: counts task cards (not runs/watchers) where an agent run is `needs_you`, or a watcher is `met` and unseen, or an agent finished (`done`) unseen. The count comes from one pure function in src/lib/board.js beside cardState; background.js sets it with chrome.action and shows no text when it is 0.
- 2026-12-17 Badge wiring lives in src/lib/badge.js (updateBadge reads storage `watchers` + `agentRuns`, groups by `.group`, colour #d93025); background.js calls it at startup/install and on storage change.
