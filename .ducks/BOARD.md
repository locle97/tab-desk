# Task board

The CEO's task: Finish the badge work first. QA checks it in real Chrome, and someone fixes the failing run.test.js test. Neither is done yet.

The studio writes this file. Do not edit it. The project brief is in .ducks/BRIEF.md.

## t1: Fix the failing test in test/run.test.js

- Status: doing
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

## t2: Write a real-Chrome check guide for the toolbar badge

- Status: doing
- Owner: Builder One
- Done means: docs/qa/badge-chrome-check.md explains how to load the unpacked extension in Chrome and how to put saved `watchers`/`agentRuns` data into chrome.storage from the service worker console. It covers four cases: a card where an agent needs you, a watcher that is met and unseen, an agent run that finished and is unseen, and a count of zero. For each case it gives the badge you should see (the number in

