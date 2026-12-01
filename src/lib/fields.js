// Page fields: read a few specific values from a page by code, so the AI (summaries, watchers, stage
// checks) gets them exactly, and a watcher can follow them alone. Works on any site; GitHub comes as a
// built-in preset. Pure helpers only (no chrome.* here), so they can be unit tested in Node.
//
// Fields, one per line:
//   state: .State
//   viewer: meta[name=user-login] @content
//   reviewers[]: .reviewer .name
//   status: label: Status

import { mostSpecificRule } from './ai-core.js';

export const MAX_FIELDS = 20;
export const MAX_FIELD_VALUE = 200;
export const MAX_LIST_ITEMS = 20;

const NAME_RE = /^[a-z][a-z0-9_-]{0,31}$/i;
/** Fields every page has, without defining them. */
export const BUILTIN_FIELDS = ['title', 'url'];

/**
 * Parse field definitions. Each line is `name: source`, where source is
 *  - a CSS selector (commas allowed), optionally ending in ` @attribute` to read that attribute instead of the text;
 *  - `label: Some label` for the value shown next to a label (handy for "Status  Success" layouts).
 * `name[]` reads every match as a list. Blank lines and lines starting with # are ignored.
 * Returns { fields: [{ name, list, kind: 'css'|'label', selector?, attr?, label? }], errors: [{ line, message }] }.
 */
export function parseFields(text) {
  const fields = [], errors = [];
  const seen = new Set();
  String(text || '').split('\n').forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith('#')) return;
    const m = /^([^:\s[\]]+)(\[\])?\s*:\s*(.+)$/.exec(line);
    if (!m) { errors.push({ line: i + 1, message: 'Write it as name: selector' }); return; }
    const [, name, list, rest] = m;
    if (!NAME_RE.test(name)) { errors.push({ line: i + 1, message: `“${name}” isn’t a usable name (letters, digits, - and _)` }); return; }
    if (BUILTIN_FIELDS.includes(name.toLowerCase())) { errors.push({ line: i + 1, message: `“${name}” is always available; pick another name` }); return; }
    if (seen.has(name.toLowerCase())) { errors.push({ line: i + 1, message: `“${name}” is defined twice` }); return; }
    const lab = /^label\s*:\s*(.+)$/i.exec(rest);
    let f;
    if (lab) f = { name, list: !!list, kind: 'label', label: lab[1].trim() };
    else {
      const at = /^(.*?)\s+@([a-z_:][-a-z0-9_:.]*)$/i.exec(rest);
      const selector = (at ? at[1] : rest).trim();
      if (!selector) { errors.push({ line: i + 1, message: 'Missing selector' }); return; }
      if (!isSelector(selector)) { errors.push({ line: i + 1, message: `“${selector}” isn’t a valid CSS selector` }); return; }
      f = { name, list: !!list, kind: 'css', selector, ...(at ? { attr: at[2] } : {}) };
    }
    if (fields.length >= MAX_FIELDS) { errors.push({ line: i + 1, message: `At most ${MAX_FIELDS} fields` }); return; }
    seen.add(name.toLowerCase());
    fields.push(f);
  });
  return { fields, errors };
}

// In the page (and in tests with a DOM), check selectors for real. In Node there is no DOM, so only
// catch the obvious mistakes.
function isSelector(sel) {
  if (typeof document !== 'undefined' && document.createDocumentFragment) {
    try { document.createDocumentFragment().querySelector(sel); return true; } catch { return false; }
  }
  let depth = 0;
  for (const c of sel) { if (c === '[' || c === '(') depth++; else if (c === ']' || c === ')') depth--; if (depth < 0) return false; }
  return depth === 0 && !/^[,>+~]|[,>+~]\s*$/.test(sel.trim());
}

const asList = v => (Array.isArray(v) ? v : v == null || v === '' ? [] : [v]);
const asText = v => (Array.isArray(v) ? v.join(', ') : String(v ?? ''));

/** Did the page give us anything? Built-in fields don't count. */
export function foundAny(fields, values) {
  return fields.some(f => asList(values[f.name]).some(x => String(x).trim()));
}

/** A short "name: value · name: value" line from the fields that were found, for the facts and the prompt. */
export function factsLine(fields, values, { max = 160, skip = ['viewer'] } = {}) {
  const parts = [];
  for (const f of fields) {
    if (skip.includes(f.name.toLowerCase())) continue;
    const v = asText(values[f.name]).replace(/\s+/g, ' ').trim();
    if (v) parts.push(`${f.name}: ${v}`);
  }
  let s = parts.join(' · ');
  if (s.length > max) s = s.slice(0, max - 1).replace(/\s+\S*$/, '') + '…';
  return s;
}

/** All fields as "name: value" lines, for the AI prompt (built-ins excluded; they're in the prompt already). */
export function fieldsBlock(fields, values) {
  return fields.map(f => {
    const v = asText(values[f.name]).replace(/\s+/g, ' ').trim();
    return `${f.name}: ${v || '(not found)'}`;
  }).join('\n');
}

/* ---------- built-in presets ---------- */
// Used for pages no rule of yours with fields matches. Copy one into your rules to change it.
// GitHub's markup changes often, so each field lists the older and the newer page's selectors.
// The favicon is a steady signal: GitHub swaps it to favicon-success / -failure / -pending on PR and Actions pages.

export const PRESETS = [
  {
    id: 'github-pr',
    name: 'GitHub pull request',
    pattern: '/^https?:\\/\\/github\\.com\\/[^/]+\\/[^/]+\\/pull\\/\\d+(?:[/?#]|$)/',
    fields: [
      'viewer: meta[name="user-login"] @content',
      'state: .gh-header-meta .State, [class*="StateLabel"]',
      'author: .gh-header-meta .author, [class*="PullRequestHeader"] a[data-hovercard-type="user"], [data-testid="author-link"]',
      'requested[]: [aria-label*="Awaiting requested review from"] @aria-label',
      'reviews[]: .reviewers-status-icon @aria-label, [data-testid*="reviewer"] [aria-label] @aria-label',
      'mergebox[]: .merge-status-list .status-heading, .mergeability-details .status-heading, .branch-action-item .status-heading, [class*="MergeBox"] h3, [class*="mergeBox"] h3',
      'ci: link[rel~="icon"][href*="favicon"] @href',
    ].join('\n'),
  },
  {
    id: 'github-actions-run',
    name: 'GitHub Actions run',
    pattern: '/^https?:\\/\\/github\\.com\\/[^/]+\\/[^/]+\\/actions\\/runs\\/\\d+(?:[/?#]|$)/',
    fields: [
      'viewer: meta[name="user-login"] @content',
      'status: label: Status',
      'ci: link[rel~="icon"][href*="favicon"] @href',
      'failed[]: [aria-label*="failed" i] @aria-label',
    ].join('\n'),
  },
];

/** A rule-like object for a preset, in the same shape as the user's rules. */
export const presetRule = p => ({ pattern: p.pattern, instructions: '', fields: p.fields, preset: p.id });

/**
 * The page fields for a URL: the most specific rule of yours that has fields, else a matching built-in
 * preset (unless presets are turned off). Returns null when none applies.
 * { pattern, preset?, fields: [...parsed], source: 'rule'|'preset' }
 */
export function fieldPlanFor(settings, url) {
  if (!url) return null;
  let r = mostSpecificRule((settings?.rules || []).filter(x => x.fields), url);
  let source = 'rule';
  if (!r && settings?.presets !== false) { r = mostSpecificRule(PRESETS.map(presetRule), url); source = 'preset'; }
  if (!r) return null;
  const { fields } = parseFields(r.fields);
  if (!fields.length) return null;
  return { pattern: r.pattern, ...(r.preset ? { preset: r.preset } : {}), fields, source };
}
