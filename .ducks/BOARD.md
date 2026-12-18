# Task board

The CEO's task: Finish the badge work first. QA checks it in real Chrome, and someone fixes the failing run.test.js test. Neither is done yet.

The studio writes this file. Do not edit it. The project brief is in .ducks/BRIEF.md.

## t1: Fix the failing test in test/run.test.js

- Status: done
- Owner: Builder One
- Done means: Running `node --test` from the project root on this Windows machine shows test/run.test.js and every other test file passing with 0 failures. The fix keeps what the test checks: a workflow with no runs still returns 'This workflow has no runs yet', and a workflow with a run still returns that run's data. The test is not deleted or skipped.
- Builder One (handoff): `node --test` from D:\Coding\tab-deck now shows 181 pass, 0 fail, with no skips. No test was deleted or skipped. The "no runs yet" and "a run returns its data" checks are unchanged. Everything was already failing or hanging on Windows. The cause was fake `gh`/`claude` helpers written as shebang/sh scripts, which Windows can't execute.

Changes:
- **test/run.test.js**: the fake `gh` is now a node script (`gh.js`) behind a `gh.cmd` shim on Windows, or an sh wrapper elsewhere. This was the assigned failing test.
- **test/claude-code.test.js**: added a `fakeCommand` helper that does the same for the fake `claude` and `gh`. The "no gh" check also skips when a real `gh.exe` is in Program Files.
- **test/agents-host.test.js**: it now uses a `.cmd` shim for the fixture on Windows, and the expandFolder expectation uses `resolve()`.
- **native-host/tab-desk-claude-host.mjs**: this is the only non-test change. `relPath` now returns `/` separators, so step text reads "Read src/a.ts" on Windows too.
- **test/fixtures/fake-claude-agent.mjs**: it now exits at once when run without `-p`. `node --test` ran this fixture as a test file, and on Windows it waited on stdin for about 5 minutes.

I did not commit anything. To check it, run `node --test` from D:\Coding\tab-deck. To check only the target test, run `node --test test/run.test.js`.
- QA Duck (passed): I ran `node --test` from D:\Coding\tab-deck and got 181 tests, 181 pass, 0 fail, 0 skipped, 0 todo, in about 10.6s. `node --test test/run.test.js` alone gives 8 of 8 passing, including "helper end to end: a workflow with no runs says so". The diff of test/run.test.js shows only the fake `gh` changed, from an sh script to a node script behind a `.cmd` shim on Windows. The assertions are unchanged: the empty list gives `ok:false` with code `gh-not-found`, and a run with databaseId 7 returns `ok:true` with run number 3. The test is not deleted, skipped or marked `.only`. I did not separately check the 'This workflow has no runs yet' message text.

## t2: Write a real-Chrome check guide for the toolbar badge

- Status: doing
- Owner: Builder One
- Done means: docs/qa/badge-chrome-check.md explains how to load the unpacked extension in Chrome and how to put saved `watchers`/`agentRuns` data into chrome.storage from the service worker console. It covers four cases: a card where an agent needs you, a watcher that is met and unseen, an agent run that finished and is unseen, and a count of zero. For each case it gives the badge you should see (the number in
- Builder One (handoff): I wrote docs/qa/badge-chrome-check.md. I did not run it in real Chrome, because there is no Chrome here. The task text I was given was cut off mid-sentence ("the badge you should see (the number in…"). I wrote the expected badge for each case from the code, so please check it against the full task.

What the guide covers:
- **Loading:** `chrome://extensions` → Developer mode → Load unpacked → the `src` folder → open the "service worker" console.
- **Putting data in:** a `setData(watchers, agentRuns)` helper to paste into the console. It writes `chrome.storage.local` keys `watchers` and `agentRuns`, then prints the badge text and colour. It also says how to save and restore the existing data.
- **The four cases**, each with a paste-ready snippet and the badge to expect:
  - Agent needs you (`status: 'needs_you'`): badge 1, red #d93025.
  - Watcher met and unseen (`state: 'met'`, `seen: false`): badge 1. Setting `seen: true` clears it to empty.
  - Agent run done and unseen (`status: 'done'`, `seen: false`): badge 1. Setting `seen: true` clears it.
  - Zero: no badge text at all, and a "0" counts as a failure. A snippet of items that must not count also gives an empty badge.
- **Extras:** one card with several items counts as 1, and two cards count as 2. The badge updates without reloading the extension, and it comes back after restarting Chrome.
- **Pass/fail rule:** judged on the real toolbar icon, not just the console.

To check that the guide matches the code, I read `badge.js`, `board.js` and `background.js` and ran `node --test test/badge.test.js test/board.test.js`. All 17 tests pass. I did not touch `run.test.js`, which is a separate to-do.
