# Task board

The CEO's task: show a number on the extension's toolbar icon for how many cards need you right now, like an agent waiting on you or a watcher that changed. You'd know at a glance without opening the dashboard. It's probably an afternoon of work.

The studio writes this file. Do not edit it. The project brief is in .ducks/BRIEF.md.

## t1: Count the cards that need you, with unit tests

- Status: doing
- Owner: Builder One
- Done means: src/lib/board.js exports a pure function next to cardState that returns how many task cards have at least one agent run with status 'needs_you', an unseen 'met' watcher, or an unseen 'done' run (each card counts once), and new tests under test/ cover 0, one per case, several per card and seen items, and pass.
- Builder One (handoff): Added to src/lib/board.js, right after cardState: `needsYouCount(cards)` and a helper `cardNeedsYou(watchers, runs)`. `cards` is an array of `{ watchers, runs }`, one per task card. A card counts once if any run has status 'needs_you', or any watcher is 'met' and not seen, or any run is 'done' and not seen. Missing fields and no argument count as 0. I added 4 tests to test/board.test.js. They cover 0, one case at a time, several cards, one card with several triggers counted once, and seen items. Try it with `node --test test/board.test.js`: 15 of 15 pass, including the 4 new ones. I did not run the full `npm test` suite, and I did not wire the count into background.js (not part of my job). Call it as `needsYouCount(rows.map(r => ({ watchers: r.watchers, runs: runsOf(r.name) })))`.

## t2: Show the count on the toolbar icon and keep it current

- Status: doing
- Owner: Builder One
- Done means: src/background.js sets chrome.action badge text to the count (empty when 0, with a set badge colour) at startup and whenever the stored agent runs or watchers change, so answering an agent or opening a changed card lowers the number without reloading the extension. A smoke check or manual run confirms the badge goes 0 → 1 → 0.

