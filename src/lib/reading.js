// How a watcher reads its tab. Pure functions only (no Chrome), so they can be tested; ai.js runs the
// in-page part. For each watched page, the first of these that applies decides what is read:
//   1. the element you picked for this watcher in the Watch sheet,
//   2. the element saved on your page rule for pages like it (Settings › AI › Sites and pages),
//   3. a built-in reader for a site people often watch (agent chats, GitHub, deploy dashboards),
//   4. the whole page, as before.
// Whatever is read, the AI also gets what changed since its last answer (lineDiff), and long text keeps
// more of the end than the start, where chats and logs put what's new.

import { stableText, cleanPick, MAX_PICK_SELECTORS } from './ai-core.js';

export { cleanPick, MAX_PICK_SELECTORS };

/** What a watcher keeps of the page between checks to tell what changed (characters, the end is kept). */
export const SNAP_MAX = 30000;
/** Of a long page, the share of the budget that goes to its start; the rest goes to its end. */
export const WATCH_HEAD_SHARE = 0.3;

/**
 * Built-in readers. Each one is data for the in-page reader (ai.js readInPage):
 *   roots:  [{ sel, last }] read only these parts of the page (the `last` n matches of each), in order;
 *           when none is on the page, the whole page is read.
 *   strip:  parts to drop (streaming logs, composer boxes).
 *   busy:   { sel, label } "still working" signal: a visible element matching sel whose label or text
 *           matches the label pattern (a Stop button). Reported as a fact either way.
 *   head:   share of a long text kept from its start (chats keep almost only the end).
 * They follow sites that change their markup often, so each falls back to the whole page by itself.
 */
export const READERS = [
  {
    id: 'agent-chat',
    name: 'Agent chat',
    what: 'the end of the conversation, and whether a Stop button shows',
    match: /^https:\/\/(claude\.ai|chatgpt\.com|chat\.openai\.com|gemini\.google\.com|copilot\.microsoft\.com|chat\.mistral\.ai|grok\.com|(www\.)?perplexity\.ai)\//i,
    roots: [{ sel: 'main, [role=main]' }],
    strip: ['form textarea', '[contenteditable=true]', '[data-testid*="composer" i]'],
    busy: { sel: 'button, [role=button]', label: '^(stop|interrupt|cancel)\\b' },
    head: 0.1,
  },
  {
    id: 'github-pr',
    name: 'GitHub pull request',
    what: 'its header, its newest activity and its merge box',
    match: /^https:\/\/github\.com\/[^/]+\/[^/]+\/pull\/\d+(?:\/?$|[?#])/i,
    roots: [
      { sel: '#partial-discussion-header, [class*="PullRequestHeader"], [data-testid="issue-header"]', last: 1 },
      { sel: '.js-timeline-item, [data-testid="issue-timeline-item"], [class*="TimelineItem"]', last: 6 },
      { sel: '#partial-pull-merging, .merge-pr, [class*="MergeBox"], [class*="mergeBox"], [data-testid="mergebox-partial"]', last: 1 },
    ],
    strip: ['.js-comment-edit-form', 'textarea'],
    head: 0.3,
  },
  {
    id: 'github-actions',
    name: 'GitHub Actions',
    what: 'the run and its steps, without the streaming log lines',
    match: /^https:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\/\d+/i,
    strip: ['[role=log]', '.js-check-step-line', '.js-checks-log-display-container', '[data-testid*="log-line" i]', '[class*="LogLine"]', '[class*="log-line" i]'],
    head: 0.5,
  },
  {
    id: 'deploy',
    name: 'Deploy dashboard',
    what: 'the deploy and its status, without the streaming build log',
    match: /^https:\/\/(vercel\.com|app\.netlify\.com|dashboard\.render\.com|dash\.cloudflare\.com|railway\.app|railway\.com|console\.firebase\.google\.com|[^/]*\.fly\.io)\//i,
    strip: ['[role=log]', '[data-testid*="log" i]', '[class*="LogLine"]', '[class*="log-line" i]', '[class*="logs-container" i]', '[class*="BuildLog"]'],
    head: 0.6,
  },
];

/** The built-in reader for a URL, or null. */
export function readerFor(url) {
  const u = String(url || '');
  return READERS.find(r => r.match.test(u)) || null;
}

/** The reader as data the page can take (no RegExp: executeScript passes JSON). */
export function readerSpec(r) {
  if (!r) return null;
  const { match, ...rest } = r;
  return rest;
}

/**
 * A page pattern for "pages like this one": the address with the parts that look like ids made into *.
 * github.com/a/b/pull/12 → github.com/a/b/pull/*, claude.ai/code/session_01AbC… → claude.ai/code/*.
 */
export function pagesLikePattern(url) {
  let u;
  try { u = new URL(url); } catch { return ''; }
  if (!/^https?:$/.test(u.protocol)) return '';
  const host = u.host.toLowerCase().replace(/^www\./, '');
  const parts = u.pathname.split('/').filter(Boolean).map(s => (looksLikeId(s) ? '*' : s));
  return [host, ...parts].join('/');
}
const looksLikeId = s => /\d{2,}/.test(s) || s.length >= 20 || /^[0-9a-f-]{8,}$/i.test(s) || /^[A-Za-z0-9_-]{12,}$/.test(s) && /[A-Z]/.test(s) && /[a-z]/.test(s);

/** What a watcher keeps of a read between checks: the end of it, within SNAP_MAX. */
export const snapOf = text => {
  const t = String(text || '');
  return t.length > SNAP_MAX ? t.slice(-SNAP_MAX) : t;
};

/**
 * The lines added and removed between two reads of a page, compared without numbers, times and spacing
 * (so a ticking clock or a counter isn't a change). Repeated lines count: a second "✓ passed" is added.
 * Returns { added: [lines], removed: [lines] } in page order, the newest added lines kept within `max` characters.
 */
export function lineDiff(prev, next, { max = 4000, maxRemoved = 1200 } = {}) {
  const split = t => String(t || '').split('\n').map(s => s.trim()).filter(s => s.length > 1);
  const a = split(prev), b = split(next);
  const count = lines => { const m = new Map(); for (const l of lines) { const k = stableText(l); m.set(k, (m.get(k) || 0) + 1); } return m; };
  const take = (lines, other) => {
    const left = new Map(other);
    const out = [];
    for (const l of lines) {
      const k = stableText(l);
      const n = left.get(k) || 0;
      if (n > 0) left.set(k, n - 1); else out.push(l);
    }
    return out;
  };
  const added = take(b, count(a));
  const removed = take(a, count(b));
  return { added: clipLines(added, max, 'end'), removed: clipLines(removed, maxRemoved, 'start') };
}
function clipLines(lines, max, keep) {
  const out = [];
  let used = 0;
  const seq = keep === 'end' ? [...lines].reverse() : lines;
  for (const l of seq) {
    const s = l.length > 400 ? `${l.slice(0, 399)}…` : l;
    if (used + s.length + 1 > max) break;
    out.push(s);
    used += s.length + 1;
  }
  return keep === 'end' ? out.reverse() : out;
}

/** The "what changed" text for the prompt, or '' when nothing did. */
export function changesText({ added = [], removed = [] } = {}) {
  if (!added.length && !removed.length) return '';
  const out = [];
  if (added.length) out.push(`New or changed lines:\n${added.map(l => `+ ${l}`).join('\n')}`);
  if (removed.length) out.push(`Lines that are gone:\n${removed.map(l => `- ${l}`).join('\n')}`);
  return out.join('\n');
}

/** How the AI is told what was read, for the prompt. */
export function readNote(p) {
  if (p.picked) return `Only the part of the page the person picked to watch (${p.picked}) was read.`;
  if (p.reader) return `Read with the ${p.reader.name} reader: ${p.reader.what}.`;
  return '';
}
