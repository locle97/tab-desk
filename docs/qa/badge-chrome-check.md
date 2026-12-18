# Toolbar badge: real-Chrome check

The Tab Desk toolbar icon shows a badge with the number of **task cards that need you**.
A card counts once, however many things on it need you. With nothing waiting, the badge is empty (no "0").

Colour: **red** (#d93025) if any counted card has failing CI, else **orange** (#e8710a) if any agent run is `needs_you`, else **blue** (#1a73e8, a watcher changed or an agent finished). Hovering the icon shows a tooltip with one line per counted card, `<group>: <reason>` (reasons: `CI failed`, `agent needs you`, `watcher changed`, `agent finished`). With nothing counted the tooltip is just `Tab Desk`.

Code: `src/lib/badge.js` (`updateBadge`, `nextNeedsYou`), `src/lib/board.js` (`cardNeedsYou`, `needsYouCount`), wired in `src/background.js`.

## 1. Load the unpacked extension

1. Open `chrome://extensions` in Chrome 121 or newer.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and pick the repo's `src` folder (the one holding `manifest.json`), not the repo root.
4. Pin Tab Desk to the toolbar (puzzle-piece menu → pin) so the badge is visible.
5. On the Tab Desk card, click the **service worker** link. This opens the service worker console (DevTools). Keep it open for the steps below.
   - If the link says "inactive", click it anyway, or reload the extension first.
   - If you reload the extension later, the console closes. Click the link again.

Tip: close any open Tab Desk dashboard or side panel while you test. Opening a card there can mark it as seen and lower the badge, which is correct behaviour but confuses the check.

## 2. Put data into storage

The badge reads two `chrome.storage.local` keys, `watchers` and `agentRuns`, and groups them by each item's `group` (the card name).

Paste this helper once into the service worker console. It replaces both keys, then reads the badge back:

```js
async function setData(watchers, agentRuns) {
  await chrome.storage.local.set({ watchers, agentRuns });
  await new Promise(r => setTimeout(r, 300)); // storage change -> badge refresh
  const text = await chrome.action.getBadgeText({});
  const color = await chrome.action.getBadgeBackgroundColor({});
  const title = await chrome.action.getTitle({});
  console.log('badge text:', JSON.stringify(text), 'color:', color, 'title:', JSON.stringify(title));
}
```

`getBadgeText`, `getBadgeBackgroundColor` and `getTitle` are only for reading the value back. Always also look at the real toolbar icon, which is the point of this check.

To go back to a clean state at any point: `await setData([], [])`.

Note: this overwrites any real watchers and runs in the profile. Use a throwaway Chrome profile, or save the originals first with `const saved = await chrome.storage.local.get(['watchers','agentRuns'])` and restore with `await chrome.storage.local.set(saved)`.

## 3. The cases

Run each case on its own. Start each from the clean state (`await setData([], [])`).

### Case A: an agent needs you

```js
await setData([], [{ id: 'run-a', group: 'Docs site', status: 'needs_you' }]);
```

Expect: toolbar badge **1**, white number on an **orange** (#e8710a) background (console colour `[232, 113, 10, 255]`). Console prints `badge text: "1"`. Hover tooltip: `Docs site: agent needs you`.

### Case B: a watcher is met and unseen

```js
await setData([{ id: 'w-b', group: 'Payments', state: 'met', seen: false }], []);
```

Expect: badge **1**, **blue** (#1a73e8). Console prints `"1"`. Hover tooltip: `Payments: watcher changed`.

Then check it clears once seen:

```js
await setData([{ id: 'w-b', group: 'Payments', state: 'met', seen: true }], []);
```

Expect: badge **empty** (no number), tooltip back to `Tab Desk`.

### Case C: an agent run finished and is unseen

```js
await setData([], [{ id: 'run-c', group: 'Checkout', status: 'done', seen: false }]);
```

Expect: badge **1**, **blue**. Console prints `"1"`. Hover tooltip: `Checkout: agent finished`.

Then check it clears once seen:

```js
await setData([], [{ id: 'run-c', group: 'Checkout', status: 'done', seen: true }]);
```

Expect: badge **empty**.

### Case D: a count of zero

```js
await setData([], []);
```

Expect: **no badge text at all**, just the plain icon, tooltip `Tab Desk`. Console prints `badge text: ""`. A "0" on the icon is a failure.

Also try items that must not count, in one go:

```js
await setData(
  [{ id: 'w1', group: 'A', state: 'on' }, { id: 'w2', group: 'B', state: 'met', seen: true }],
  [{ id: 'r1', group: 'C', status: 'running' }, { id: 'r2', group: 'D', status: 'done', seen: true }]
);
```

Expect: badge **empty**. (A watcher that is still running, a met watcher you have seen, a running agent and a finished-and-seen agent do not need you.)

### Case E: CI fails on a grouped PR tab (red), and red wins

CI comes from a **real Chrome tab group**, not from the helper above. A card's name is its tab group's title, and a PR tab in the group is matched to the cached PR data in `storage.local` key `prBadges`, entry `<owner/repo lowercase>#<number>`, field `data.ci.state`.

1. Start clean: `await setData([], [])`.
2. Open a GitHub PR tab, e.g. `https://github.com/octo/demo/pull/7`. Group it (right-click the tab → **Add tab to new group**) and name the group `Release`.
3. Fake a failing CI result for that PR:
   ```js
   await chrome.storage.local.set({ prBadges: { 'octo/demo#7': { data: { ci: { state: 'fail' } } } } });
   await new Promise(r => setTimeout(r, 800)); // tab/prBadges events are debounced
   console.log(await chrome.action.getBadgeText({}), await chrome.action.getBadgeBackgroundColor({}), await chrome.action.getTitle({}));
   ```
   Expect: badge **1**, **red** (#d93025, `[217, 48, 37, 255]`). Hover tooltip: `Release: CI failed`.
4. Red wins. Add an agent that needs you on a **different** card, and a changed watcher on a third:
   ```js
   await setData([{ id: 'w-f', group: 'Payments', state: 'met', seen: false }], [{ id: 'run-f', group: 'Docs site', status: 'needs_you' }]);
   ```
   Expect: badge **3**, still **red** (not orange or blue). Tooltip has three lines, in any order: `Release: CI failed`, `Docs site: agent needs you`, `Payments: watcher changed`.
5. Same card: put the `needs_you` run on group `Release` too (`group: 'Release'`). Expect the card counts once, tooltip line for `Release` shows `CI failed`, badge stays red.
6. Clear: `await chrome.storage.local.remove('prBadges'); await setData([], [])`. Expect badge **empty**, tooltip `Tab Desk`. Ungroup or close the PR tab when done.

If the PR tab is not in a titled group, or its repo/number does not match the `prBadges` key, it must **not** count. Check by renaming the group to something else and confirming the card name in the tooltip follows.

### Case F: hover tooltip lists each counted card

```js
await setData(
  [{ id: 'w1', group: 'Payments', state: 'met', seen: false }],
  [{ id: 'r1', group: 'Docs site', status: 'needs_you' }, { id: 'r2', group: 'Checkout', status: 'done', seen: false }]
);
```

Expect: badge **3**, **orange** (an agent needs you, no CI failure). Move the mouse over the toolbar icon and wait about a second. The real tooltip shows one line per counted card, each as `<group>: <reason>`:

```
Payments: watcher changed
Docs site: agent needs you
Checkout: agent finished
```

Check: every counted card appears exactly once, with its group name and the right reason; unseen/non-counting items (e.g. a `running` agent) are absent; console `title:` matches the tooltip. Then `await setData([], [])` and hover again: tooltip is just `Tab Desk`.

### Case G: "Next thing that needs me" (Alt+Shift+N and the right-click item)

Both the shortcut and the toolbar icon's right-click menu item **Next thing that needs me** (id `open-next-needs-you`) open the **oldest** waiting card in the dashboard. Age is the earliest of a run's `updatedAt`/`endedAt` or a watcher's `lastChange`; a card with no timestamp sorts last.

Setup needs real tab groups, because the card is opened by its tab group:

1. Start clean: `await setData([], [])`. Close any open dashboard.
2. Make two tab groups in one window (any tabs): name one `Older` and the other `Newer`.
3. Make two waiting cards of different ages (older first):
   ```js
   const now = Date.now();
   await setData([], [
     { id: 'run-old', group: 'Older', status: 'needs_you', updatedAt: now - 2 * 3600e3 },
     { id: 'run-new', group: 'Newer', status: 'needs_you', updatedAt: now - 5 * 60e3 },
   ]);
   ```
   Expect badge **2**, orange.
4. Press **Alt+Shift+N**. Expect the dashboard opens on the card `Older` (not `Newer`). Close the dashboard tab.
5. Right-click the toolbar icon and choose **Next thing that needs me**. Expect the same: the dashboard opens on `Older`.
6. Swap the ages (`Older` gets `now - 5 * 60e3`, `Newer` gets `now - 2 * 3600e3`) and repeat steps 4 and 5. Expect `Newer` to open first now. This proves it is age, not list order.
7. Mixed kinds: make `Older` a watcher instead: `await setData([{ id: 'w-o', group: 'Older', state: 'met', seen: false, lastChange: now - 3 * 3600e3 }], [{ id: 'run-new', group: 'Newer', status: 'needs_you', updatedAt: now - 5 * 60e3 }])`. Expect `Older` opens first.
8. Group closed: close the `Older` tab group, then press Alt+Shift+N. Expect the plain dashboard opens (no crash, no error in the service worker console).
9. If Alt+Shift+N does nothing, check `chrome://extensions/shortcuts`: Tab Desk's "next thing that needs me" must be bound to Alt+Shift+N (another extension may hold it).

**Nothing waiting:** `await setData([], [])`, close the dashboard, then press Alt+Shift+N and also use the right-click item. Expect a Chrome **notification** from Tab Desk each time saying nothing is waiting, and **no** dashboard opens. (If notifications are off for Chrome in the OS, turn them on, or nothing is visible.)

A seen item must behave the same: `await setData([{ id: 'w', group: 'Older', state: 'met', seen: true }], [])` gives the notification and no dashboard.

## 4. Extra checks (quick)

- **Counts cards, not items.** All on one card:
  ```js
  await setData([{ id: 'w', group: 'Same', state: 'met', seen: false }], [{ id: 'r', group: 'Same', status: 'needs_you' }]);
  ```
  Expect **1**, not 2 (orange: an agent needs you). Then put the two on different groups (`group: 'One'` and `group: 'Two'`). Expect **2**.
- **Updates live.** Switching between the cases above without reloading the extension changes the badge each time.
- **Survives a restart.** Set Case A, then quit and reopen Chrome (or click reload on `chrome://extensions`). The badge shows **1** again after the service worker starts.

## 5. Pass / fail

Pass when every "Expect" above matches on the toolbar icon in real Chrome (not just in the console).
Fail, and report with a screenshot of the toolbar plus the console output, if the number is wrong, a "0" shows, the badge stays after the data is cleared, the colour is wrong (orange for a needs_you agent, red for failing CI and when both happen, blue otherwise), or the tooltip does not list each counted card as `<group>: <reason>`, or Alt+Shift+N / the menu item opens the newer card first, or nothing-waiting opens a dashboard instead of showing a notification.

Automated unit tests cover the same logic without Chrome: `node --test test/badge.test.js`.
