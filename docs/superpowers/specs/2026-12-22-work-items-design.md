# Work items with to-dos (agent team, phase 1)

**Why.** A card on the board should be a work item you can hand to a team: you write to-dos, mention an
agent on each, several cards move at once, and you only check results and move the card on.

**Goals.** A to-do list and shared notes per card (no goal field: dropped after trying it). `@Agent` on a to-do hands it over. A queue
starts to-dos, waits when it must, and says why. Each agent gets the card's name, the other to-dos and what
teammates found. Finished to-dos tick themselves and stay "Done, to check" until you say it looks right.

**Not in this phase.** Browser control, questions in the middle of a run, screenshots as proof, a Lead
that plans, to-dos per stage. Agents still end a run with `NEEDS YOU:` when they have a question.

**Decisions kept.** Text on a to-do is optional. No worktrees. Only the person moves cards, to any stage.
"Delegate this tab to" starts at once. No AI in watchers.

## Approaches
1. **Tab Desk runs the queue, one Claude Code session per to-do (chosen).** Predictable, survives a
   closed page, no helper change needed to start.
2. Claude Code agent teams: experimental, and teammates don't start in `-p` runs, which is how we run.
3. One lead session that directs the others: one long run holds everything and is hard to stop in parts.

## Data
`chrome.storage.local.workItems`: `{ [id]: { id, name, folder, todos, notes, updated } }`.
A to-do: `{ id, text, agentId, agentName, state, after, anyway, folder, runId, error, result, checked, manual, created, queuedAt, startedAt, doneAt }`,
`agentId: ''` is yours. States: `open`, `queued`, `starting`, `working`, `ask`, `done`, `failed`.
`chrome.storage.session.workLinks`: `{ [tab group id]: item id }`. Group ids change when Chrome restarts, so
links live for the session, and an item is found again by name. A renamed group keeps its item, stage and runs.

## Queue (background page only, so nothing starts twice)
- Up to 5 agents work at once; the next to-do waits.
- `after`: waits until the to-do above it is done.
- Agents that may edit take turns in one folder. "Start anyway" skips that and `after`. Read-only agents never wait for the folder.
- Delegate (the sheet and one-click) still starts at once, as before; it shows up as a to-do.

## How a run reports
Its last message may hold `NOTE FOR THE TEAM: …` (kept as the shared note, else the summary's start) and
`NOT DONE: …` (the to-do fails with that reason, never a tick).

## Card border
A new orange border when an agent needs you, before green, purple and blue.

## Helper 1.6.0
Counts a resumed session's cost once (Claude Code's total already includes earlier turns), and also blocks
merges through `gh api`. `gh workflow run` stays allowed: many projects deploy to test with it, and the
Deployer asks before it runs anything that deploys.
