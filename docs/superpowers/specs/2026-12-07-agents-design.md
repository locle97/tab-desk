# Agents: delegate a task to a Claude Code session

Status: approved (mockup: project files `agents-mockup/agents.html`)

## Why

Watchers read a tab's page text and ask a model whether something happened. That is often wrong:
page text is noisy, and the model guesses. People want to hand a task to an agent instead ("fix the
failing check on this PR and push") and leave it running, the way they would start a Claude Code
session in a terminal, and come back to a result.

## Goals

- Set up an **agent** once: name, instructions (what it's good at), Claude model and effort, a default
  folder, what it may do without asking, and time and cost limits.
- **Delegate** a task from a board row (or right-click a page): pick an agent, write the task, give it
  addresses from the task's tabs (PRs, Actions runs, other pages), pick the folder and model, start.
- The run is a **real Claude Code session** (`claude -p` with tools) on the person's computer, started by
  the helper as its own background process. It keeps running when Chrome or Tab Desk closes.
- Tab Desk shows **progress on the task's card**: the steps (files read and edited, commands run), what it
  is doing now, and at the end its summary, files changed and usage. The row shows a chip.
- **Needs you**: a run that ends with a question shows orange; **Reply** continues the same session
  (`claude --resume`). A finished run can be replied to as well. **Stop** ends it. **Open in terminal**
  copies a command to take the session over.
- A **Chrome notification** when a run finishes, needs you, or fails, even with Tab Desk closed.
- Every run works in a **separate git worktree** by default (decision in the thread, recommended option),
  so it never touches files the person is editing.

## Non-goals

- Not a chat (the assistants in #33/#34 were reverted). A run is a task with a result; a reply continues it.
- Gemini, the Claude API and the on-device model can't run agents: they can't act on the computer.
- No change to watchers. Agents are an alternative, side by side.
- No sandbox beyond Claude Code's own permission rules.

## Anti-goals

- An agent that silently pushes to main, force-pushes or merges.
- A run that dies when the side panel closes or the service worker sleeps.
- Page text as the agent's input. It gets addresses and facts and looks things up itself (`gh`, git, files).

## Approaches considered

- **A. Background Claude Code sessions through the helper (chosen).** Reuses everything Claude Code does
  (editing, tests, `gh`, git, CLAUDE.md, resume). Only Claude models through Claude Code.
- B. Our own agent loop in the extension calling Gemini or the Claude API, with the helper running each
  command. Any model, but a weaker re-implementation of Claude Code to maintain. Rejected.
- Claude Code's own `--bg` background agents (agent view). Attractive, but can't be combined with `-p`,
  gives no structured progress stream we can show, and depends on a recent Claude Code. Not used.

## Design

### Helper (native-host/tab-desk-claude-host.mjs, version 1.5.0)

New requests:

| Request | What it does |
| --- | --- |
| `{ type: 'agent-start', run }` | Checks the folder, makes the worktree, writes the run's files, starts a detached runner. Replies `{ ok, run: state }`. |
| `{ type: 'agent-status', ids }` | Reads each run's `state.json`. Replies `{ ok, runs: { [id]: state \| null } }`. |
| `{ type: 'agent-reply', id, text }` | When the run isn't running: starts the runner again with `--resume <session>` and the text. |
| `{ type: 'agent-stop', id }` | Signals the runner, which stops `claude` and records *stopped*. |
| `{ type: 'agent-remove', id }` | Removes the run's folder and its worktree (`git worktree remove`, never forced: a worktree with uncommitted changes is kept and the reply says so). |
| `{ type: 'agent-folder', folder }` | Says whether a folder exists, is a git repo, and its GitHub `owner/name` from `origin`. |

Runs live in `<helper folder>/agents/<id>/` (`TABDESK_AGENTS_DIR` overrides it for tests):
`run.json` (what was asked), `system.txt`, `prompt.txt`, `events.jsonl` (Claude Code's stream),
`state.json` (what Tab Desk reads), `work/` (the worktree).

The **runner** is the same script started as `node tab-desk-claude-host.mjs --agent-run <dir>`, detached
from Chrome (its own process group, stdio to files, `unref`). It runs:

```
claude -p --model <m> --effort <e> --output-format stream-json --verbose
  --session-id <uuid> (first run) | --resume <uuid> (reply)
  --append-system-prompt-file system.txt --max-budget-usd <limit> --name "Tab Desk · <agent>"
  <permission flags>
```

with the prompt on stdin, in the worktree (or the folder). It parses each stream line into compact
**steps** (`{ at, kind: read|edit|run|search|web|think|other, text }`), keeps the last 200, the current
step, the session id, cost and turns, and writes `state.json` at most once a second. At the end it
records the result: `done`, `needs_you` (the final message asks the person something, see below),
`failed` (an error result, the budget ran out), or `stopped` (time limit or Stop). The time limit is
enforced by the runner (SIGTERM, then SIGKILL after 5 s).

**Needs you** is decided without a model: the agent's instructions end with a fixed rule: *when you can't
continue without the person, end your final message with a line `NEEDS YOU:` followed by the question*.
The runner checks for that line. Simple and reliable; the reason is shown as the question.

**Permission levels** (Claude Code's own rules; a guard, not a sandbox):

- `read`: `--permission-mode dontAsk`, allowed: Read, Grep, Glob, WebFetch, WebSearch, read-only
  `gh` and `git` commands (`gh pr view|diff|checks|list`, `gh run view|list`, `gh issue view|list`,
  `git log|diff|show|status|branch|fetch`). Edit, Write and NotebookEdit are removed.
- `edit`: `--permission-mode acceptEdits`, Bash allowed, but `git push`, `gh pr merge`,
  `gh pr close`, `gh release`, `gh repo delete` denied.
- `push`: as `edit`, push allowed, but force pushes, pushes to `main`/`master`, `gh pr merge`,
  `gh repo delete` denied.

Anything not allowed is denied, never prompted (print mode can't prompt). Denials are shown as steps.

**Worktree**: when the folder is a git repo and the run asks for one, the helper fetches the PR's head
branch when one was given (`git fetch origin <branch>`) and runs
`git worktree add -b tabdesk/<id> <dir>/work <origin/branch | HEAD>`. The system prompt says where it is,
which branch it's on, and how to push to the PR's branch (`git push origin HEAD:<branch>`). Without git,
the run works in the folder itself.

### Extension

- `src/lib/agents.js`: agent definitions (`agents` in storage, at most 12), runs (`agentRuns`, newest 40),
  `agentFolders` (`owner/name` → folder used last), the helper calls, `refreshRuns()` (asks the helper
  for running runs, stores changes, notifies on a settled run), notifications.
- `src/agents-ui.js`: Settings › Agents (list, edit form, permission level), the Delegate sheet, the run
  card section and the row chip.
- `background.js`: an alarm `agents` every 30 s while any run is running calls `refreshRuns()`.
  Notification buttons: *Open task* (opens Tab Desk on the task), *Reply* (same).
  Right-click menu: *Delegate to an agent…* opens the Delegate sheet for that tab.
- Board: a *Delegate* button on each row (and in the card), the agent chip on the row, and the run section
  in the card. While a run is open on screen, the page refreshes it every 4 s.
- One run at a time per task; at most 3 running at once.
- Context for the task (checkboxes in the sheet): each PR in the task (address, number, branch from
  the PR badge's data when known), each Actions run, and the other tabs' titles and addresses. The tab
  summaries are opt-in.

## Left to the builder

Exact step wording, chip text, CSS, and how much of a long final message the card shows (all of it,
scrollable).
