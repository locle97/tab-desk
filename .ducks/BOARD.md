# Task board

The CEO's task: show a number on the extension's toolbar icon for how many cards need you right now, like an agent waiting on you or a watcher that changed. You'd know at a glance without opening the dashboard. It's probably an afternoon of work.

The studio writes this file. Do not edit it. The project brief is in .ducks/BRIEF.md.

## t1: Count the cards that need you, with unit tests

- Status: done
- Owner: Builder One
- Done means: src/lib/board.js exports a pure function next to cardState that returns how many task cards have at least one agent run with status 'needs_you', an unseen 'met' watcher, or an unseen 'done' run (each card counts once), and new tests under test/ cover 0, one per case, several per card and seen items, and pass.
- Builder One (handoff): Added to src/lib/board.js, right after cardState: `needsYouCount(cards)` and a helper `cardNeedsYou(watchers, runs)`. `cards` is an array of `{ watchers, runs }`, one per task card. A card counts once if any run has status 'needs_you', or any watcher is 'met' and not seen, or any run is 'done' and not seen. Missing fields and no argument count as 0. I added 4 tests to test/board.test.js. They cover 0, one case at a time, several cards, one card with several triggers counted once, and seen items. Try it with `node --test test/board.test.js`: 15 of 15 pass, including the 4 new ones. I did not run the full `npm test` suite, and I did not wire the count into background.js (not part of my job). Call it as `needsYouCount(rows.map(r => ({ watchers: r.watchers, runs: runsOf(r.name) })))`.
- QA Duck (passed): src/lib/board.js:136-145 exports cardNeedsYou and needsYouCount right after cardState. A card counts once if any run is 'needs_you', any watcher is 'met' and unseen, or any run is 'done' and unseen. Missing fields and no argument give 0. The four new tests in test/board.test.js cover 0, each case on its own, several cards, a card with several triggers counted once, and seen items. All 15 tests in that file pass. One gap: the new tests live in the existing test/board.test.js, not a new file, which fits "under test/". I did not run the full suite, because `node --test test/` fails on this Node with MODULE_NOT_FOUND. That is a problem with how I invoked it, not with the code.

## t2: Show the count on the toolbar icon and keep it current

- Status: doing
- Owner: Builder One
- Done means: src/background.js sets chrome.action badge text to the count (empty when 0, with a set badge colour) at startup and whenever the stored agent runs or watchers change, so answering an agent or opening a changed card lowers the number without reloading the extension. A smoke check or manual run confirms the badge goes 0 → 1 → 0.
- Builder One (handoff): The toolbar badge now shows how many cards need you and updates itself. It is untested in a real Chrome; the 0 → 1 → 0 check ran against a fake `chrome` object only.

What changed:
- **New `src/lib/badge.js`:** `updateBadge()` reads the stored `watchers` and `agentRuns`, groups them into cards by `.group`, and counts them with `needsYouCount`. It then sets the badge colour to #d93025 and the text to the count, or '' when the count is 0.
- **`src/background.js`:** it imports `updateBadge` and calls it at startup and install, and once each time the worker loads. It also calls it on every `chrome.storage.onChanged` for the watchers or agent-runs keys. That is what makes answering an agent or opening a changed card lower the number without reloading the extension.
- **New `test/badge.test.js`:** it covers the 0 → 1 → 0 transitions for both agent runs and watchers. It also checks that the text is '' and the colour is set at 0.
- **`.ducks/DECISIONS.md`:** I added one line about the badge wiring.

To try it, run `node --test test/badge.test.js test/board.test.js`. That gave 17 pass, 0 fail, and `node --check src/background.js` is clean.

The full `npm test` has a failing test in `test/run.test.js` (it expected `gh-not-found` and got `no-gh`). I did not touch that file and did not check whether it already failed before my change, because I was denied the `git stash` needed to compare.

For a manual check in Chrome, reload the extension. Then in the service worker console, set `chrome.storage.local.set({agentRuns:[{id:'x',group:'A',status:'needs_you'}]})` and the badge should show 1. Set `status` to 'running' and it should clear.
