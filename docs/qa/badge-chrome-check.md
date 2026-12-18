# Toolbar badge: real-Chrome check

The Tab Desk toolbar icon shows a red badge with the number of **task cards that need you**.
A card counts once, however many things on it need you. With nothing waiting, the badge is empty (no "0").

Code: `src/lib/badge.js` (`updateBadge`), `src/lib/board.js` (`cardNeedsYou`, `needsYouCount`), wired in `src/background.js`.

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
  console.log('badge text:', JSON.stringify(text), 'color:', color);
}
```

`getBadgeText` is only for reading the value back. Always also look at the real toolbar icon, which is the point of this check.

To go back to a clean state at any point: `await setData([], [])`.

Note: this overwrites any real watchers and runs in the profile. Use a throwaway Chrome profile, or save the originals first with `const saved = await chrome.storage.local.get(['watchers','agentRuns'])` and restore with `await chrome.storage.local.set(saved)`.

## 3. The four cases

Run each case on its own. Start each from the clean state (`await setData([], [])`).

### Case A: an agent needs you

```js
await setData([], [{ id: 'run-a', group: 'Docs site', status: 'needs_you' }]);
```

Expect: toolbar badge **1**, white number on a red (#d93025) background. Console prints `badge text: "1"`.

### Case B: a watcher is met and unseen

```js
await setData([{ id: 'w-b', group: 'Payments', state: 'met', seen: false }], []);
```

Expect: badge **1**, red. Console prints `"1"`.

Then check it clears once seen:

```js
await setData([{ id: 'w-b', group: 'Payments', state: 'met', seen: true }], []);
```

Expect: badge **empty** (no number).

### Case C: an agent run finished and is unseen

```js
await setData([], [{ id: 'run-c', group: 'Checkout', status: 'done', seen: false }]);
```

Expect: badge **1**, red. Console prints `"1"`.

Then check it clears once seen:

```js
await setData([], [{ id: 'run-c', group: 'Checkout', status: 'done', seen: true }]);
```

Expect: badge **empty**.

### Case D: a count of zero

```js
await setData([], []);
```

Expect: **no badge text at all**, just the plain icon. Console prints `badge text: ""`. A "0" on the icon is a failure.

Also try items that must not count, in one go:

```js
await setData(
  [{ id: 'w1', group: 'A', state: 'on' }, { id: 'w2', group: 'B', state: 'met', seen: true }],
  [{ id: 'r1', group: 'C', status: 'running' }, { id: 'r2', group: 'D', status: 'done', seen: true }]
);
```

Expect: badge **empty**. (A watcher that is still running, a met watcher you have seen, a running agent and a finished-and-seen agent do not need you.)

## 4. Extra checks (quick)

- **Counts cards, not items.** All on one card:
  ```js
  await setData([{ id: 'w', group: 'Same', state: 'met', seen: false }], [{ id: 'r', group: 'Same', status: 'needs_you' }]);
  ```
  Expect **1**, not 2. Then put the two on different groups (`group: 'One'` and `group: 'Two'`). Expect **2**.
- **Updates live.** Switching between the cases above without reloading the extension changes the badge each time.
- **Survives a restart.** Set Case A, then quit and reopen Chrome (or click reload on `chrome://extensions`). The badge shows **1** again after the service worker starts.

## 5. Pass / fail

Pass when every "Expect" above matches on the toolbar icon in real Chrome (not just in the console).
Fail, and report with a screenshot of the toolbar plus the console output, if the number is wrong, a "0" shows, the badge stays after the data is cleared, or the colour is not red.

Automated unit tests cover the same logic without Chrome: `node --test test/badge.test.js`.
