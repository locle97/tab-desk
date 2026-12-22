// The agent guide and the projects' memory in storage. Shapes and rules: guide.js.

import { GUIDE_KEY, MEMORY_KEY, cleanGuide, projectKey, factsOf, addFacts, editFacts } from './guide.js';

export async function loadGuide() { return cleanGuide((await chrome.storage.local.get(GUIDE_KEY))[GUIDE_KEY]); }
export async function saveGuide(g) { const out = cleanGuide(g); await chrome.storage.local.set({ [GUIDE_KEY]: out }); return out; }
export async function loadMemory() { return (await chrome.storage.local.get(MEMORY_KEY))[MEMORY_KEY] || {}; }

let chain = Promise.resolve();
/** Read-modify-write, one at a time across the pages and the background page. */
function edit(fn) {
  const step = async () => {
    const all = await loadMemory();
    const out = fn(all);
    if (out !== all) await chrome.storage.local.set({ [MEMORY_KEY]: Object.fromEntries(Object.entries(out).filter(([, l]) => l.length)) });
  };
  const run = chain.then(() => (globalThis.navigator?.locks ? navigator.locks.request('tabdesk-memory', step) : step()));
  chain = run.catch(() => {});
  return run;
}

/** Keep what a run that just ended asked to remember, for its project. */
export async function learnFrom(run) {
  const facts = factsOf(run.result), key = projectKey(run.folder);
  if (facts.length && key) await edit(all => ({ ...all, [key]: addFacts(all[key], facts, run.name, run.endedAt || Date.now()) }));
}
/** Your changes from Settings: { folder: { edits, removed, added } }. */
export const applyMemory = changes => edit(all => Object.entries(changes).reduce((out, [k, c]) => ({ ...out, [k]: editFacts(out[k], c) }), all));
