# Tab Desk

A Chrome extension page for people who keep many tab groups open. It replaces squinting at the tab strip with:

- **Board (the default view): a production line.** Every tab group is one task, and it moves through your **stages** one at a time, for example **Plan → Build → Review → Test → Ship → Done**. It can't jump ahead (Build can't go straight to Test); it can be sent back to any earlier stage. A new task starts in the first stage and can be placed in the right stage once from its card.
  - **The AI answers one question per task: is it ready for the next stage?** Each stage has a rule (*Ready for Review when the agent finished the change and opened a pull request*). The AI reads the task's tabs, your note and your last moves, and answers **Ready** (the row turns green; drag it on), **Not yet** (with what's left) or **Needs you** (a red flag and an *Answer*/*Fix*/*Open* button that switches to the tab). It never moves a task by itself unless the stage says *move on by itself when it's ready*. *Acknowledge* (`A`) clears a Needs you flag until the AI finds something new.
  - **A row** is the task name, the AI's answer (or the summary of its most relevant tab), how long it has been in the stage, its running watchers, and the **Watch** button (add a watcher). Each stage can add up to two buttons (switch to the tab, switch and move on, open a link or copy text with `{url}`, `{title}`, `{group}`, `{summary}`, read the tabs again).
  - **Click a row** to open its card: **what's going on** (the AI's answer and the stage rule), **its tabs** in tab strip order, the one you're on lightly highlighted (click one to switch to it; it stays where it is), each tab with **its own watchers** right under it (change, stop, watch again or dismiss each) and a **Watch** button, **your note**, *Check now* and the group page.
  - **Stages read as boxes and tasks as cards**: each stage has a numbered, colored header with its count and its ready-when rule, and its tasks sit inside it as cards.
  - **Drag a row** to the next stage, or back to an earlier one: only the stages it may go to light up. Every move can be undone from the toast. The last stage moves on to the **Done** line (*Save & close* there saves and closes the group).
  - **Check all stages** reads every open tab, then asks every task whether it's ready, and says which became ready and which need you.
  - **Watch a tab** (closing the tab stops its watchers; a tab's *Watch* button in the card; `W`, `Enter` or the row's *Watch* button watch the task's most recently used tab): **one watcher watches one tab**, and shows on that tab's row in the card. Tell Tab Desk in your own words what to look for (*Claude Code has finished and isn't running anymore*, *every check has finished, tell me if one failed*, *the deploy is live*), or start from a quick prompt (by default *Agent finishes*, *CI passes or fails*, *Deploy is live*, *Page changes*, plus *Ready for the next stage*). Your own words can be saved as a quick prompt from the sheet. Pick the tab, how often to check (30 s to 15 min) and when to give up. A Chrome alarm runs each check in the background, even with Tab Desk closed; the AI is only asked when a watched page changed. **A watcher stops once its goal settles**: green when it happened, red when it failed, orange when it needs you, grey when it gave up. Blue means it is still checking. You get a **Chrome notification**; clicking it opens the tab, and a *needs you* notification has **Keep watching** to start it again after you answer. *Watch again* on a settled watcher does the same from the board. It can also mark the task Ready, or move it on. **A tab can have several watchers**, and a task up to 6 running across its tabs (for example one on the pull request for CI and one on the deploy page); a new watcher with the same words on the same tab replaces the old one. Watchers saved by older versions that watched several tabs were split into one per tab. A stage set to watch every task watches the task's most recently used tab. Watchers show on their task's row in their color; settled ones stay there until you dismiss them (or a day passes). Watching needs page access; with the on-device model, an open Tab Desk page runs the checks.
  - **Watchers follow your page rules.** A matching page rule's instructions go with every watch and stage check, plus its *When watching or checking this page* words (*ignore the codecov check*, *only the Status field decides*). A rule with page fields can say *read only the page fields*, so the page text isn't read at all.
  - **Jev for watch and stage checks (optional).** Under **Settings** → *General* → *Watch and stage checks*, choose *Jev classifies, your AI engine explains* and paste a key from the [TypeSafe console](https://console.typesafe.ai/keys). On each check where the page changed, TypeSafe's Jev classification model decides first, fast and cheap (about $0.04 per million input tokens): done, failed, needs you or not yet. *Not yet* ends the check with no AI call (the watcher shows *Not yet (Jev, 90% sure)*). Only a decided state goes to your AI engine, which writes the one-sentence reason for the notification. When Jev is less sure than *Trust Jev from (% sure)* (60 by default, 0 to 100: higher sends more checks to your engine, lower trusts Jev more often), or fails, your engine decides the check as before. Jev's calls and cost show under **Settings** → *Usage*. The *Ready for …* stage checks (Check all stages, and the check when a task enters a stage) use Jev the same way: *not yet* costs no AI call, *ready* or *needs you* gets its reason from your engine. With Jev on, the page text of watched tabs and of stage-checked tasks is sent to TypeSafe.
  - **GitHub through the gh CLI.** A watched (or stage-checked) **pull request** (`github.com/…/pull/…`, any of its tabs) or **Actions run** (`…/actions/runs/…`, or one of its jobs) is read with `gh` on your computer instead of the page: state, draft, review decision and requested reviewers, latest reviews, mergeable and merge state, every check (failing ones first), labels, latest comments, and for a failed run each job's failed step and the last lines of the failed log. It goes through the [Claude Code helper](#claude-code-helper) (install it even if you don't use Claude Code for summaries) and uses your `gh auth login`. On by default under **Settings** → *General* → *GitHub*, with **Test gh**; when the helper or `gh` isn't there, or `gh` fails, the check reads the page as before.
  - **Right-click any page** → *Watch this tab* → one of your quick prompts starts a watcher on that tab at once (every minute, gives up after 4 hours). Select text first for *Tell me when: “…”*, or pick *More options…* to open the Watch sheet for that tab.
  - **Settings › Stages**: add, rename, recolor, reorder (drag, or `Alt+↑/↓`) or delete stages, or start from a preset (*Software task*, *Pull request*, *Writing*, *Simple*). For each stage: **who works in it** (you or an agent), its **ready-when rule**, **move on by itself when ready**, **watch every task in this stage** (until it's ready, or with your own words; the watcher starts when a task enters the stage) and extra buttons. Tasks in a stage you delete go back to the first stage. **Watch quick prompts**: add, reword or remove the Watch sheet's *Start from* buttons (up to 10), or reset to the defaults.
  - **Welcome back** after 30 minutes away (what became ready, what needs you, and the task you were on with **Resume**), and keyboard: `J`/`K` move, `Enter` or `W` adds a watcher, `Space` opens, `A` acknowledges, `N` writes a note.
  - **Layouts:** a list (the default, and the side panel's), **columns** with the stages side by side (full page), or the **cards** below.
- **Side panel.** Clicking the toolbar icon (or `Alt+Shift+D`) opens Tab Desk in Chrome's side panel, so you can keep an eye on every group's progress while you work in one tab. It shows the board as a list (or, with the cards icon, the dashboard cards in one column): each group's summary, its first tabs with their summaries, and the Inbox. Summaries update live as they finish, whether they run in the panel or in the full page. Click a tab to switch to it. Drag tabs and cards to reorder them, as on the full page. On top: the counts, **Full dashboard** (opens or focuses the full Tab Desk page), then *Triage all* and the board/cards switch (with the cards: the sort menu and *Summarize all*), search and settings. Clicking a group's name, *Open details* or the Inbox opens that view in the full page. The panel stays open as you switch tabs.
  - The full page opens from the panel, from the icon's right-click menu (*Open full dashboard*), or with `Alt+Shift+F`. On the full page, the panel icon at the right of the header opens the side panel.
  - When the full page is open, it runs the automatic summaries, so the panel doesn't do the same work twice.
- **Cards.** The cards icon on the board shows every open tab group as a grid of cards, so you can keep track of several projects at once.
  - **Header bar.** On the left, the number of groups and tabs. On the right: a sort menu (*Tab strip order*, *Recently used*), a grid/list toggle, *Summarize all* and *Search* (`Ctrl+K`). Sort and layout are remembered.
  - **Cards.** A header tinted with the group's color holds the name. The group's AI summary is one muted line (click it to read it all; refresh and edit show on hover). Each tab row shows the title, the site in faint text, and Summarize / Move / Close on hover; sleeping tabs are dimmed. A small footer has the tab count, sites, last use. *Switch* and *⋯* (which holds *Summarize group and tabs*, Save & close, color, sort, collapse, ungroup and close) show on hover.
  - Cards show their first 3 tabs (6 in list view); *N more tabs* opens the full list. With *Most urgent*, groups that need you come first with a stronger border, and tabs inside a card are ordered by status too.
  - Finished groups are dimmed, and *Most urgent* sorts them near the end. Ungrouped tabs sit in a slim **Inbox** row under the cards.
  - Cards sit in 3 columns on a wide screen, 2 on a medium one and 1 on a narrow one. Tab Desk always opens on the dashboard. `Alt+0` shows it from anywhere on the page.
- **Group sidebar.** Every open tab group with its color and tab count, plus an **Inbox** of ungrouped tabs.
  - Drag a group up or down to reorder it. The real tab groups move in Chrome's tab strip too (across windows as well). With a group focused, `Alt+↑` / `Alt+↓` does the same from the keyboard.
  - Click the chevron next to a group to list its tabs under it. Click a tab there to switch to it.
  - Drag the sidebar's right edge to make it wider or narrower (200 to 560 px) so long names fit. Double-click the edge to reset it. With the edge focused, the arrow keys resize it. The width is remembered.
- **Drag and drop.** Drag tabs and groups to put them where you want; Chrome's real tab strip follows (across windows too), and every open Tab Desk page and the side panel update at once. Every move can be undone from its toast.
  - **Tabs:** drag a tab on a dashboard card, in the Inbox row, on a group or Inbox page, or in the sidebar's tab lists. Drop it between two tabs (a line shows where) to put it there, in that tab's group or the Inbox. Drop it on a card, a sidebar group, the Inbox row or the sidebar's Inbox to add it to that group or ungroup it. On a group or Inbox page, dragging a selected tab takes all selected tabs along, and `Alt+↑` / `Alt+↓` moves the focused tab one place.
  - **Groups:** drag a card by its header (left or right of another card in the grid, above or below in one column) or a sidebar row.
  - With *Most urgent* or *Recently used*, cards and the tabs in them aren't in tab strip order, so a drop that sets an order switches the dashboard to *Tab strip order* to show the result.
- **Group detail.** The selected group's tabs with favicon, title, URL and badges (Active, Playing, Duplicate, Sleeping, Pinned). Rename, recolor, sort by site, collapse, ungroup, move or close tabs, alone or several at once.
- **Switch to group.** Expands the group, collapses the other groups in that window and opens its most recent tab.
- **Tidy tab strip (optional).** In **Settings** → *General* → *Tab strip*, turn on *Collapse other groups when I switch to a tab in a group* to keep only the active tab's group open in Chrome's tab bar. It applies however you switch (clicking in the tab bar, a shortcut or Tab Desk), only in that window, and switching to an ungrouped tab leaves the groups alone. Off by default.
- **Workspaces.** *Save & close* stores a group (name, color, URLs) and closes its tabs. *Restore* reopens it as a group later.
- **Command palette.** `Ctrl+K` (`⌘K` on Mac) on the Tab Desk page searches tabs, groups and workspaces:
  - `Enter` switches to a tab, shows a group, or restores a workspace
  - `Shift+Enter` on a group switches to it
  - `Ctrl+Backspace` closes a tab, or saves and closes a group
  - `Ctrl+M` moves a tab to another group, or to a new one if you type a name
  - type `>` to list commands (close duplicates, group Inbox by site, sleep other tabs)
- **Cleanup.** A duplicate-tab cleaner, and one-click *Group by site* for the Inbox.
- **AI summaries.** Every tab gets a one-sentence summary under its title, on the group page and on dashboard cards, written to your instructions (below). Each group gets a one-sentence summary too. Where a task stands is its stage on the board; there are no per-tab statuses.
  - *Summarize* on a group summarizes the group and each of its tabs. The sparkle on a tab summarizes that tab again. With *Summarize tabs automatically* on (the default), new and changed tabs are summarized in the background once the on-device model is ready.
  - Runs on your device by default with Chrome's built-in Gemini Nano (Chrome 138+ on desktop, with enough memory and disk). Chrome downloads the model once, on your first click. Nothing leaves your computer. Your instructions need Chrome's Prompt API; where only the Summarizer API is available, on-device summaries ignore their format.
  - Optionally use a cloud model with your own API key in **Settings** (bottom of the sidebar) → *General* → *Cloud*: **Gemini API** (key from Google AI Studio) or **Claude Haiku** (`claude-haiku-5-5`, key from the Claude Console). Keys are never stored as plain text; see [API keys](#api-keys). Before anything is sent to Google or Anthropic, Tab Desk asks once for that provider, and cloud summaries are marked *Gemini · cloud* or *Claude · cloud*.
  - Or use **Claude Code (local)**: Claude Code on your computer, with the account you're already signed in to it with, so there's no API key. Chrome extensions can't start programs, so a small helper (`native-host/`) runs `claude -p` for Tab Desk over Chrome native messaging. It never reads Claude Code's credentials. Install it once, then press **Test connection**; see [Claude Code helper](#claude-code-helper) below. Summaries made this way are marked *Claude Code*.
  - **How the prompt is built:** every tab summary starts with a fixed base prompt that asks for JSON in the order `facts`, `summary`. After it comes **one** set of detailed instructions, the most specific one that applies: a matching page rule, else the group's instructions, else the general instructions, else the built-in default. They replace each other; they don't add up. You can see the base prompt and the default instructions under **Settings** → *Summary instructions*.
  - **Custom instructions:** general instructions, instructions for a group (from its ⋯ menu, saved by group name), and **instructions for sites and pages**, all under **Settings** → *Summary instructions*, written in a short template (*This page is / Facts / Summary*). A rule matches a site (`github.com`), a page pattern on the address without `https://` (`*` is one part of the path, `**` is anything: `github.com/*/*` is a repo's home, `github.com/*/*/pulls` its pull request list, `github.com/*/*/pull/*` one pull request), or a `/regular expression/`. When several rules match, the most specific one is used (a page pattern beats a whole site). **Draft with AI** on a rule looks at a matching open tab and fills in the template for you to edit; *Insert template* gives the empty template. A tab row's rule button opens a new rule with the pattern filled in.
  - **Page fields (any site):** a rule can also list a few values to read from the page, one per line as `name: CSS selector` (add ` @attribute` to read an attribute, `name[]:` for every match, `name: label: Status` for the value next to a label). They're read by code and given to the AI first, as facts it can trust. **Test on an open tab** shows each value. Built-in presets do this for **GitHub pull requests** (any subpage) and **Actions runs**; turn them off, or copy one into a rule to change it.
  - **Usage:** **Settings** → *Usage* counts every AI call on this device for today, 7 or 30 days: calls and failures per provider, the tokens each provider reported, average time, and for Claude Code its own estimate of what the calls would cost at API prices (on a Pro or Max plan you aren't billed per call; they count toward your plan's limits). Kept for 90 days, never sent anywhere.
  - **Prompt log (debugging):** every prompt sent to the AI and its answer are kept in the extension (the last 30, never the API key). Open Tab Desk, right-click → *Inspect* → *Console*, and run `tabDeskAiLog()` for a list, `tabDeskAiLog(3)` for the full system prompt, input and answer of entry 3, or `tabDeskAiLog.clear()`. With the console level set to *Verbose*, each call is also printed as it happens.
  - A tab with a running watcher isn't summarized automatically while it's watched: the watcher reads it anyway, so a summary would only spend tokens. When the watcher stops with a result (met, needs you, failed) or is stopped, the tab is summarized once. Pressing Summarize still works any time.
  - Summaries are saved on this device by address, so they show again after a restart, and a page whose text hasn't changed isn't sent to the model again. Tabs Chrome hasn't loaded (asleep, or restored after a restart and not opened yet) show *Not loaded yet* and keep their last summary: the automatic refresh never loads them, and pressing Summarize loads each one in the background, reads it and puts it back to sleep (or leaves it loaded, with *Settings › Performance › Keep tabs loaded after Summarize loads them*). Pages Chrome won't let extensions read are summarized from their title and address.

Most actions can be undone from the toast that follows them.

## Install (unpacked)

1. Open `chrome://extensions` and turn on **Developer mode**.
2. Click **Load unpacked** and choose the `src/` folder.
3. Click the Tab Desk toolbar icon, or press `Alt+Shift+D`, to open the side panel. `Alt+Shift+F` opens the full page, and `Alt+Shift+K` opens it with the palette ready. Right-click the icon for *Open full dashboard*. You can change the shortcuts at `chrome://extensions/shortcuts`.

Requires Chrome 121 or later (AI summaries on-device need Chrome 138+). Permissions: `tabs` and `tabGroups` to read and manage tabs, `storage` for saved workspaces and settings, `favicon` to show site icons, `scripting` to read the text of a page you summarize, `sidePanel` for the side panel, `contextMenus` for the icon's right-click menu. Access to page content (`<all_urls>`), to the Gemini API and to the Claude API, and `nativeMessaging` (to talk to the Claude Code helper) are optional and only requested when you first use them.

### API keys

Your Gemini, Claude and Jev keys are kept in one of two places (**Settings** → *General* → *API keys*):

- **Your system keychain, through the helper** (recommended): macOS Keychain, Windows Credential Manager, or the Secret Service on Linux (GNOME Keyring or KWallet, through `secret-tool`; on Debian or Ubuntu `sudo apt install libsecret-tools`). The key goes to the [helper](#claude-code-helper) once, on stdin, and is never sent back: the helper makes the Gemini, Claude and Jev API calls and adds the key itself, only to that key's own API. Tab Desk never holds it. Press **Check keychain** (or **Move keys to keychain**) once the helper is installed.
- **Encrypted with a passphrase**, when the helper isn't installed: AES-GCM with a key derived from your passphrase (PBKDF2-SHA-256, 600,000 rounds). You unlock once each time Chrome starts; the unlocked key is kept in `chrome.storage.session`, which Chrome holds in memory only. Until you unlock, calls that need a key say so. There's no way to recover a forgotten passphrase: **Forget** it and paste your keys again.

Keys that older versions stored as plain text are flagged in Settings and moved (then wiped) as soon as there's a keychain or a passphrase. Chrome may keep old copies of deleted data on disk for a while, so consider making new keys in the provider's console and deleting the old ones.

### Claude Code helper

For **Settings** → *General* → *Cloud* → **Claude Code (local)**. You need [Node.js 18+](https://nodejs.org) and [Claude Code](https://claude.com/claude-code), signed in (`claude` works in a terminal). Settings shows the exact command with this copy's extension ID filled in. From this folder:

```sh
# macOS or Linux
./native-host/install.sh <extension-id>
# Windows (PowerShell)
powershell -ExecutionPolicy Bypass -File native-host\install.ps1 -ExtensionId <extension-id>
```

The script copies the helper to your user folder (`~/Library/Application Support/Tab Desk`, `~/.local/share/tab-desk` or `%LOCALAPPDATA%\TabDesk`), remembers where `node`, `claude` and (if you have it) `gh` are, and registers it with Chrome (and Chromium, Edge, Brave and Vivaldi where installed). Restart Chrome if Test connection still says the helper isn't installed. Remove it with `install.sh --uninstall` or `install.ps1 -Uninstall`.

For each summary the helper runs `claude -p --model <model> --output-format json --tools "" --strict-mcp-config --no-session-persistence --system-prompt-file <tmp>` in an empty temp folder, with the page text on stdin: no tools, no MCP servers, no project files, nothing saved. The model is `haiku` by default; any alias or full model name works. Usage counts toward the Claude account Claude Code is signed in to.

The helper also keeps your API keys in the system keychain and makes the API calls that need them (see [API keys](#api-keys)). If you installed the helper before, run the install script again to get this.

For a watched GitHub pull request or Actions run (see *GitHub through the gh CLI* above), the helper runs only `gh pr view <number> -R <owner/repo> --json …` or `gh run view <id> -R <owner/repo> --json …` (plus `--log-failed` for a failed run), with the repository and number checked first. It needs the [GitHub CLI](https://cli.github.com) signed in (`gh auth login`); claude isn't needed for this. If you installed the helper before, run the install script again to get this.

## Development

No build step. The code is plain ES modules:

| Path | What it does |
| --- | --- |
| `src/manifest.json` | Manifest V3 |
| `src/background.js` | Makes the toolbar icon open the side panel; opens or focuses the full Tab Desk page; collapses other groups on tab switch when that setting is on |
| `src/dashboard.html`, `.css`, `.js` | The Tab Desk page |
| `src/panel.html` | The side panel: the same page and code in a compact, dashboard-only mode |
| `src/lib/model.js` | Pure helpers: building the view model, duplicates, site grouping, fuzzy search |
| `src/lib/actions.js` | Every change made to real tabs, each returning an undo function |
| `src/lib/workspaces.js` | Saved workspaces in `chrome.storage.local` |
| `src/lib/tab-strip.js` | Tab strip settings and which groups to collapse when you switch tabs |
| `src/lib/fields.js` | Pure helpers for page fields and status rules: parsing, deciding the status, built-in GitHub presets |
| `src/lib/ai-core.js` | Pure AI helpers: settings, instructions, engine choice, prompts, Gemini and Claude requests and stream parsing, safe Markdown rendering |
| `src/lib/keys.js`, `src/lib/vault.js` | API keys: the system keychain through the helper, or encrypted with a passphrase (WebCrypto); moving old plain-text keys |
| `src/lib/helper.js` | Talking to the helper over native messaging, including API calls streamed through it |
| `src/lib/ai.js` | AI engines: on-device Summarizer API, Gemini API, Claude API, Claude Code through the helper, page text extraction, cache |
| `src/ai-ui.js` | Summarize buttons, summary cards, AI settings and instruction dialogs |
| `native-host/` | The helper (a Node.js native messaging host that runs `claude -p` and `gh`, and keeps API keys in the system keychain) and its install scripts for macOS, Linux and Windows |

```sh
npm test        # unit tests for src/lib/model.js (Node 20+)
npm run smoke   # loads the extension in Chromium via Playwright and drives the page
npm run smoke:ai  # AI summaries end to end, with a fake on-device model, fake Gemini and Claude endpoints, and the real Claude Code helper with a fake `claude`
```

`npm run smoke` needs the `playwright` package and a Chromium build available to it.
