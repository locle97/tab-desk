# Work items with to-dos: implementation plan

**Goal:** Cards get a goal, to-dos with @mentions, a queue and shared notes.
**Architecture:** `lib/work.js` holds the pure rules, `lib/work-run.js` the storage and the queue (pumped by the
background page), `work-ui.js` the card section, row list and team strip. Runs stay in `agent-runs.js`.
**Tech stack:** Manifest V3, plain ES modules, `node --test`, Playwright smoke scripts.
**Spec:** `docs/superpowers/specs/2026-12-22-work-items-design.md`

## Review focus
- Two pages and the background page write at once: no lost to-do (`navigator.locks`).
- The background page dies while starting a run: the to-do doesn't start twice or hang.
- Chrome restarts: group ids change, items are found by name and never swapped.
- Text you're typing survives a redraw while an agent works.
- An agent is deleted while its to-do waits: the to-do fails with a reason.

## Tasks
- [x] **1. Rules** `src/lib/work.js`, `test/work.test.js`: `parseTodo`, `mentionAt`, `findItem`, `syncItem`, `planQueue`, `waitReason`, `teamTask`; `finishOf` and team rules in `agents.js`; orange in `cardState`.
- [x] **2. Storage and queue** `src/lib/work-run.js`, `test/work-run.test.js`: `updateItem`, `addTodo`, `setTodo`, `pump`, `groupRenamed`; hooks in `background.js`.
- [x] **3. Board** `src/work-ui.js`, `board-ui.js`, `agents-ui.js`, `dashboard.css`: card section, row list, team strip; Delegate adds a to-do.
- [x] **4. Helper** cost and deny list, `VERSION` 1.6.0, `test/agents-host.test.js`.
- [x] **5. End to end** `scripts/smoke-work.mjs`, README, `components.yaml`.
