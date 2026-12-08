# Glossary

Domain terms of this project.

| Term | Meaning |
| --- | --- |
| Task | A Chrome tab group as it appears on the board, moving through stages. |
| Stage | One step on the board's production line, with its own ready-when rule and optional buttons. |
| Ready-when rule | The sentence that tells the AI what must be true for a task to move on from a stage. |
| Verdict | The AI's answer for a task: ready, not yet, or needs you. |
| Needs you | A verdict that flags a task for the user to act on until they acknowledge it. |
| Watcher | A background check on one tab that stops once its goal is met, failed, needs the user or it gives up. |
| Inbox | The place where tabs that belong to no group are listed. |
| Workspace | A saved group (name, color and addresses) that can be reopened later. |
| Page rule | Instructions attached to a site or page pattern that shape summaries, watches and checks on matching pages. |
| Helper | The local Node.js program that lets the extension run Claude Code and the GitHub CLI through Chrome native messaging. |
| Agent | A Claude Code session on the user's computer that works on a delegated task and reports back to its card. |
| Jev | An optional classification model that makes the first, cheap decision on a watch or stage check. |
| Delegate | Handing a task to an agent, a Claude Code session on the user's computer that works on it by itself. |
