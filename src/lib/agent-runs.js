// Agent runs: starting, following, replying to, stopping and forgetting them, through the Claude Code
// helper (native-host/, "Agents"). The helper keeps each run's state in a file; this keeps a copy in
// chrome.storage.local (agentRuns) so every Tab Desk page and the side panel show it, and notifies you
// when a run finishes, needs you or fails. A Chrome alarm ("agents", every 30 s while a run works) asks
// the helper even with Tab Desk closed; an open page with a running run asks every few seconds.

import * as AI from './ai.js';
import {
  AGENTS_KEY, RUNS_KEY, FOLDERS_KEY, LIVE, MAX_RUNNING, MAX_AGENTS, DEFAULT_AGENTS, cleanAgents, folderBusy, buildTask, newRunId, mergeState, trimRuns, notification, askOf, waitsForYou,
} from './agents.js';
import { ALLOWED_KEY, addAllowed, ruleFor, rulesOf } from './allowed.js';
import { loadGuide, loadMemory, learnFrom } from './guide-store.js';
import { CONTEXT_KEY, contextFor } from './context.js';
import { cloudWork } from './work.js';
import { explainItems, buildSystem, projectKey } from './guide.js';

export const ALARM = 'agents';
export const WATCHING_KEY = 'chatWatching'; // session storage: { at, runs } of the chat you have in front of you
const HELPER_ROOM = 38000; // the helper takes 40,000 characters of instructions and task together

export async function loadAgents() { return cleanAgents((await chrome.storage.local.get(AGENTS_KEY))[AGENTS_KEY]); }
export async function saveAgents(list) { const out = cleanAgents(list); await chrome.storage.local.set({ [AGENTS_KEY]: out }); return out; }
export async function listRuns() { return (await chrome.storage.local.get(RUNS_KEY))[RUNS_KEY] || []; }
export async function loadFolders() { return (await chrome.storage.local.get(FOLDERS_KEY))[FOLDERS_KEY] || {}; }

let chain = Promise.resolve();
/** Read-modify-write of the run list, one at a time across the pages and the background page (both start and follow runs). */
function edit(fn) {
  const step = async () => {
    const list = await listRuns();
    const out = trimRuns(await fn(list));
    await chrome.storage.local.set({ [RUNS_KEY]: out });
    return out;
  };
  const run = chain.then(() => (globalThis.navigator?.locks ? navigator.locks.request('tabdesk-runs', step) : step()));
  chain = run.catch(() => {});
  return run;
}

class AgentError extends Error { constructor(message, code = 'other') { super(message); this.code = code; } }
const OLD_HELPER = 'The Claude Code helper is too old for agents. Run its install script again (Settings › General › Cloud › Claude Code › Install the helper).';

async function ask(msg, timeout = 60000) {
  const reply = await AI.helperRequest(msg, { timeout });
  if (reply?.ok) return reply;
  if (reply?.code === 'bad-request' && /Unknown request/.test(reply.message || '')) throw new AgentError(OLD_HELPER, 'host');
  throw new AgentError(reply?.message || 'The helper couldn’t do that.', reply?.code || 'other');
}

export async function ensureAlarm() { await chrome.alarms.create(ALARM, { delayInMinutes: 0.1, periodInMinutes: 0.5 }); }

let helperIs = null; // [major, minor] once asked
/** Throws when the helper is older than 1.<minor>. */
async function needHelper(min) {
  const fits = v => v[0] > 1 || (v[0] === 1 && v[1] >= min);
  if (helperIs && fits(helperIs)) return;
  helperIs = String((await ask({ type: 'ping' }, 40000)).version || '').split('.').map(Number);
  if (!fits(helperIs)) throw new AgentError(`This needs helper 1.${min}.0. Run its install script again (Settings › General › Cloud › Claude Code › Install the helper), then try again.`, 'host');
}
/** Images and long chats go to agents as files, which the helper takes since 1.8.0. Throws when it's older. */
export const needFiles = () => needHelper(8);

/** Is this folder there, and which repo is it? { exists, path, git, repo, branch, message }. */
export async function checkFolder(folder) { return ask({ type: 'agent-folder', folder }, 30000); }

/**
 * Start a run. A task can have several at once (up to MAX_RUNNING in all). o: { agent, group, groupId, task, items, folder, model, effort, branch (the PR's), repo, prUrl }.
 * itemId: the work item (work-run.js itemFor) it belongs to, so it shows in the card's chat.
 * For a chat (chat-run.js): prompt (the whole prompt; task stays the short words the card shows), level (what it may do this time), chat: true, chatId and files (images, see chatPrompt).
 * tree: { name, pr } for the card's worktree, or '' to work right in the folder (work-run.js startOnCard says which); not given, the run counts as one from before worktrees.
 * cloud: { branch, push, pr } to start it at claude.ai/code instead, from that branch.
 * Agents already working there are named in its instructions.
 * Returns the stored run. Throws AgentError with a plain message.
 */
export async function startRun(o) {
  const all = await listRuns(), running = all.filter(r => LIVE.has(r.status));
  if (!o.cloud && running.length >= MAX_RUNNING) throw new AgentError(`${MAX_RUNNING} agents are already working. Wait for one to finish, or stop one.`, 'busy');
  // An older helper would work right in the folder and not say so.
  if (o.cloud) await needHelper(15);
  else if (o.tree) await needHelper(14);
  const settings = await AI.getSettings();
  const a = o.agent;
  const effort = o.effort || a.effort || settings.claudeCodeEffort || 'medium';
  const id = newRunId();
  const [guide, memory] = await Promise.all([loadGuide(), loadMemory()]);
  // A chat's prompt has the card's context already (chatPrompt). Without files, an agent on an older helper still starts.
  const context = !o.prompt && o.itemId && (await chrome.storage.local.get(CONTEXT_KEY))[CONTEXT_KEY]?.[o.itemId];
  const kept = context && await needFiles().then(() => contextFor(context), () => null);
  const rawTask = o.prompt || [buildTask(o.task, { group: o.group, items: explainItems(guide, o.items, o.task) }), ...(kept?.lines || [])].join('\n'), rawFiles = o.files || kept?.files;
  // A cloud session gets words only: what goes along as files is written out, as far as there's room.
  const task = o.cloud ? inWords(rawTask, rawFiles, HELPER_ROOM - 1500 - buildSystem(a, guide, { folder: o.folder, memory: [], room: 0 }).length) : rawTask, files = o.cloud ? [] : rawFiles;
  // Memory gets what the rest leaves free, so a long guide never keeps an agent from starting.
  const system = room => buildSystem(a, guide, { folder: o.folder, memory: memory[projectKey(o.folder)] || [], room });
  const reply = o.cloud ? await ask({ type: 'cloud-start', run: {
    id, folder: o.folder, branch: o.cloud.branch, push: o.cloud.push, pr: !!o.cloud.pr, model: o.model || a.model, effort, level: o.level || a.level, name: a.name, group: o.group,
    system: system(HELPER_ROOM - 1500 - system(0).length - task.length), task,
  } }, 240000) : await ask({ type: 'agent-start', run: {
    id, folder: o.folder, model: o.model || a.model, effort, level: o.level || a.level, branch: o.branch || '', others: folderBusy(running, o.folder, o.tree?.name).map(r => r.name), ...(o.tree === undefined ? {} : { tree: o.tree }),
    system: system(HELPER_ROOM - system(0).length - task.length), task, cloudBranch: cloudWork(all, o.itemId, o.folder), asks: true, allow: rulesOf(await loadAllowed()), minutes: a.minutes, usd: a.usd, name: a.name, ...(files?.length ? { files } : {}),
  } }, 240000);
  const rec = mergeState({
    id, agentId: a.id, name: a.name, color: a.color, level: o.level || a.level, group: o.group, groupId: o.groupId ?? null, task: String(o.task).trim(), folder: o.folder,
    model: o.model || a.model, effort, minutes: a.minutes, usd: a.usd, prUrl: o.prUrl || '', ...(o.itemId ? { itemId: o.itemId } : {}), ...(kept ? { toldContext: kept.told } : {}), ...(o.chat ? { chat: true, talk: true, chatId: o.chatId || '' } : {}), created: Date.now(), seen: false,
  }, reply.run);
  await edit(list => [rec, ...list.filter(r => r.id !== id)]);
  if (o.repo && o.folder) {
    const f = await loadFolders();
    await chrome.storage.local.set({ [FOLDERS_KEY]: { ...f, [o.repo]: o.folder } });
  }
  if (!o.cloud) await ensureAlarm();
  return rec;
}

/** Texts that go with a prompt as files, written into it: a cloud session can't open files here. Pictures stay out. */
export function inWords(text, files = [], room = Infinity) {
  let out = text;
  for (const f of files || []) {
    const ref = `tabdesk-file:${f.name}`;
    if (f.text === undefined) { out = out.replaceAll(ref, 'an image that isn’t available in the cloud'); continue; }
    out = out.replaceAll(ref, `“${f.name}”, below`);
    const left = room - out.length - f.name.length - 60;
    // The end of a long chat is what counts.
    const body = f.text.length <= left ? f.text : left > 300 ? `(start cut)\n${f.text.slice(-left)}` : '(left out: too long)';
    out += `\n\n# ${f.name}\n${body}`;
  }
  return out;
}

/** What GitHub has for this folder's repo, and what the card's worktree (tree: its name) has besides: see work.js startBranch. */
export async function cloudBranches(folder, tree = '') { await needHelper(15); return ask({ type: 'cloud-branches', folder, tree }, 90000); }
/** Push the card's worktree to a branch, because you clicked it. */
export const cloudPush = (folder, tree, branch) => ask({ type: 'cloud-push', folder, tree, branch }, 150000);

/** Notify once per settled run (the id names the run and when it ended, so two pages make one notification). */
export async function notifyRun(run) {
  // You're looking at its chat: the answer is in front of you.
  const { [WATCHING_KEY]: w } = await chrome.storage.session.get(WATCHING_KEY).catch(() => ({}));
  if (run.talk && w && w.runs?.includes(run.id) && Date.now() - w.at < 15000) return;
  const { title, message } = notification(run);
  try {
    await chrome.notifications.create(`agent:${run.id}:${askOf(run)?.id || run.endedAt || 0}`, {
      type: 'basic', iconUrl: chrome.runtime.getURL('icons/icon128.png'), title, message: message || ' ', priority: waitsForYou(run) ? 2 : 1,
      buttons: [{ title: run.status === 'needs_you' ? 'Reply' : 'Open task' }],
    });
  } catch (e) { console.error('Notification failed', e); }
}
export const runOfNotification = id => String(id).split(':')[1] || '';

/**
 * Ask the helper about the runs that are working (and `ids`), store what changed, and notify for each run
 * that settled since. Stops the alarm when nothing works any more. Returns the run list.
 */
export async function refreshRuns({ ids = [], notify = true } = {}) {
  const list = await listRuns();
  const want = [...new Set([...list.filter(r => LIVE.has(r.status)).map(r => r.id), ...ids])];
  if (!want.length) { await chrome.alarms.clear(ALARM).catch(() => {}); return list; }
  let reply;
  try { reply = await ask({ type: 'agent-status', ids: want }, 30000); } catch (e) { console.warn('Agent status failed', e); return list; }
  const settled = [], asking = [];
  const out = await edit(cur => cur.map(r => {
    if (!want.includes(r.id)) return r;
    const st = reply.runs?.[r.id];
    if (st === null && LIVE.has(r.status)) return { ...r, status: 'failed', error: 'The helper no longer has this run.', endedAt: Date.now(), now: '' };
    if (!st || (st.updatedAt === r.updatedAt && st.status === r.status)) return r;
    const next = mergeState(r, st);
    if (next.asks.some(a => !r.asks?.some(b => b.id === a.id))) asking.push(next);
    if (LIVE.has(r.status) && !LIVE.has(next.status)) { next.seen = false; settled.push(next); }
    return next;
  }));
  for (const r of settled) await learnFrom(r).catch(e => console.warn('Couldn’t keep what the agent learned', e));
  if (notify) for (const r of [...asking.filter(askOf), ...settled]) await notifyRun(r);
  if (!out.some(r => LIVE.has(r.status))) await chrome.alarms.clear(ALARM).catch(() => {});
  return out;
}

/* ---------- permission questions ---------- */

/** What you always allow: [{ id, rules, label, kind, at }] (allowed.js). */
export async function loadAllowed() { return (await chrome.storage.local.get(ALLOWED_KEY))[ALLOWED_KEY] || []; }
const editAllowed = fn => navigator.locks.request('tabdesk-allowed', async () => chrome.storage.local.set({ [ALLOWED_KEY]: fn(await loadAllowed()) }));
export const dropAllowed = ids => editAllowed(list => list.filter(x => !ids.includes(x.id)));

/** Answer an agent's permission question. say: 'once' | 'always' | 'no'. Returns what "always" added to the list, or null. */
export async function answerAsk(runId, q, say, wide = false) {
  const reply = await ask({ type: 'agent-answer', run: runId, answer: { ask: q.id, say, wide } }, 30000);
  const rule = say === 'always' ? ruleFor(q, { wide }) : null;
  if (rule) await editAllowed(list => addAllowed(list, rule));
  await edit(list => list.map(r => (r.id === runId ? mergeState(r, reply.run) : r)));
  setTimeout(() => refreshRuns({ ids: [runId] }).catch(() => {}), 1000);
  return rule;
}

export async function stopRun(id) {
  const reply = await ask({ type: 'agent-stop', run: id });
  await edit(list => list.map(r => (r.id === id ? mergeState({ ...r, now: 'Stopping…' }, reply.run) : r)));
  setTimeout(() => refreshRuns({ ids: [id] }).catch(() => {}), 2500);
}

/** Continue a settled run with your reply: the same Claude Code session. */
export async function replyRun(id, text) {
  const list = await listRuns(), running = list.filter(r => LIVE.has(r.status));
  if (!list.find(r => r.id === id)?.cloud && running.length >= MAX_RUNNING) throw new AgentError(`${MAX_RUNNING} agents are already working. Wait for one to finish, or stop one.`, 'busy');
  const reply = await ask({ type: 'agent-reply', run: id, text }, 60000);
  await edit(list => list.map(r => (r.id === id ? mergeState({ ...r, seen: false, question: '', error: '' }, reply.run) : r)));
  await ensureAlarm();
}

/**
 * Say something to a run from the chat: a working agent reads it after its current step, otherwise its session continues.
 * o: { msgId, text, level, model, files }. Returns { joined } when it joined the answer it's working on.
 */
export async function sayRun(id, { msgId = '', text, level = '', model = '', files = [] }) {
  const list = await listRuns(), run = list.find(r => r.id === id);
  // An older helper would go on with the old model and not say so.
  if (model && run && model !== run.model) await needHelper(10);
  const others = folderBusy(list, run?.folder, run?.tree).filter(r => r.id !== id).map(r => r.name);
  const reply = await ask({ type: 'agent-say', run: id, msg: { id: msgId, text, level, ...(model ? { model } : {}), asks: true, allow: rulesOf(await loadAllowed()), others, cloudBranch: cloudWork(list, run?.itemId, run?.folder), ...(files.length ? { files } : {}) } }, 60000);
  await edit(cur => cur.map(r => (r.id === id ? mergeState({ ...r, ...(model ? { model } : {}), talk: true, seen: false, question: '', error: '' }, reply.run) : r)));
  if (!run?.cloud) await ensureAlarm();
  return { joined: !!reply.joined };
}

/** Agents saved before there was an Assistant get it once, first in the list. Deleting it later sticks. */
export async function addAssistant() {
  const got = await chrome.storage.local.get([AGENTS_KEY, 'assistantAdded']);
  if (got.assistantAdded) return;
  const list = got[AGENTS_KEY] && cleanAgents(got[AGENTS_KEY]);
  if (list && !list.some(a => a.id === 'assistant' || a.name.toLowerCase() === 'assistant') && list.length < MAX_AGENTS) await saveAgents([DEFAULT_AGENTS[0], ...list]);
  await chrome.storage.local.set({ assistantAdded: true });
}

/** Remove a card's worktree. Throws, with the reason, when it stays (uncommitted changes, a session in it). Returns { branch }, which is kept. */
export const removeTree = (folder, name) => ask({ type: 'tree-remove', folder, name }, 6 * 60000);

/** Forget a run (Dismiss). An old run's worktree is removed unless it has uncommitted changes. Returns { kept, branch }. */
export async function dismissRun(id) {
  let res = { kept: '', branch: '' };
  try { res = await ask({ type: 'agent-remove', run: id }, 90000); } catch (e) { if (e.code === 'busy') throw e; console.warn('Removing the run failed', e); }
  await edit(list => list.filter(r => r.id !== id));
  return res;
}

/** A task was renamed: its runs follow (those of the work item, or all of that name when it had none). */
export const renameRuns = (from, to) => edit(list => list.map(r => (r.group === from ? { ...r, group: to } : r)));

/** Mark runs resolved: their card stops telling about them. on = false takes it back. */
export const resolveRuns = (ids, on = true) => edit(list => list.map(r => (!ids.includes(r.id) || (on && LIVE.has(r.status)) ? r : { ...r, seen: true, resolvedAt: on ? Math.max(Date.now(), r.endedAt || 0) : 0 })));
/** Runs that belonged to a card's to-dos now belong to the card: [{ runId, itemId, resolved }]. */
export const adoptRuns = links => edit(list => list.map(r => { const l = links.find(x => x.runId === r.id); return l ? { ...r, itemId: r.itemId || l.itemId, ...(l.resolved && !LIVE.has(r.status) ? { seen: true, resolvedAt: Math.max(Date.now(), r.endedAt || 0) } : {}) } : r; }));
export const markSeen = id => edit(list => list.map(r => (r.id === id ? { ...r, seen: true } : r)));
