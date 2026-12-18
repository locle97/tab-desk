# Task board

The CEO's task: Colour the badge: orange when an agent needs you, red when CI fails. Hovering lists the cards it is counting.

The studio writes this file. Do not edit it. The project brief is in .ducks/BRIEF.md.

## t1: Add badge colour and hover-list rules as pure functions with tests

- Status: doing
- Owner: Builder One
- Done means: There are pure functions in src/lib/board.js or src/lib/badge.js that take cards made of watchers, runs and a CI state. They return the count, the colour (red #d93025 if any counted card has failing CI, else orange #e8710a if any agent run is needs_you, else blue #1a73e8) and a hover title with one "<group>: <reason>" line per counted card, or 'Tab Desk' when none. A card with failing CI counts ev
- Builder One (handoff): I added `badgeState(cards)` to src/lib/badge.js, plus `cardReason` and the colour and title constants. A card is `{ group, watchers, runs, ci }`, where `ci` is `'fail'` or `{ state: 'fail' }`. It returns `{ count, color, title }`.

- **Count:** a card counts if its CI fails, an agent run is `needs_you`, a watcher is `met` and unseen, or a run is `done` and unseen. Failing CI counts even when nothing else needs you.
- **Colour:** red `#d93025` if any counted card has failing CI, else orange `#e8710a` if any counted card has an agent run that is `needs_you`, else blue `#1a73e8`.
- **Title:** one `<group>: <reason>` line per counted card, joined with newlines, or `Tab Desk` when none count. The reasons are "CI failed", "agent needs you", "watcher changed" and "agent finished".

I added three tests to test/badge.test.js. They cover the empty case, orange versus blue, and failing CI counting alone and winning red.

To try it, run `npm test` in D:/Coding/tab-deck. All 183 tests pass.

**Not done:** `updateBadge` still sets the old red colour and has no hover title. Nothing yet feeds CI state into the cards, and `chrome.action.setTitle` isn't called. That wiring is a separate step.

## t2: Wire CI failures, colour and hover title into the live toolbar badge

- Status: doing
- Owner: Builder One
- Done means: updateBadge looks at the open tabs and their tab groups. A card counts as CI-failing when a GitHub PR tab in its group has prBadges data.ci.state === 'fail', or a failure favicon if there is no data. updateBadge then sets chrome.action badge colour, text and title from the pure functions. background.js also re-runs it when prBadges change and when tabs or tab groups change. `npm test` passes.
- Builder One (huddle): Plan (I haven't opened the files yet, so file names are my assumption):
1. Read .ducks/DECISIONS.md, background.js, the pure badge functions and their tests. Then extend updateBadge in background.js. It would use chrome.tabs.query and chrome.tabGroups.query to map each tab to its group (card). A card counts as CI-failing if a GitHub PR tab in its group has prBadges data.ci.state === 'fail', or, when there's no data, a failure favicon.
2. Feed those counts into the existing pure functions. Use the result to call chrome.action.setBadgeBackgroundColor, setBadgeText and setTitle (the hover list of cards).
3. Add listeners that re-run updateBadge when prBadges change (chrome.storage.onChanged) and on tabs.onUpdated/onRemoved/onCreated and tabGroups.onUpdated/onRemoved/onCreated. Add a small test for the card/CI-detection logic and run `npm test`.
Risks: the favicon-failure check is ambiguous (I need to see how it's detected elsewhere). The prBadges storage shape and area are unconfirmed. Event bursts need debouncing. Service-worker restarts need the badge refreshed on startup. Ungrouped tabs, and cards with both an "agent needs you" state and a CI failure, need a clear precedence. I'd assume red wins over orange and log that in DECISIONS.md unless the pure functions already decide it.
- QA Duck (huddle): I'll run `npm test`, then read the diff to confirm updateBadge calls the existing pure functions (no duplicated logic). I'll also check that the listeners cover prBadges storage changes plus tab and tab-group create/update/remove. Then I'll exercise updateBadge with mocked chrome APIs: ungrouped tabs, no prBadges data with a failure favicon, ci 'pass' with a failure favicon, and an orange+red mix. The real-Chrome check from the earlier guide stays a manual step I'll flag.
Worries: (1) Red-over-orange precedence is the builder's assumption. They should follow the pure functions or the brief, and log it in DECISIONS.md. (2) The favicon fallback must apply only when there is no data; data.ci.state must win when it's present. (3) Debounce, startup refresh and the prBadges storage area/shape need to match what the content script actually writes. (4) The hover title must list cards, not tabs, and a card with several failing PR tabs must be counted once. (5) Tests must cover the new wiring, not just the pure functions.
- Lead Duck (huddle): 1) Builder: edit src/lib/badge.js, not background.js. updateBadge gets chrome.tabs.query({}) and chrome.tabGroups.query({}). A card is a tab group, keyed by its title, which matches the watcher/run `.group`. Ungrouped tabs don't count. For PR tabs, use storage.local `prBadges[prKey(repo, number)].data.ci.state`. Fall back to pr.js faviconCi(tab.favIconUrl) only when that entry has no data. Reuse the existing pr.js helpers instead of writing new detection.
2) Colour order is already decided in DECISIONS: red #d93025 for CI fail, then orange #e8710a for needs_you, then blue #1a73e8. The title has one line per card, "<group>: <reason>", or 'Tab Desk' when nothing counts. Put the card list, colour and title in pure functions in badge.js/board.js. updateBadge only gathers the data and calls setBadgeBackgroundColor, setBadgeText and setTitle. A card counts once, however many failing PRs it has.
3) background.js: add 'prBadges' to the storage keys that trigger a refresh. Add tabs.onCreated/onUpdated (favicon/url/group changes)/onRemoved and tabGroups.onCreated/onUpdated/onRemoved. All of them go through the existing refreshBadge behind one short debounce. Keep the startup/install refresh. Add tests for the pure functions and for updateBadge with mocked chrome, then run `npm test`.
4) QA: run `npm test` and check the diff uses the pure functions with no duplicated logic. Check that data.ci.state beats the favicon (pass data plus failure favicon gives no red), and that the favicon fallback applies only when there's no data. Also check that ungrouped tabs are ignored, a card with 2 failing PRs counts as 1, red beats orange, the title lists cards, and every listener plus the debounce is there. Real-Chrome steps stay manual (t3 guide).

## t3: Update the real-Chrome badge check guide for colours and hover

- Status: doing
- Owner: Builder One
- Done means: docs/qa/badge-chrome-check.md has steps and the expected results for four cases: orange badge when an agent run is needs_you, red when a grouped PR tab's CI fails (and red winning when both happen), blue for a watcher-changed-only card, and a hover tooltip that lists each counted card's group and reason.

