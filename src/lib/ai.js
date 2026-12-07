// AI summaries: settings, page text extraction, saved tab insights (one-sentence summary + status),
// the on-device engines (Chrome's built-in Prompt API, falling back to the Summarizer API; both Gemini Nano)
// and the optional cloud engine (Gemini API or Claude API with the user's own key, or Claude Code on this
// computer through a native messaging helper).
// Runs in the Tab Desk pages, and in the service worker for watchers (cloud engines there; the on-device
// model only where Chrome offers it, else watch.js hands the check to an open Tab Desk page).

import {
  DEFAULT_SETTINGS, normalizeSettings, instructionsFor, watchRuleFor, chooseEngine, cleanText, langCode,
  isReadableUrl, notLoaded, tabPrompt, groupPrompt, localContext, geminiRequest, parseSse, geminiError,
  baseTabPrompt, tabInstructionBlock, draftPrompt, cleanDraft, pickInstructions, INSTRUCTION_TEMPLATE, DEFAULT_TAB_INSTRUCTIONS,
  cacheKey, fnv, pruneCache, mergeRemote, ON_DEVICE_LANGS, MAX_GROUP_TABS, INSIGHT_SCHEMA, parseInsight, oneSentence,
  insightKey, groupKey, INSIGHT_TTL, INSIGHT_MAX, headTail, PROMPT_VERSION, contentSig,
  previousBlock, tabUserText,
  CLOUDS, cloudModel, cloudConsent, consentKey, claudeRequest, claudeHeaders, parseClaudeSse, claudeError,
  cloudReady, CLAUDE_CODE_HOST, claudeCodeRequest, claudeCodeError, addUsage,
} from './ai-core.js';
import { fieldPlanFor, foundAny, factsLine, fieldsBlock } from './fields.js';
import { JEV_URL, JEV_ORIGINS, jevThreshold, JEV_BUDGET, JEV_USD_PER_TOKEN, jevRequest, jevStageRequest, JEV_STAGE_VERDICTS, parseJev, jevError, reasonPrompt, stageReasonPrompt, reasonOf, notYetLine } from './jev.js';
import { cleanPick, readerFor, readerSpec, snapOf, lineDiff, changesText, WATCH_HEAD_SHARE } from './reading.js';
import { pageBlocks, stagePrompt, watchPrompt, parseVerdict, STAGE_SCHEMA, WATCH_SCHEMA, VERDICTS, WATCH_STATES } from './stage-ai.js';

const SETTINGS_KEY = 'aiSettings';
const API_KEY = 'aiGeminiKey';
const CLAUDE_KEY = 'aiClaudeKey';
const keyName = cloud => (cloud === 'claude' ? CLAUDE_KEY : API_KEY);
const CACHE_KEY = 'aiCache';
const INSIGHTS_KEY = 'aiTabInsights';
const GROUP_INSIGHTS_KEY = 'aiGroupInsights';
export const PAGE_ORIGINS = ['<all_urls>'];

export class AiError extends Error {
  constructor(message, code = 'other') { super(message); this.code = code; }
}

/* ---------- settings + key ---------- */

export async function getSettings() {
  const r = await chrome.storage.local.get(SETTINGS_KEY);
  return normalizeSettings(r[SETTINGS_KEY]);
}

export async function saveSettings(patch) {
  const cur = await getSettings();
  const next = normalizeSettings({ ...cur, ...patch });
  await chrome.storage.local.set({ [SETTINGS_KEY]: next });
  return next;
}

/**
 * API keys (cloud: 'gemini' | 'claude') are kept in storage.local only, never storage.sync, so they stay
 * on this device.
 */
export async function getApiKey(cloud = 'gemini') {
  const k = keyName(cloud);
  const r = await chrome.storage.local.get(k);
  return typeof r[k] === 'string' ? r[k] : '';
}

export async function setApiKey(key, cloud = 'gemini') {
  key = String(key || '').trim();
  if (key) await chrome.storage.local.set({ [keyName(cloud)]: key });
  else {
    await chrome.storage.local.remove(keyName(cloud));
    await saveSettings({ [consentKey(cloud)]: 0 });
  }
}

/** The Jev (TypeSafe) API key, kept like the other keys: this device only. */
const JEV_KEY = 'aiJevKey';
export async function getJevKey() { const r = await chrome.storage.local.get(JEV_KEY); return typeof r[JEV_KEY] === 'string' ? r[JEV_KEY] : ''; }
export async function setJevKey(key) {
  key = String(key || '').trim();
  if (key) await chrome.storage.local.set({ [JEV_KEY]: key });
  else await chrome.storage.local.remove(JEV_KEY);
}
export { JEV_ORIGINS };

export function onSettingsChanged(cb) {
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (changes[SETTINGS_KEY] || changes[API_KEY] || changes[CLAUDE_KEY])) cb();
  });
}

export { DEFAULT_SETTINGS, instructionsFor, pickInstructions, baseTabPrompt, INSTRUCTION_TEMPLATE, DEFAULT_TAB_INSTRUCTIONS };

/* ---------- page access ---------- */

export const hasPageAccess = () => chrome.permissions.contains({ origins: PAGE_ORIGINS });

/**
 * Ask for permission to read page text. Chrome only shows the prompt during a user gesture,
 * so call this first thing in a click handler, before any other await.
 */
export const requestPageAccess = () => chrome.permissions.request({ origins: PAGE_ORIGINS }).catch(() => false);

export const revokePageAccess = () => chrome.permissions.remove({ origins: PAGE_ORIGINS }).catch(() => false);

/* ---------- extraction ---------- */

// Runs inside the page. Must be self-contained. how (optional, for watchers and stage checks, see reading.js):
//   { sels: [css], reader: { roots, strip, busy } } read only a picked element (the first selector that
//   matches), else only a built-in reader's parts of the page; when neither is on the page, the whole page.
function extractInPage(how = null) {
  const sels = how?.sels || [];
  const reader = how?.reader || null;
  const first = list => { for (const s of list) { try { const el = document.querySelector(s); if (el) return el; } catch {} } return null; };
  let picked = null, readerHit = false, busy = null;
  if (sels.length) picked = first(sels);
  // Prefer the page's main area. (Not the first <article>: on apps like GitHub that can be a single
  // comment, which hides the pull request's own state.)
  let pick = picked || null;
  if (!pick && reader?.roots?.length) {
    const box = document.createElement('div');
    for (const r of reader.roots) {
      let all = [];
      try { all = [...document.querySelectorAll(r.sel)]; } catch {}
      // Not a part that sits inside one already taken (a timeline item inside the header).
      all = all.filter(el => ![...box.children].some(c => c._src?.contains(el)));
      for (const el of (r.last ? all.slice(-r.last) : all.slice(0, 1))) { const c = el.cloneNode(true); c._src = el; box.append(c, document.createTextNode('\n')); }
    }
    if (box.children.length) { pick = box; readerHit = true; }
  }
  if (!pick) pick = document.querySelector('main, [role=main]') || document.querySelector('article') || document.body;
  if (reader?.busy) {
    let re = null;
    try { re = new RegExp(reader.busy.label, 'i'); } catch {}
    busy = false;
    for (const el of document.querySelectorAll(reader.busy.sel)) {
      const v = (el.getAttribute('aria-label') || el.getAttribute('title') || el.textContent || '').replace(/\s+/g, ' ').trim();
      if (re && re.test(v) && (el.offsetParent || el.getClientRects().length)) { busy = true; break; }
    }
  }
  let text = '';
  if (pick) {
    const clone = pick === document.body || pick.isConnected ? pick.cloneNode(true) : pick;
    for (const s of reader?.strip || []) { try { clone.querySelectorAll(s).forEach(n => n.remove()); } catch {} }
    // Icons carry state that text alone misses (a green check next to a reviewer, a yellow dot on a
    // running check). Turn each icon into a short text label before anything is removed: its own
    // label or tooltip if it has one, else what its icon name and color mean.
    const ICON_MEANING = { 'check': 'passed/approved', 'check-circle': 'passed/approved', 'check-circle-fill': 'passed/approved',
      'x': 'failed', 'x-circle': 'failed', 'x-circle-fill': 'failed', 'stop': 'failed', 'dot-fill': 'pending', 'dot': 'pending',
      'clock': 'waiting', 'hourglass': 'waiting', 'sync': 'in progress', 'skip': 'skipped', 'skip-fill': 'skipped',
      'file-diff': 'changes requested', 'request-changes': 'changes requested', 'eye': 'review requested', 'comment': 'commented',
      'git-merge': 'merged', 'git-pull-request': 'open pull request', 'git-pull-request-closed': 'closed pull request',
      'git-pull-request-draft': 'draft pull request', 'issue-opened': 'open issue', 'issue-closed': 'closed issue',
      'alert': 'warning', 'alert-fill': 'warning', 'blocked': 'blocked', 'circle-slash': 'blocked', 'lock': 'locked' };
    const COLOR = { success: 'green', danger: 'red', attention: 'yellow', severe: 'orange', done: 'purple', accent: 'blue', open: 'green', closed: 'red' };
    const iconText = el => {
      const own = (el.getAttribute('aria-label') || el.querySelector?.('title')?.textContent || el.getAttribute('title') || el.getAttribute('alt') || '').replace(/\s+/g, ' ').trim();
      const cls = `${el.getAttribute('class') || ''} ${el.parentElement?.getAttribute('class') || ''}`;
      const name = /octicon-([a-z0-9-]+?)(?:-\d+)?(?=\s|$)/.exec(cls)?.[1] || '';
      const color = Object.entries(COLOR).find(([k]) => new RegExp(`(color-fg-|fgColor-|text-|-)${k}\\b`).test(cls))?.[1] || '';
      const spinning = /anim-rotate|spinner|animate-spin/.test(cls);
      const meaning = own || ICON_MEANING[name] || (spinning ? 'in progress' : '');
      if (!meaning || meaning.length > 80) return '';
      return ` [icon: ${meaning}${color && !own ? `, ${color}` : ''}] `;
    };
    // Short labels on elements with no visible text (icon buttons, status links).
    clone.querySelectorAll('[aria-label]:not(svg):not(img)').forEach(el => {
      if (!el.textContent.trim()) { const v = el.getAttribute('aria-label').trim(); if (v && v.length <= 80) el.append(` [${v}] `); }
    });
    clone.querySelectorAll('svg, img, [role=img]').forEach(el => {
      if (el.closest('svg') && el.closest('svg') !== el) return;
      // An icon on a button that has its own text or label is decoration ("Close pull request",
      // the check on a "Copy" button), and reading it as state would mislead the AI.
      const btn = el.parentElement?.closest('button, [role=button], a[role=menuitem], clipboard-copy, summary');
      if (btn && (btn.getAttribute('aria-label') || btn.textContent.trim())) { el.remove(); return; }
      const t = el.tagName === 'IMG' && !el.getAttribute('alt') ? '' : iconText(el);
      el.replaceWith(document.createTextNode(t));
    });
    // Drop page chrome, but keep <form> and in-page <header>: apps put real state in them
    // (GitHub's merge box and review status, a PR's title and Open/Merged badge).
    clone.querySelectorAll('nav, footer, aside, script, style, noscript, template, svg, iframe, textarea, select, dialog, [role=navigation], [role=contentinfo], [role=dialog], [role=menu], [popover]:not(tool-tip), [aria-hidden=true], [hidden]').forEach(n => n.remove());
    // innerText needs layout; a detached clone has none, so fall back to textContent with block breaks.
    clone.querySelectorAll('p, li, h1, h2, h3, h4, h5, h6, br, div, section, tr, header, form').forEach(n => n.append('\n'));
    text = clone.textContent || '';
    if (!picked && !readerHit && text.trim().length < 50 && document.body) text = document.body.innerText || text;
  }
  // Short status signals the page shows on badges and in status areas, e.g. GitHub's
  // "Status: Merged", "Review required", "All checks have passed". Put first so they're never cut off.
  const seen = new Set();
  const states = [];
  const sel = '[title^="Status:" i], .State, [class*="StateLabel"], [data-testid*="state" i], [data-status], [aria-label^="Status" i], .merge-status-list .status-heading, .mergeability-details .status-heading, .branch-action-item .status-heading, [class*="MergeBox"] h3, [class*="mergeBox"] h3';
  for (const el of document.querySelectorAll(sel)) {
    const v = (el.getAttribute('title') || el.getAttribute('aria-label') || el.textContent || '').replace(/\s+/g, ' ').trim();
    if (v && v.length <= 120 && !seen.has(v.toLowerCase())) { seen.add(v.toLowerCase()); states.push(v); }
    if (states.length >= 8) break;
  }
  const desc = document.querySelector('meta[name=description], meta[property="og:description"]')?.content || '';
  // A picked element is read alone: no page-wide badges or description around it.
  if (picked) return { title: document.title, lang: document.documentElement.lang || '', desc: '', states: [], text: text.slice(-120000), picked: true, pickLost: false, busy };
  return { title: document.title, lang: document.documentElement.lang || '', desc, states, text: text.slice(0, 120000), picked: false, pickLost: sels.length > 0, readerHit, busy };
}

// Runs inside the page. Must be self-contained. Reads the page fields of a rule (see fields.js) from the
// live page, so text needs no clean-up: innerText of a live element is what the person sees.
function extractFieldsInPage(fields) {
  const MAXV = 200, MAXL = 20;
  const clean = s => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, MAXV);
  const textOf = el => clean(el.innerText ?? el.textContent);
  const visible = el => !!(el.offsetParent || el.getClientRects?.().length) || el.tagName === 'META' || el.tagName === 'LINK';
  const byLabel = label => {
    const want = label.trim().toLowerCase().replace(/:$/, '');
    const out = [];
    const all = document.querySelectorAll('dt, th, label, span, div, p, strong, b, h1, h2, h3, h4, h5, h6, td, li');
    for (const el of all) {
      if (el.childElementCount > 2) continue;
      const own = clean(el.textContent).toLowerCase().replace(/:$/, '');
      if (own !== want || !visible(el)) continue;
      // The value is the next element (a <dd>, the next cell, the next span), else the rest of the parent's text.
      let v = '';
      let sib = el.nextElementSibling;
      while (sib && !v) { v = textOf(sib); sib = sib.nextElementSibling; }
      if (!v && el.parentElement) {
        const whole = textOf(el.parentElement);
        v = clean(whole.slice(whole.toLowerCase().indexOf(want) + want.length).replace(/^\s*:?\s*/, ''));
      }
      if (v) out.push(v);
      if (out.length >= MAXL) break;
    }
    return out;
  };
  const values = {};
  for (const f of fields || []) {
    let found = [];
    try {
      if (f.kind === 'label') found = byLabel(f.label);
      else {
        for (const el of document.querySelectorAll(f.selector)) {
          if (!f.attr && !visible(el)) continue;
          const v = f.attr ? clean(el.getAttribute(f.attr)) : textOf(el);
          if (v && !found.includes(v)) found.push(v);
          if (found.length >= (f.list ? MAXL : 1)) break;
        }
      }
    } catch {}
    values[f.name] = f.list ? found : (found[0] || '');
  }
  return values;
}

/** Read a rule's page fields from an open tab, for the "Test" button in Settings. */
export async function readFields(tab, fields) {
  const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: extractFieldsInPage, args: [fields] });
  return { title: tab.title || '', url: tab.url || '', ...(res?.result || {}) };
}

/**
 * Read a tab's text. Never reloads sleeping tabs. Returns {title, url, lang, text, readable, reason}.
 */
export async function extractTab(tab, { access, fields = null, how = null }) {
  const url = tab.url || tab.pendingUrl || '';
  const base = { title: tab.title || url, url, lang: '', text: '', readable: false, reason: '' };
  if (tab.incognito) return { ...base, reason: 'incognito' };
  if (!isReadableUrl(url)) return { ...base, reason: 'restricted' };
  if (notLoaded(tab)) return { ...base, reason: 'sleeping' };
  if (!access) return { ...base, reason: 'no-access' };
  try {
    const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: extractInPage, args: [how] });
    const r = res?.result;
    if (!r) return { ...base, reason: 'failed' };
    const states = Array.isArray(r.states) && r.states.length ? `Page state: ${r.states.join(' · ')}` : '';
    const all = cleanText([states, r.desc, r.text].filter(Boolean).join('\n\n'));
    const text = all.length <= 100000 ? all : r.picked ? all.slice(-100000) : all.slice(0, 100000);
    let values = null;
    if (fields?.length) {
      try {
        const [fr] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: extractFieldsInPage, args: [fields] });
        values = fr?.result || null;
      } catch {}
    }
    const seen = { picked: !!r.picked, pickLost: !!r.pickLost, readerHit: !!r.readerHit, busy: typeof r.busy === 'boolean' ? r.busy : null };
    return { ...base, title: r.title || base.title, lang: langCode(r.lang), text, readable: text.length > 0, reason: text ? '' : 'empty', ...seen, ...(values ? { fields: values } : {}) };
  } catch {
    return { ...base, reason: 'restricted' };
  }
}

/* ---------- saved insights ---------- */
// Tab insights are keyed by URL (without #hash) so a summary shows again for the same page after a
// restart. Group insights are keyed by group name, like group instructions.

let insights = null, groupInsights = null;
const dirtyTabs = new Set(), dirtyGroups = new Set(); // keys changed here and not yet seen in storage
const listeners = new Set();
export function onInsightsChanged(cb) { listeners.add(cb); }
const emit = () => listeners.forEach(cb => { try { cb(); } catch {} });

export async function loadInsights() {
  if (!insights) {
    const r = await chrome.storage.local.get([INSIGHTS_KEY, GROUP_INSIGHTS_KEY]);
    insights = r[INSIGHTS_KEY] || {};
    groupInsights = r[GROUP_INSIGHTS_KEY] || {};
    chrome.storage.onChanged.addListener(onStorageChanged);
  }
  return { insights, groupInsights };
}
export const tabInsight = url => insights?.[insightKey(url)] || null;
export const groupInsight = name => groupInsights?.[groupKey(name)] || null;

// Another Tab Desk page (the full page, or a side panel) saved summaries: show them here.
function onStorageChanged(changes, area) {
  if (area !== 'local' || !insights) return;
  let resave = false, changed = false;
  if (INSIGHTS_KEY in changes) {
    const r = mergeRemote(changes[INSIGHTS_KEY].newValue, insights, dirtyTabs);
    insights = r.merged; resave ||= r.resave; changed = true;
  }
  if (GROUP_INSIGHTS_KEY in changes) {
    const r = mergeRemote(changes[GROUP_INSIGHTS_KEY].newValue, groupInsights, dirtyGroups);
    groupInsights = r.merged; resave ||= r.resave; changed = true;
  }
  if (resave) scheduleSave();
  if (changed) emit();
}

// Write right away (a page can close at any moment), but never more than one write at a time.
let saving = false, dirty = false;
async function scheduleSave() {
  if (saving) { dirty = true; return; }
  saving = true;
  try {
    do {
      dirty = false;
      insights = pruneCache(insights, Date.now(), INSIGHT_TTL, INSIGHT_MAX);
      await chrome.storage.local.set({ [INSIGHTS_KEY]: insights, [GROUP_INSIGHTS_KEY]: groupInsights });
    } while (dirty);
  } finally { saving = false; }
}
/**
 * Save a tab insight. `at` is when its summary was written, so it only moves with a new summary;
 * `checkedAt` is when the page was last read and compared, with or without a new summary.
 */
function putInsight(url, data, { written = true } = {}) {
  const k = insightKey(url);
  const prev = insights[k] || {};
  const now = Date.now();
  insights[k] = { ...prev, ...data, at: written || !prev.at ? now : prev.at, checkedAt: now };
  dirtyTabs.add(k);
  scheduleSave();
  emit();
  return insights[k];
}
export async function clearGroupInsight(name) {
  await loadInsights();
  delete groupInsights[groupKey(name)];
  dirtyGroups.add(groupKey(name));
  scheduleSave();
  emit();
}
export async function clearInsights() {
  insights = {}; groupInsights = {};
  dirtyTabs.clear(); dirtyGroups.clear();
  await chrome.storage.local.remove([INSIGHTS_KEY, GROUP_INSIGHTS_KEY, CACHE_KEY]);
  emit();
}
export async function insightCount() { await loadInsights(); return Object.keys(insights).length; }

/* ---------- on-device engines ---------- */

const uiLang = () => langCode(chrome.i18n?.getUILanguage?.() || navigator.language) || 'en';
const localOut = () => (ON_DEVICE_LANGS.includes(uiLang()) ? uiLang() : 'en');
const lmIO = () => ({ expectedInputs: [{ type: 'text', languages: ['en', localOut()].filter((v, i, a) => a.indexOf(v) === i) }], expectedOutputs: [{ type: 'text', languages: [localOut()] }] });

function sumOptions({ type = 'tldr', length = 'short', lang, sharedContext } = {}) {
  const o = { type, format: 'plain-text', length, outputLanguage: localOut() };
  if (lang && ON_DEVICE_LANGS.includes(lang)) o.expectedInputLanguages = [lang];
  if (sharedContext) o.sharedContext = sharedContext;
  return o;
}

async function lmAvailability() {
  if (!('LanguageModel' in self)) return 'unavailable';
  try { return await self.LanguageModel.availability(lmIO()); } catch { return 'unavailable'; }
}
async function sumAvailability() {
  if (!('Summarizer' in self)) return 'unavailable';
  try { return await self.Summarizer.availability(sumOptions()); } catch { return 'unavailable'; }
}
const RANK = { available: 0, downloading: 1, downloadable: 2, unavailable: 3 };

/** Best on-device option. Prefers the Prompt API, which follows the reply format best. */
export async function localAvailability() {
  const [lm, sum] = await Promise.all([lmAvailability(), sumAvailability()]);
  const api = lm !== 'unavailable' && RANK[lm] <= RANK[sum] ? 'prompt' : sum !== 'unavailable' ? 'summarizer' : lm !== 'unavailable' ? 'prompt' : null;
  return { state: api === 'prompt' ? lm : api === 'summarizer' ? sum : 'unavailable', api };
}

const gestureError = e => (e?.name === 'NotAllowedError'
  ? new AiError('Chrome needs a click to start downloading the on-device model. Press the summarize button again.', 'gesture')
  : new AiError(`The on-device model couldn’t start: ${e?.message || e}`, 'local'));

let baseSession = null; // Prompt API session with the tab system prompt; cloned for each tab
let idleTimer = null;
function touchIdle() {
  clearTimeout(idleTimer);
  idleTimer = setTimeout(dropSessions, 5 * 60 * 1000);
}
function dropSessions() {
  baseSession?.then(s => s.destroy?.()).catch(() => {});
  baseSession = null;
  for (const s of sumPool.values()) s.then(x => x.destroy?.()).catch(() => {});
  sumPool.clear();
}
if (typeof window !== 'undefined') addEventListener('pagehide', dropSessions);

function getBaseSession(onProgress) {
  touchIdle();
  if (!baseSession) {
    const system = baseTabPrompt(localOut());
    baseSession = self.LanguageModel.create({
      ...lmIO(),
      initialPrompts: [{ role: 'system', content: system }],
      monitor(m) { m.addEventListener('downloadprogress', e => onProgress?.(e.total ? e.loaded / e.total : e.loaded)); },
    });
    baseSession.catch(() => { baseSession = null; });
  }
  return baseSession.catch(e => { throw gestureError(e); });
}

const sumPool = new Map();
function getSummarizer(opts, onProgress) {
  touchIdle();
  const k = JSON.stringify(opts);
  if (!sumPool.has(k)) {
    const p = self.Summarizer.create({ ...opts, monitor(m) { m.addEventListener('downloadprogress', e => onProgress?.(e.total ? e.loaded / e.total : e.loaded)); } });
    sumPool.set(k, p);
    p.catch(() => sumPool.delete(k));
  }
  return sumPool.get(k).catch(e => { throw gestureError(e); });
}

/* ---------- prompt log (for debugging) ---------- */
// Every prompt sent to a model, with its answer, is kept in chrome.storage.local (last LOG_MAX) and
// printed with console.debug. In Tab Desk's DevTools console: tabDeskAiLog() shows them,
// tabDeskAiLog.clear() empties the log. There is no UI for it on purpose.
const LOG_KEY = 'aiPromptLog';
const LOG_MAX = 30;
const LOG_TEXT_MAX = 30000;
let logChain = Promise.resolve();
const clipLog = t => (typeof t === 'string' && t.length > LOG_TEXT_MAX ? `${t.slice(0, LOG_TEXT_MAX)}\n…[${t.length - LOG_TEXT_MAX} more characters not logged]` : t);

/**
 * Runs one model call, logs what was sent and what came back, and adds it to the usage tally.
 * entry: { kind, engine, api?, model?, title?, url?, group?, system, user }. run(meter): a cloud call
 * fills meter with the tokens (and Claude Code's cost estimate) its provider reported.
 */
async function logged(entry, run) {
  const t0 = Date.now();
  const meter = {};
  let output, error, stopped = false;
  try {
    output = await run(meter);
    return output;
  } catch (e) {
    stopped = e?.name === 'AbortError';
    error = stopped ? 'Stopped' : (e?.message || String(e));
    throw e;
  } finally {
    if (!stopped) countUsage({ provider: entry.engine === 'cloud' ? entry.cloud : entry.engine === 'jev' ? 'jev' : 'local', ok: !error, ...meter, ms: Date.now() - t0 });
    const rec = {
      at: new Date(t0).toISOString(), ms: Date.now() - t0, ...entry,
      system: clipLog(entry.system || ''), user: clipLog(entry.user || ''),
      output: typeof output === 'string' ? output : output == null ? '' : JSON.stringify(output),
      ...(error ? { error } : {}),
    };
    try { console.debug(`[Tab Desk AI] ${rec.kind} · ${rec.engine}${rec.model ? ` (${rec.model})` : rec.api ? ` (${rec.api})` : ''}${rec.title || rec.group ? ` · ${rec.title || rec.group}` : ''}`, rec); } catch {}
    logChain = logChain.then(async () => {
      const { [LOG_KEY]: list = [] } = await chrome.storage.local.get(LOG_KEY);
      list.push(rec);
      await chrome.storage.local.set({ [LOG_KEY]: list.slice(-LOG_MAX) });
    }).catch(() => {});
  }
}

/* ---------- usage tally (Settings › Usage) ---------- */
const USAGE_KEY = 'aiUsage';
let usageChain = Promise.resolve();
function countUsage(rec) {
  usageChain = usageChain.then(async () => {
    const { [USAGE_KEY]: cur } = await chrome.storage.local.get(USAGE_KEY);
    await chrome.storage.local.set({ [USAGE_KEY]: addUsage(cur, rec) });
  }).catch(() => {});
}
/** The usage tally: { [YYYY-MM-DD]: { [provider]: { calls, errors, input, output, cacheRead, cacheWrite, costUsd, ms } } }. */
export async function usageStore() {
  await usageChain;
  return (await chrome.storage.local.get(USAGE_KEY))[USAGE_KEY] || {};
}
export async function clearUsage() {
  await usageChain;
  await chrome.storage.local.remove(USAGE_KEY);
}

/** The logged prompts, oldest first. */
export async function promptLog() {
  await logChain;
  return (await chrome.storage.local.get(LOG_KEY))[LOG_KEY] || [];
}
export async function clearPromptLog() {
  await logChain;
  await chrome.storage.local.remove(LOG_KEY);
}

async function localInsight(page, instructions, { api, signal, onProgress, previous = '' }) {
  const text = page.text ? headTail(page.text, 6000) : '';
  if (api === 'prompt') {
    const base = await getBaseSession(onProgress);
    const s = await base.clone({ signal });
    try {
      const user = `${tabInstructionBlock(instructions)}\n\n${tabUserText({ title: page.title, url: page.url, text, previous })}`;
      const out = await logged({ kind: 'tab', engine: 'local', api: 'prompt', title: page.title, url: page.url, system: baseTabPrompt(localOut()), user },
        () => s.prompt(user, { responseConstraint: INSIGHT_SCHEMA, signal }));
      return parseInsight(out);
    } finally { s.destroy?.(); }
  }
  const sharedContext = localContext('tab', { instructions });
  const sum = await getSummarizer(sumOptions({ lang: page.lang, sharedContext }), onProgress);
  const input = text || `${page.title}\n${page.url}`;
  const out = await logged({ kind: 'tab', engine: 'local', api: 'summarizer', title: page.title, url: page.url, system: `${sharedContext}\nContext: Page title: ${page.title}`, user: input },
    () => sum.summarize(input, { context: `Page title: ${page.title}`, signal }));
  return { summary: oneSentence(out) };
}

async function localGroupSentence(name, lines, instructions, { api, signal, onProgress, onChunk }) {
  const input = lines.join('\n').slice(0, 6000);
  if (api === 'prompt') {
    const system = groupPrompt({ name, tabs: [], instructions, lang: localOut() }).system;
    const s = await self.LanguageModel.create({
      ...lmIO(),
      initialPrompts: [{ role: 'system', content: system }],
      monitor(m) { m.addEventListener('downloadprogress', e => onProgress?.(e.total ? e.loaded / e.total : e.loaded)); },
    }).catch(e => { throw gestureError(e); });
    try {
      const user = `Tabs in "${name}":\n${input}`;
      const out = await logged({ kind: 'group', engine: 'local', api: 'prompt', group: name, system, user }, () => s.prompt(user, { signal }));
      onChunk?.(out);
      return out;
    } finally { s.destroy?.(); }
  }
  const sharedContext = localContext('group', { groupName: name, instructions });
  const sum = await getSummarizer(sumOptions({ sharedContext }), onProgress);
  const out = await logged({ kind: 'group', engine: 'local', api: 'summarizer', group: name, system: `${sharedContext}\nContext: Group name: ${name}`, user: input },
    () => sum.summarize(input, { context: `Group name: ${name}`, signal }));
  onChunk?.(out);
  return out;
}

/* ---------- cloud engine ---------- */

async function streamGemini({ key, model, system, user, signal, onChunk, json = false, meter }, retried = false) {
  const { url, body } = geminiRequest({ model, system, user, json });
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify(body),
      signal,
    });
  } catch (e) {
    if (e?.name === 'AbortError') throw e;
    throw new AiError('Couldn’t reach Gemini. Check your connection.', 'network');
  }
  if (!res.ok) {
    const err = geminiError(res.status, await res.text().catch(() => ''));
    if (err.code === 'rate' && !retried && err.retry > 0 && err.retry <= 10) {
      await new Promise(r => setTimeout(r, err.retry * 1000));
      return streamGemini({ key, model, system, user, signal, onChunk, json, meter }, true);
    }
    throw new AiError(err.message, err.code);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '', acc = '', blocked = null;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    const r = parseSse(buf + dec.decode(value, { stream: true }));
    buf = r.rest;
    blocked ||= r.blocked;
    if (r.usage && meter) Object.assign(meter, r.usage);
    if (r.texts.length) { acc += r.texts.join(''); onChunk?.(acc); }
  }
  if (buf) { const r = parseSse(buf + '\n'); blocked ||= r.blocked; if (r.usage && meter) Object.assign(meter, r.usage); if (r.texts.length) { acc += r.texts.join(''); onChunk?.(acc); } }
  if (!acc.trim()) throw new AiError(blocked ? 'Gemini declined to summarize this.' : 'Gemini returned an empty summary.', blocked ? 'blocked' : 'empty');
  return acc;
}

async function streamClaude({ key, model, effort, system, user, signal, onChunk, json = false, meter }, retried = false) {
  const { url, body } = claudeRequest({ model, system, user, json, effort });
  let res;
  try {
    res = await fetch(url, { method: 'POST', headers: claudeHeaders(key), body: JSON.stringify(body), signal });
  } catch (e) {
    if (e?.name === 'AbortError') throw e;
    throw new AiError('Couldn’t reach Claude. Check your connection.', 'network');
  }
  if (!res.ok) {
    const err = claudeError(res.status, await res.text().catch(() => ''), res.headers.get('retry-after'));
    if ((err.code === 'rate' || res.status === 529) && !retried && err.retry <= 10) {
      await new Promise(r => setTimeout(r, Math.max(1, err.retry) * 1000));
      return streamClaude({ key, model, effort, system, user, signal, onChunk, json, meter }, true);
    }
    throw new AiError(err.message, err.code);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '', acc = '', blocked = null, error = null;
  const take = r => { buf = r.rest; blocked ||= r.blocked; error ||= r.error; if (r.usage && meter) Object.assign(meter, r.usage); if (r.texts.length) { acc += r.texts.join(''); onChunk?.(acc); } };
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    take(parseClaudeSse(buf + dec.decode(value, { stream: true })));
  }
  if (buf) take(parseClaudeSse(buf + '\n'));
  if (error) {
    const e = claudeError(error.type === 'overloaded_error' ? 529 : 0, { error });
    throw new AiError(e.message, e.code);
  }
  if (blocked) throw new AiError('Claude declined to summarize this.', 'blocked');
  if (!acc.trim()) throw new AiError('Claude returned an empty summary.', 'empty');
  return acc;
}

/* ---------- Claude Code on this computer ---------- */
// Tab Desk can't start programs itself. A small helper (native-host/ in the repo), registered with
// Chrome as a native messaging host, runs `claude -p` with the user's own Claude Code sign-in and
// sends the answer back. The helper never touches Claude Code's credentials.

const NATIVE = { permissions: ['nativeMessaging'] };
export const hasNativeAccess = () => chrome.permissions.contains(NATIVE).catch(() => false);
/** Ask for the native messaging permission. Call first thing in a click handler, before any other await. */
export const requestNativeAccess = () => chrome.permissions.request(NATIVE).catch(() => false);

/** Send one message to the helper and wait for its reply. Stopping (signal) disconnects, which ends `claude`. */
function askHelper(msg, { signal, timeout = 150000 } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new DOMException('Stopped', 'AbortError')); return; }
    if (typeof chrome.runtime.connectNative !== 'function') {
      reject(new AiError('Tab Desk needs your permission to talk to the Claude Code helper. Press “Test connection” in Settings › General › Cloud.', 'host'));
      return;
    }
    let port, settled = false;
    const finish = (fn, v) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      try { port?.disconnect(); } catch {}
      fn(v);
    };
    const onAbort = () => finish(reject, new DOMException('Stopped', 'AbortError'));
    const timer = setTimeout(() => finish(reject, new AiError('The Claude Code helper didn’t answer in time.', 'timeout')), timeout);
    signal?.addEventListener('abort', onAbort);
    try {
      port = chrome.runtime.connectNative(CLAUDE_CODE_HOST);
    } catch (e) {
      const err = claudeCodeError({ chromeError: e });
      finish(reject, new AiError(err.message, err.code));
      return;
    }
    port.onMessage.addListener(reply => finish(resolve, reply));
    port.onDisconnect.addListener(() => {
      const err = claudeCodeError({ chromeError: chrome.runtime.lastError?.message || 'Native host has exited.' });
      finish(reject, new AiError(err.message, err.code));
    });
    port.postMessage(msg);
  });
}

/** Send one request to the helper (agents use this). Rejects with an AiError when Chrome can't reach it. */
export const helperRequest = (msg, opts) => askHelper(msg, opts);

async function runClaudeCode({ model, effort, system, user, signal, onChunk, meter }) {
  const reply = await askHelper(claudeCodeRequest({ model, system, user, effort }), { signal });
  if (reply?.usage && meter) {
    const { input, output, cacheRead, cacheWrite, costUsd } = reply.usage;
    Object.assign(meter, { input, output, cacheRead, cacheWrite, costUsd });
  }
  if (!reply?.ok) {
    const err = claudeCodeError({ reply });
    throw new AiError(err.message, err.code);
  }
  const text = String(reply.text || '');
  if (!text.trim()) throw new AiError('Claude Code returned an empty summary.', 'empty');
  onChunk?.(text);
  return text;
}

/**
 * Check the helper and Claude Code: is the helper installed, does it find `claude`, and does a tiny
 * prompt with this model work (that is, is Claude Code signed in)? Returns { helper, claude, model }.
 */
export async function testClaudeCode(model) {
  const ping = await askHelper({ type: 'ping' }, { timeout: 40000 });
  if (!ping?.ok) { const e = claudeCodeError({ reply: ping }); throw new AiError(e.message, e.code); }
  const reply = await askHelper(claudeCodeRequest({ model, effort: 'low', system: 'Reply with the single word OK.', user: 'Say OK.' }), { timeout: 150000 });
  if (!reply?.ok) { const e = claudeCodeError({ reply }); throw new AiError(e.message, e.code); }
  return { helper: ping.version, claude: ping.claude?.version || '', model: reply.model || model };
}

/** One call to the cloud the settings pick (Gemini, Claude or Claude Code), with that cloud's key and model. */
async function streamCloud(settings, opts) {
  const model = cloudModel(settings);
  if (settings.cloud === 'claudecode') return runClaudeCode({ model, effort: settings.claudeCodeEffort, ...opts });
  const key = await getApiKey(settings.cloud);
  return settings.cloud === 'claude' ? streamClaude({ key, model, effort: settings.claudeEffort, ...opts }) : streamGemini({ key, model, ...opts });
}

export async function testApiKey(key, cloud = 'gemini') {
  const who = CLOUDS[cloud]?.name || 'Gemini';
  let res;
  try {
    res = cloud === 'claude'
      ? await fetch('https://api.anthropic.com/v1/models?limit=1', { headers: claudeHeaders(key) })
      : await fetch('https://generativelanguage.googleapis.com/v1beta/models?pageSize=1', { headers: { 'x-goog-api-key': key } });
  } catch {
    throw new AiError(`Couldn’t reach ${who}. Check your connection.`, 'network');
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new AiError((cloud === 'claude' ? claudeError(res.status, text) : geminiError(res.status, text)).message, 'key');
  }
  return true;
}

/* ---------- public entry points ---------- */

/** What each engine can do right now. */
export async function engineState() {
  const settings = await getSettings();
  const [key, local] = await Promise.all([getApiKey(settings.cloud), localAvailability()]);
  return { settings, hasKey: cloudReady(settings.cloud, key), local: local.state, localApi: local.api };
}

function pickEngine(kind, settings, local, hasKey) {
  const e = chooseEngine({ kind, setting: settings.engine, local, hasKey });
  if (e) return e;
  const api = CLOUDS[settings.cloud].api;
  if (settings.engine === 'cloud') throw new AiError(`Add a ${api} key in Settings to use the cloud engine.`, 'no-engine');
  if (settings.engine === 'local') throw new AiError(`On-device AI isn’t available on this device. Add a ${api} key in Settings to use the cloud instead.`, 'no-engine');
  throw new AiError(`On-device AI isn’t available here (it needs desktop Chrome 138+ with enough memory and disk). Add a ${api} key in Settings to use ${CLOUDS[settings.cloud].name} instead.`, 'no-engine');
}

/** Which engine a summary would use. Returns 'local' | 'cloud' (throws AiError when neither works). The cloud is settings.cloud. */
export async function plannedEngine(kind) {
  const { settings, hasKey, local } = await engineState();
  return pickEngine(kind, settings, local, hasKey);
}

/** The tab isn't loaded (or is still loading) and gave no text: nothing to summarize yet. */
const notReady = (tab, page) => page.reason === 'sleeping' || (!page.readable && !!tab.status && tab.status !== 'complete');

/**
 * Read a tab and work out what its summary would be made from, and whether that differs from the
 * saved one. Shared by summarizeTab and checkTab.
 */
async function prepareTab(tab, opts) {
  await loadInsights();
  const st = await engineState();
  // Page fields (fields.js): when a rule or preset has them, read those values from the page by code and
  // give them to the AI first, as facts it can trust.
  const plan = opts.access ? fieldPlanFor(st.settings, tab.url || tab.pendingUrl || '') : null;
  let engine = null, engineErr = null;
  try { engine = opts.engine || pickEngine('tab', st.settings, st.local, st.hasKey); } catch (e) { engineErr = e; }
  const page = await extractTab(tab, { access: opts.access, fields: plan?.fields });
  const instructions = instructionsFor(st.settings, opts.groupName, page.url);
  let fieldInfo = null;
  if (plan && page.fields && foundAny(plan.fields, page.fields)) {
    fieldInfo = { values: page.fields, facts: factsLine(plan.fields, page.fields), pattern: plan.pattern, source: plan.source };
  }
  const model = engine === 'cloud' ? `${st.settings.cloud}:${cloudModel(st.settings)}` : st.localApi;
  // cfg: everything about how the summary is made. csig: what the page says, without numbers, times and
  // unread counts. fsig: its page fields.
  const cfg = cacheKey([PROMPT_VERSION, engine, model, instructions, fieldInfo ? fieldInfo.pattern : null]);
  const csig = contentSig(page);
  const fsig = fnv(JSON.stringify(fieldInfo?.values ?? null));
  const prev = tabInsight(page.url);
  // Summaries saved before cfg/csig existed carry one exact signature: honour it once, then move over.
  const legacy = !!prev && !prev.cfg && prev.sig === cacheKey([PROMPT_VERSION, engine, model, instructions, fnv(page.text), page.title,
    fieldInfo ? [fieldInfo.values, fieldInfo.pattern] : null]);
  const exact = fnv(page.text + (fieldInfo ? JSON.stringify(fieldInfo.values) : ''));
  const sameContent = legacy || (prev?.csig ? prev.csig === csig && prev.fsig === fsig : !!prev?.textSig && prev.textSig === exact);
  return { st, plan, engine, engineErr, page, instructions, fieldInfo, cfg, csig, fsig, prev, sameCfg: prev?.cfg === cfg || legacy, sameContent };
}

/**
 * Read a tab and mark its saved summary outdated (`stale: true`) when the page changed in a way that
 * matters since it was written. Never calls a model. Returns the saved insight, or null if none.
 */
export async function checkTab(tab, opts = {}) {
  const { page, prev, sameContent } = await prepareTab(tab, opts);
  if (!prev?.summary || notReady(tab, page)) return prev || null;
  return putInsight(page.url, { stale: sameContent ? undefined : true }, { written: false });
}

/**
 * Summarize one tab in one sentence, following the instructions that apply to it. The result is saved by URL.
 * opts: { groupName, history, force, reuse, signal, onProgress(fraction), access, engine? }
 * Skips the model when the page hasn't changed in a way that matters since the last summary (same
 * settings, same text and title once numbers and times are taken out, same page fields).
 * Returns the saved insight: { summary, facts, engine, at, checkedAt, stale?, reason, readable },
 * or the saved one unchanged (null if none) when the tab isn't loaded: see notReady.
 */
export async function summarizeTab(tab, opts = {}) {
  const { st, plan, engine, engineErr, page, instructions, fieldInfo, cfg, csig, fsig, prev, sameCfg, sameContent } = await prepareTab(tab, opts);
  // The page isn't loaded, so there is nothing to read. Summarizing the title alone would replace a good
  // summary with "page text unreadable": keep what is saved, and summarize once the tab loads.
  if (notReady(tab, page)) return prev?.summary ? prev : null;
  if (!engine) throw engineErr;
  if (!opts.force && prev?.summary && sameCfg && sameContent) return putInsight(page.url, { cfg, csig, fsig, stale: undefined }, { written: false });
  // reuse: the page is open in several groups; keep its summary while the page is the same, even if this
  // group's instructions differ from those it was written with.
  if (!opts.force && opts.reuse && prev?.summary && sameContent) return putInsight(page.url, { stale: undefined }, { written: false });
  // The last summary, so the model sees where the tab stood and keeps or changes it on purpose.
  // Plus what the person decided about this work on the board (their moves and note), so a request
  // they already handled isn't raised again: see historyContext in board.js.
  const previous = [previousBlock(prev), String(opts.history || '').trim()].filter(Boolean).join('\n\n');
  // The fields the page gave are put first, as facts read by code.
  const ai = fieldInfo ? { ...page, text: `Page fields (read from the page by code, trust these):\n${fieldsBlock(plan.fields, fieldInfo.values)}\n\n${page.text}` } : page;
  let r;
  if (engine === 'cloud') {
    const { system, user } = tabPrompt({ ...ai, instructions, previous, lang: uiLang() });
    r = parseInsight(await logged({ kind: 'tab', engine: 'cloud', cloud: st.settings.cloud, model: cloudModel(st.settings), title: page.title, url: page.url, system, user },
      meter => streamCloud(st.settings, { system, user, json: true, signal: opts.signal, meter })));
  } else {
    r = await localInsight(ai, instructions, { api: st.localApi, signal: opts.signal, onProgress: opts.onProgress, previous });
  }
  if (!r.summary) throw new AiError('The AI returned an empty summary.', 'empty');
  return putInsight(page.url, {
    summary: r.summary, facts: r.facts || fieldInfo?.facts || '', engine: r.engine || engine, cfg, csig, fsig, stale: undefined, sig: undefined, textSig: undefined,
    cloud: (r.engine || engine) === 'cloud' ? st.settings.cloud : undefined,
    reason: page.reason, readable: page.readable, title: page.title,
    fieldRule: fieldInfo ? (plan.preset || plan.pattern) : undefined,
    // Statuses are gone (the board's stages replaced them): drop what older versions saved.
    status: undefined, manual: undefined, statusFrom: undefined,
  });
}


/**
 * One sentence about what a group is about. Uses the saved tab summaries where there are any.
 * group: { name, tabs }. opts: { force, signal, onChunk, onProgress, onStatus, access }
 * Returns the saved group insight: { summary, engine, at, unreadable, skipped }.
 */
export async function summarizeGroup(group, opts = {}) {
  const { force, signal, onChunk, onProgress, onStatus } = opts;
  await loadInsights();
  const st = await engineState();
  const engine = pickEngine('group', st.settings, st.local, st.hasKey);
  const instructions = instructionsFor(st.settings, group.name);
  const sorted = [...group.tabs].sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  const picked = sorted.slice(0, MAX_GROUP_TABS);
  const skipped = sorted.length - picked.length;

  const pages = [];
  for (let i = 0; i < picked.length; i++) {
    if (signal?.aborted) throw new DOMException('Stopped', 'AbortError');
    const t = picked[i];
    const ins = tabInsight(t.url || t.pendingUrl);
    if (ins?.summary && engine === 'local') { pages.push({ title: t.title, url: t.url, summary: ins.summary, readable: true }); continue; }
    onStatus?.(`Reading tab ${i + 1} of ${picked.length}…`);
    const p = await extractTab(t, { access: opts.access });
    pages.push({ ...p, summary: ins?.summary || '' });
  }
  const unreadable = pages.filter(p => !p.readable && !p.summary).map(p => ({ title: p.title, url: p.url, reason: p.reason }));
  const sig = cacheKey(['group', engine, engine === 'cloud' ? `${st.settings.cloud}:${cloudModel(st.settings)}` : st.localApi, instructions, group.name, pages.map(p => [p.url, p.summary, fnv(p.text || '')])]);
  const prev = groupInsight(group.name);
  if (!force && prev?.sig === sig && prev.summary) { onChunk?.(prev.summary); return prev; }

  let text;
  if (engine === 'cloud') {
    onStatus?.(`Asking ${CLOUDS[st.settings.cloud].name}…`);
    const { system, user } = groupPrompt({ name: group.name, tabs: pages, instructions, lang: uiLang() });
    text = await logged({ kind: 'group', engine: 'cloud', cloud: st.settings.cloud, model: cloudModel(st.settings), group: group.name, system, user },
      meter => streamCloud(st.settings, { system, user, signal, onChunk, meter }));
  } else {
    onStatus?.('Summarizing on this device…');
    const lines = pages.map(p => `- ${p.title}${p.summary ? `: ${p.summary}` : ''}`);
    text = await localGroupSentence(group.name, lines, instructions, { api: st.localApi, signal, onProgress, onChunk });
  }
  const summary = oneSentence(text, 300);
  if (!summary) throw new AiError('The AI returned an empty summary.', 'empty');
  groupInsights[groupKey(group.name)] = { summary, engine, ...(engine === 'cloud' ? { cloud: st.settings.cloud } : {}), sig, unreadable, skipped, at: Date.now() };
  dirtyGroups.add(groupKey(group.name));
  scheduleSave();
  emit();
  return groupInsights[groupKey(group.name)];
}

/* ---------- stage check and watch check ---------- */

/** Whether the on-device model can run in this context (it can't in some service workers). */
export const localHere = () => 'LanguageModel' in self;

/** One JSON question to whichever engine the settings pick. Returns the raw reply text. */
async function askJson({ kind, system, user, schema, group, signal, engine, st }) {
  if (engine === 'cloud') {
    return logged({ kind, engine: 'cloud', cloud: st.settings.cloud, model: cloudModel(st.settings), group, system, user },
      meter => streamCloud(st.settings, { system, user, signal, meter }));
  }
  if (!localHere() || st.localApi !== 'prompt') throw new AiError('The on-device model can’t answer this here. Add a cloud key or Claude Code in Settings, or keep a Tab Desk page open.', 'no-local');
  return logged({ kind, engine: 'local', api: 'prompt', group, system, user }, async () => {
    const s = await self.LanguageModel.create({ ...lmIO(), initialPrompts: [{ role: 'system', content: system }] }).catch(e => { throw gestureError(e); });
    try { return await s.prompt(user, { responseConstraint: schema, signal }); } finally { s.destroy?.(); }
  });
}

/** A plain-text answer (no JSON) from the engine: the watch reason after Jev decided. */
async function askText({ kind, system, user, group, signal, engine, st }) {
  if (engine === 'cloud') {
    return logged({ kind, engine: 'cloud', cloud: st.settings.cloud, model: cloudModel(st.settings), group, system, user },
      meter => streamCloud(st.settings, { system, user, signal, meter }));
  }
  if (!localHere() || st.localApi !== 'prompt') throw new AiError('The on-device model can’t answer this here. Add a cloud key or Claude Code in Settings, or keep a Tab Desk page open.', 'no-local');
  return logged({ kind, engine: 'local', api: 'prompt', group, system, user }, async () => {
    const s = await self.LanguageModel.create({ ...lmIO(), initialPrompts: [{ role: 'system', content: system }] }).catch(e => { throw gestureError(e); });
    try { return await s.prompt(user, { signal }); } finally { s.destroy?.(); }
  });
}

/* ---------- Jev: classify a watch check ---------- */

/** One call to Jev. Returns parseJev's answer; throws AiError. */
async function askJev({ key, body, group, signal, kind = 'watch-jev', question = 'state', allowed }) {
  const user = typeof body.state === 'string' ? body.state : JSON.stringify(body.state);
  return logged({ kind, engine: 'jev', model: body.model, group, system: body.questions[question].instructions, user }, async meter => {
    let res;
    try {
      res = await fetch(JEV_URL, { method: 'POST', signal, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    } catch (e) {
      if (e?.name === 'AbortError') throw e;
      throw new AiError('Couldn’t reach Jev (api.typesafe.ai). Check your connection, and that Tab Desk may reach it (Settings › General › Watch and stage checks).', 'network');
    }
    const text = await res.text().catch(() => '');
    if (!res.ok) { const e = jevError(res.status, text); throw new AiError(e.message, e.code); }
    let j; try { j = JSON.parse(text); } catch { throw new AiError('Jev’s reply wasn’t JSON.', 'empty'); }
    const r = parseJev(j, allowed ? { question, allowed } : undefined);
    Object.assign(meter, { input: r.input, costUsd: r.input * JEV_USD_PER_TOKEN });
    return r;
  });
}

/** Test a Jev key with a tiny request. Returns { model } or throws AiError. */
export async function testJev(key) {
  const body = jevRequest({ name: 'Test', guide: 'The build passed.', state: 'Build #12: all checks passed.' });
  const r = await askJev({ key, body, group: 'Test' });
  return { model: r.model, state: r.state };
}

/* ---------- GitHub CLI ---------- */
// The Claude Code helper can run `gh` on this computer. Watchers and stage checks don't use it (they read
// the page); Settings › General › GitHub only checks that it's ready for features that will.

/** Check that the helper can run gh: { gh: version } or throws AiError. */
export async function testGh() {
  const ping = await askHelper({ type: 'ping' }, { timeout: 40000 });
  if (!ping || !('gh' in ping)) throw new AiError('The Claude Code helper is too old for gh. Run its install script again (Install the helper, under Claude Code).', 'host');
  if (!ping.gh) throw new AiError('The helper can’t find the GitHub CLI (`gh`). Install it from cli.github.com, run `gh auth login`, then run the helper’s install script again.', 'no-gh');
  return { gh: ping.gh.version };
}

/**
 * Read one pull request for its badge through the helper's gh: checks, Sonar's check and review threads.
 * Returns what `gh api graphql` printed (see lib/pr.js summarizePr), or throws AiError.
 */
export async function readPrBadge(repo, number, { signal } = {}) {
  const reply = await askHelper({ type: 'gh', kind: 'badge', repo, number }, { signal, timeout: 60000 });
  if (reply?.ok) return reply.data;
  if (reply?.code === 'bad-request') throw new AiError('The Claude Code helper is too old for PR badges. Run its install script again.', 'host');
  throw new AiError(reply?.message || 'The helper couldn’t read that pull request.', reply?.code || 'other');
}

/**
 * Read an Actions run, or a workflow's latest run, for its badge through the helper's gh: status, jobs
 * and steps, and the failed log's tail. p: { kind: 'run', repo, run } | { kind: 'workflow', repo, file, branch }.
 */
export async function readRunBadge(p, { signal } = {}) {
  const msg = p.kind === 'workflow' ? { type: 'gh', kind: 'workflow', repo: p.repo, file: p.file, branch: p.branch || '' } : { type: 'gh', kind: 'run', repo: p.repo, run: p.run };
  const reply = await askHelper(msg, { signal, timeout: 90000 });
  if (reply?.ok) return reply.data;
  if (reply?.code === 'bad-request') throw new AiError('The Claude Code helper is too old for workflow badges. Run its install script again.', 'host');
  throw new AiError(reply?.message || 'The helper couldn’t read that run.', reply?.code || 'other');
}

/**
 * The tabs as the watch and stage prompts see them. Each page follows your most specific matching page
 * rule: its instructions and watch words go along, its page fields (or a built-in preset's) are read
 * fresh, and a rule set to read the fields only leaves the page text out (then the signature is the
 * fields alone, so a watcher wakes the AI only when they change).
 * What is read of the page (reading.js): the element you picked for the watcher (watch.pick), else the
 * one saved on the page rule, else a built-in reader's parts, else the whole page. With watch.snap (what
 * was read when the AI last answered), each page also carries what changed since then.
 * The tab's saved summary goes along only when its page can't be read: it can be older than the page.
 */
async function promptPages(tabs, { withText, access, settings = null, watch = null }) {
  await loadInsights();
  const out = [];
  for (const t of tabs) {
    const url = t.url || t.pendingUrl || '';
    const ins = tabInsight(url);
    const p = { title: t.title || '', url, summary: ins?.summary || '' };
    const rule = settings ? watchRuleFor(settings, url) : null;
    if (rule && (rule.instructions || rule.watch)) p.rule = { pattern: rule.pattern, instructions: rule.instructions, watch: rule.watch };
    if (withText && access) {
      const plan = settings ? fieldPlanFor(settings, url) : null;
      const pick = cleanPick(watch?.pick) || cleanPick(rule?.pick);
      const reader = readerFor(url);
      const how = pick ? { sels: pick.sels, reader: readerSpec(reader) } : reader ? { reader: readerSpec(reader) } : null;
      const page = await extractTab(t, { access, fields: plan?.fields, how });
      const found = !!(plan && page.fields && foundAny(plan.fields, page.fields));
      if (found) p.fields = fieldsBlock(plan.fields, page.fields);
      if (found && rule?.fieldsOnly && plan.source === 'rule') {
        p.fieldsOnly = true;
        p.sig = fnv(JSON.stringify(page.fields));
      } else if (page.readable) {
        p.text = page.text;
        if (page.picked) p.picked = pick.label;
        else if (page.readerHit || (reader && !reader.roots)) p.reader = { id: reader.id, name: reader.name, what: reader.what };
        if (pick && page.pickLost) p.pickLost = pick.label;
        p.head = page.picked ? WATCH_HEAD_SHARE : (p.reader ? reader.head : WATCH_HEAD_SHARE);
        if (page.busy != null) p.busy = page.busy;
        p.snap = snapOf(page.text);
        if (watch && watch.snap) p.changes = changesText(lineDiff(watch.snap, p.snap, { max: watch.changesMax || 4000 }));
        p.sig = contentSig(page) + (found ? fnv(JSON.stringify(page.fields)) : '') + (page.busy != null ? `:${page.busy ? 1 : 0}` : '');
      } else p.unreadable = page.reason || 'unreadable';
    }
    out.push(p);
  }
  return out;
}

/**
 * Ask whether a task is ready for its next stage.
 * stage: { label, who, exit }; next: label of the next stage. Returns { verdict, reason, at, engine }.
 */
export async function stageCheck(group, { stage, next, history = '', lastSig = '', previous = null, signal } = {}) {
  const st = await engineState();
  const engine = pickEngine('group', st.settings, st.local, st.hasKey);
  const access = await hasPageAccess();
  const consent = engine === 'local' || !!cloudConsent(st.settings);
  const jevKey = st.settings.watchJudge === 'jev' && access ? await getJevKey() : '';
  const tabs = [...group.tabs].sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0)).slice(0, MAX_GROUP_TABS);
  // Jev reads the page text (you agreed to that when you turned it on); your engine gets it only with its own consent.
  const read = await promptPages(tabs, { withText: consent || !!jevKey, access, settings: st.settings });
  const pages = consent ? read : read.map(({ text, fields, states, ...p }) => p);
  // Same pages, same stage, same decisions as last time: the last answer still holds, with no call at all.
  const sig = fnv(JSON.stringify([stage.label, stage.exit, next, String(history).replace(/\d+ (min|h) ago/g, ''), read.map(p => [p.url, p.title, p.sig || p.unreadable || p.summary || ''])]));
  if (lastSig && sig === lastSig && previous && VERDICTS.includes(previous.verdict)) return { verdict: previous.verdict, reason: previous.reason || '', at: Date.now(), engine: previous.engine || engine, sig, unchanged: true };
  // Jev first, as for watch checks: "not yet" costs no AI call; a decided verdict gets its reason from your engine.
  if (jevKey) {
    let j = null;
    try {
      j = await askJev({ key: jevKey, body: jevStageRequest({ name: group.name, stage, next, history, state: pageBlocks(read, JEV_BUDGET) }), group: group.name, signal, kind: 'stage-jev', question: 'verdict', allowed: JEV_STAGE_VERDICTS });
    } catch (e) {
      if (e?.name === 'AbortError') throw e;
      console.warn('Jev failed; the AI decides this stage check', e);
    }
    if (j && j.confidence >= jevThreshold(st.settings)) {
      if (j.state === 'not_yet') return { verdict: 'not_yet', reason: notYetLine(j.confidence), at: Date.now(), engine: 'jev', confidence: j.confidence, sig };
      const rp = stageReasonPrompt({ name: group.name, stage, next, verdict: j.state, pageText: pageBlocks(pages, engine === 'local' ? 6000 : 60000), lang: uiLang() });
      let reason = '';
      try { reason = reasonOf(await askText({ kind: 'stage-reason', ...rp, group: group.name, signal, engine, st }), j.state); } catch (e) {
        if (e?.name === 'AbortError' || e?.code === 'no-local') throw e;
        reason = reasonOf('', j.state);
      }
      return { verdict: j.state, reason, at: Date.now(), engine: 'jev', confidence: j.confidence, sig };
    }
  }
  const { system, user } = stagePrompt({ name: group.name, stage, next, pages, history, lang: uiLang(), budget: engine === 'local' ? 6000 : 60000 });
  const text = await askJson({ kind: 'stage', system, user, schema: STAGE_SCHEMA, group: group.name, signal, engine, st });
  const r = parseVerdict(text, 'verdict', VERDICTS);
  if (!r) throw new AiError('The AI’s answer wasn’t one of ready, not yet or needs you.', 'empty');
  return { ...r, at: Date.now(), engine, sig };
}

/**
 * One watch check: read the tabs and ask whether what you asked for happened.
 * pick: the element you picked for this watcher (reading.js), or null. snap: what was read when the AI
 * last answered, so the prompt can say what changed since.
 * Returns { state, reason, sig, unchanged, snap, pickLost, read } where unchanged means the pages didn't
 * change since `lastSig` (no AI call was made then), snap is what was read now, pickLost names the picked
 * element when it wasn't on the page, read says how the page was read ('picked' | reader id | 'page'),
 * or { state: 'failed', reason } when no watched tab is left.
 */
export async function watchCheck({ name, guide, tabs, lastSig = '', previous = '', pick = null, snap = '', signal } = {}) {
  if (!tabs.length) return { state: 'failed', reason: 'The tab you were watching was closed.', sig: '' };
  const access = await hasPageAccess();
  if (!access) throw new AiError('Watching needs page access. Allow it in Settings › General › Privacy.', 'access');
  const st = await engineState();
  const engine = pickEngine('tab', st.settings, st.local, st.hasKey);
  const pages = await promptPages(tabs, { withText: true, access, settings: st.settings, watch: { pick, snap, changesMax: engine === 'local' ? 1500 : 4000 } });
  const sig = fnv(JSON.stringify(pages.map(p => [p.url, p.sig || p.unreadable || ''])));
  const seen = { snap: pages[0]?.snap || '', pickLost: pages.find(p => p.pickLost)?.pickLost || '', read: pages[0]?.picked ? 'picked' : pages[0]?.reader?.id || (pages[0]?.text ? 'page' : '') };
  if (lastSig && sig === lastSig) return { unchanged: true, sig, ...seen };
  if (pages.every(p => p.unreadable)) return { unchanged: true, sig, note: 'Chrome has the watched tabs asleep or unreadable.' };
  if (engine === 'cloud' && !cloudConsent(st.settings)) throw new AiError(`Watching sends page text to ${CLOUDS[st.settings.cloud].name}. Summarize a tab once to agree, or use the on-device model.`, 'consent');
  // Jev first: it decides the state cheaply. "Not yet" ends the check with no AI call; a decided state
  // gets its one-sentence reason from your engine. When Jev isn't sure (or fails), the full AI check runs.
  if (st.settings.watchJudge === 'jev') {
    const key = await getJevKey();
    if (key) {
      let j = null;
      try {
        j = await askJev({ key, body: jevRequest({ name, guide, state: pageBlocks(pages, JEV_BUDGET) }), group: name, signal });
      } catch (e) {
        if (e?.name === 'AbortError') throw e;
        console.warn('Jev failed; the AI decides this check', e);
      }
      if (j && j.confidence >= jevThreshold(st.settings)) {
        if (j.state === 'not_yet') return { state: 'not_yet', reason: notYetLine(j.confidence), sig, engine: 'jev', confidence: j.confidence, ...seen };
        const rp = reasonPrompt({ name, guide, state: j.state, pageText: pageBlocks(pages, engine === 'local' ? 6000 : 60000), lang: uiLang() });
        let reason = '';
        try { reason = reasonOf(await askText({ kind: 'watch-reason', ...rp, group: name, signal, engine, st }), j.state); } catch (e) {
          if (e?.name === 'AbortError' || e?.code === 'no-local') throw e;
          reason = reasonOf('', j.state);
        }
        return { state: j.state, reason, sig, engine: 'jev', confidence: j.confidence, ...seen };
      }
    }
  }
  const { system, user } = watchPrompt({ name, guide, pages, previous, lang: uiLang(), budget: engine === 'local' ? 6000 : 60000 });
  const text = await askJson({ kind: 'watch', system, user, schema: WATCH_SCHEMA, group: name, signal, engine, st });
  const r = parseVerdict(text, 'state', WATCH_STATES);
  if (!r) throw new AiError('The AI’s answer wasn’t one of met, not yet, needs you or failed.', 'empty');
  return { ...r, sig, engine, ...seen };
}

/**
 * What a change watcher (no AI) reads of its tab this time: the element you picked for it, else the one
 * saved on your page rule for pages like it, else a built-in reader's parts, else the whole page (as for
 * an AI watcher, see reading.js). No AI and no consent needed: the text never leaves this computer.
 * Returns { text, read } or { unreadable: reason } or { pickLost: label } (the picked part isn't on the
 * page, so nothing is compared: reading the whole page instead would look like a change).
 */
export async function changeRead(tab, { pick = null } = {}) {
  const access = await hasPageAccess();
  if (!access) throw new AiError('Watching needs page access. Allow it in Settings › General › Privacy.', 'access');
  const url = tab.url || tab.pendingUrl || '';
  const settings = await getSettings().catch(() => null);
  const rule = settings ? watchRuleFor(settings, url) : null;
  const p = cleanPick(pick) || cleanPick(rule?.pick);
  const reader = p ? null : readerFor(url);
  const how = p ? { sels: p.sels } : reader ? { reader: readerSpec(reader) } : null;
  const page = await extractTab(tab, { access, how });
  if (p && page.pickLost) return { pickLost: p.label };
  // A picked part that is empty now (a badge that went away) is a reading too.
  if (!page.readable && !(page.picked && page.reason === 'empty')) return { unreadable: page.reason || 'unreadable' };
  return { text: page.text || '', read: page.picked ? 'picked' : reader && (page.readerHit || !reader.roots) ? reader.id : 'page' };
}

/** Start the on-device model download. Call from a click. */
/**
 * Drafts instructions for a page rule by filling in INSTRUCTION_TEMPLATE from one example page.
 * opts: { pattern, tab (an open tab matching the pattern, or null), access, signal }
 * Only the title and address are sent to the cloud unless the user has agreed to send page content.
 */
export async function draftInstructions({ pattern, tab = null, access = false, signal } = {}) {
  const st = await engineState();
  const engine = pickEngine('tab', st.settings, st.local, st.hasKey);
  const cloudOk = engine !== 'cloud' || !!cloudConsent(st.settings);
  const page = tab ? await extractTab(tab, { access: access && cloudOk }) : { title: '', url: '', text: '' };
  let out;
  if (engine === 'cloud') {
    const { system, user } = draftPrompt({ pattern, ...page, lang: uiLang() });
    out = await logged({ kind: 'draft', engine: 'cloud', cloud: st.settings.cloud, model: cloudModel(st.settings), title: page.title, url: page.url, pattern, system, user },
      meter => streamCloud(st.settings, { system, user, signal, meter }));
  } else {
    if (st.localApi !== 'prompt') throw new AiError('Drafting needs Chrome’s Prompt API or a cloud API key.', 'no-engine');
    const { system, user } = draftPrompt({ pattern, ...page, lang: localOut(), max: 5000 });
    const s = await self.LanguageModel.create({ ...lmIO(), initialPrompts: [{ role: 'system', content: system }] }).catch(e => { throw gestureError(e); });
    try { out = await logged({ kind: 'draft', engine: 'local', api: 'prompt', title: page.title, url: page.url, pattern, system, user }, () => s.prompt(user, { signal })); } finally { s.destroy?.(); }
  }
  const text = cleanDraft(out);
  if (!text) throw new AiError('The AI returned an empty draft.', 'empty');
  return text;
}

export async function downloadLocalModel(onProgress) {
  const { api } = await localAvailability();
  if (api === 'prompt') await getBaseSession(onProgress);
  else if (api === 'summarizer') await getSummarizer(sumOptions(), onProgress);
  else throw new AiError('On-device AI isn’t available on this device.', 'local');
  return true;
}
