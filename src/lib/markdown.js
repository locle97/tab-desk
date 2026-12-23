// What agents write, as HTML: headings, lists, tables, code, quotes and links. Agents repeat text from pages and
// logs, so everything is escaped and only the tags made here come out; links go to http(s) addresses only and
// images become links. Pure: no DOM, so it can be unit tested in Node.

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

/* ---------- inside a line ---------- */

const REPO = '[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}';
const link = (url, html, title = url) => `<a href="${esc(url)}" target="_blank" rel="noreferrer noopener" title="${esc(title)}">${html}</a>`;
/** A bare address, shown short: a GitHub page by its number, others without the https://. */
function shortUrl(url) {
  const gh = new RegExp(`^https://github\\.com/(${REPO})/(pull|issues|actions/runs|commit)/([0-9a-f]+)/?$`).exec(url);
  if (gh) return gh[2] === 'commit' ? gh[3].slice(0, 7) : gh[2] === 'actions/runs' ? `run ${gh[3]}` : `#${gh[3]}`;
  const s = url.replace(/^https?:\/\/(www\.)?/, '').replace(/\/$/, '');
  return s.length > 60 ? `${s.slice(0, 58)}…` : s;
}
/** "(see https://x.dev/a)." → the address ends before the closing mark. */
function trimUrl(url) {
  let u = url.replace(/[.,;:!?'"*_~]+$/, '');
  while (u.endsWith(')') && (u.match(/\(/g) || []).length < (u.match(/\)/g) || []).length) u = u.slice(0, -1).replace(/[.,;:!?]+$/, '');
  return u;
}

/** Text with **bold**, *italic*, ~~struck~~, `code` and links. repo: what a bare #12 belongs to. */
export function inline(text, { repo = '' } = {}) {
  const held = [];
  // Finished pieces are set aside, so nothing inside them is read again.
  const hold = html => `\u0000${held.push(html) - 1}\u0000`;
  let s = String(text ?? '').replace(/\u0000/g, '');
  s = s.replace(/(`+)([\s\S]*?[^`])\1(?!`)/g, (_, t, code) => hold(`<code>${esc(/^ .*[^ ].* $/.test(code) ? code.slice(1, -1) : code)}</code>`));
  s = s.replace(/\\([\\`*_{}[\]()#+\-.!|~<>])/g, (_, c) => hold(esc(c)));
  s = s.replace(/!?\[((?:[^[\]]|\[[^[\]]*\])*)\]\(\s*<?((?:[^()\s<>]|\([^()\s]*\))+)>?(?:\s+["'][^"']*["'])?\s*\)/g, (all, label, url) =>
    (/^https?:\/\//i.test(url) ? hold(link(url, style(esc(label || shortUrl(url))))) : /^[a-z][a-z0-9+.-]*:/i.test(url) ? all : hold(`<code title="${esc(url)}">${esc(label.replace(/\u0000\d+\u0000/g, '') || url)}</code>`)));
  s = s.replace(/<?\bhttps?:\/\/[^\s<>\u0000]+>?/gi, raw => {
    const url = trimUrl(raw.replace(/^<|>$/g, ''));
    return hold(link(url, esc(shortUrl(url)))) + (raw.startsWith('<') ? '' : raw.slice(url.length));
  });
  s = s.replace(new RegExp(`(^|[\\s([])(${REPO})?#(\\d{1,7})\\b`, 'g'), (all, before, r, n) => (r || repo ? before + hold(link(`https://github.com/${r || repo}/issues/${n}`, `${esc(r || '')}#${n}`)) : all));
  return unhold(style(esc(s)), held);
}
function style(s) {
  return s.replace(/\*\*(?=\S)([\s\S]*?\S)\*\*/g, '<strong>$1</strong>').replace(/(^|[^\w])__(?=\S)([\s\S]*?\S)__(?!\w|\.\w)/g, '$1<strong>$2</strong>')
    .replace(/(^|[^*\w])\*(?=[^\s*])([^*]*[^\s*])\*(?![*\w])/g, '$1<em>$2</em>').replace(/(^|[^\w])_(?=[^\s_])([^_]*[^\s_])_(?!\w)/g, '$1<em>$2</em>')
    .replace(/~~(?=\S)([\s\S]*?\S)~~/g, '<del>$1</del>');
}
function unhold(s, held) {
  for (let i = 0; i < 4 && s.includes('\u0000'); i++) s = s.replace(/\u0000(\d+)\u0000/g, (_, n) => held[+n] ?? '');
  return s;
}

/* ---------- code ---------- */

const WORDS = 'abstract as async await break case catch class const continue def default defer delete do elif else end enum except export extends false finally fn for from func function go if impl implements import in interface is lambda let match module mut new nil none None not null of or and package pass private protected public raise return self static struct super switch this throw true True False try type undefined union use val var void when where while with yield select insert update delete from where join group order by limit create table alter into values set'.split(' ');
const KEYWORD = new RegExp(`^(?:${[...new Set(WORDS)].join('|')})$`);
const HASH = /^(?:sh|bash|zsh|shell|console|py|python|rb|ruby|ya?ml|toml|ini|conf|dockerfile|make|makefile|r|perl|elixir)$/;
const PLAIN = /^(?:|text|txt|plain|plaintext|log|output|md|markdown|html|xml|svg)$/;
/** Code with quiet colors: comments, strings, numbers and keywords. Diffs by line. */
export function highlight(code, lang = '') {
  const l = lang.toLowerCase();
  if (l === 'diff' || l === 'patch') {
    return code.split('\n').map(x => { const c = /^(?:\+\+\+|---|diff |index )/.test(x) ? 'meta' : x[0] === '+' ? 'add' : x[0] === '-' ? 'del' : x.startsWith('@@') ? 'meta' : ''; return `<span class="ln${c ? ` ${c}` : ''}">${esc(x) || ' '}</span>`; }).join('');
  }
  if (PLAIN.test(l)) return esc(code);
  const comment = HASH.test(l) ? '(?:(?<=^|\\s)#[^\\n]*)' : l === 'sql' || l === 'lua' ? '--[^\\n]*' : '(?:\\/\\/[^\\n]*|\\/\\*[\\s\\S]*?\\*\\/)';
  const re = new RegExp(`(${comment})|("(?:\\\\.|[^"\\\\\\n])*"|'(?:\\\\.|[^'\\\\\\n])*'|\`(?:\\\\.|[^\`\\\\])*\`)|(\\b\\d[\\w.]*\\b)|([A-Za-z_$][\\w$]*)`, 'gm');
  let out = '', at = 0;
  for (const m of code.matchAll(re)) {
    const cls = m[1] ? 'c' : m[2] ? 's' : m[3] ? 'n' : KEYWORD.test(l === 'sql' ? m[4].toLowerCase() : m[4]) ? 'k' : '';
    if (!cls) continue;
    out += `${esc(code.slice(at, m.index))}<span class="hl-${cls}">${esc(m[0])}</span>`;
    at = m.index + m[0].length;
  }
  return out + esc(code.slice(at));
}
const codeBlock = (code, lang) => `<div class="md-code"><div class="md-code-h"><span>${esc(lang || 'text')}</span><button type="button" data-act="md-copy" title="Copy this code">Copy</button></div><pre tabindex="0"><code>${highlight(code, lang)}</code></pre></div>`;

/* ---------- blocks ---------- */

const FENCE = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)[^`]*$/;
const HEAD = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
const RULE = /^ {0,3}([-*_])(?:\s*\1){2,}\s*$/;
const ITEM = /^(\s*)([-*+•]|\d{1,9}[.)])(?:\s+(.*)|)$/;
const QUOTE = /^ {0,3}> ?(.*)$/;
const SPLIT = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const cells = row => row.trim().replace(/^\|/, '').replace(/(?<!\\)\|\s*$/, '').split(/(?<!\\)\|(?=(?:[^`]*`[^`]*`)*[^`]*$)/).map(c => c.trim().replace(/\\\|/g, '|'));
const isTable = (lines, i) => lines[i].includes('|') && i + 1 < lines.length && lines[i + 1].includes('-') && SPLIT.test(lines[i + 1]) && (lines[i + 1].includes('|') || /^\s*\|/.test(lines[i])) && cells(lines[i]).length === cells(lines[i + 1]).length;
const starts = (lines, i) => FENCE.test(lines[i]) || HEAD.test(lines[i]) || RULE.test(lines[i]) || QUOTE.test(lines[i]) || isTable(lines, i);
const indentOf = s => /^\s*/.exec(s)[0].length;

/** Markdown → HTML. o.repo: "owner/name" that a bare #12 belongs to. */
export function markdown(text, o = {}) {
  return blocks(String(text ?? '').replace(/\r\n?/g, '\n').replace(/\t/g, '    ').split('\n'), o, 0);
}
function blocks(lines, o, depth) {
  let out = '';
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    if (!line.trim()) { i++; continue; }
    let m;
    if ((m = FENCE.exec(line))) {
      const pad = indentOf(line), end = new RegExp(`^\\s*${m[1][0]}{${m[1].length},}\\s*$`), body = [];
      for (i++; i < lines.length && !end.test(lines[i]); i++) body.push(lines[i].slice(Math.min(pad, indentOf(lines[i]))));
      i++;
      out += codeBlock(body.join('\n'), m[2]);
    } else if ((m = HEAD.exec(line))) {
      // Under the page's own headings: h3 to h6.
      const n = Math.min(6, m[1].length + 2);
      out += `<h${n}>${inline(m[2], o)}</h${n}>`; i++;
    } else if (RULE.test(line)) { out += '<hr>'; i++; } else if (QUOTE.test(line)) {
      const body = [];
      for (; i < lines.length && lines[i].trim() && (QUOTE.test(lines[i]) || !starts(lines, i)); i++) body.push(QUOTE.exec(lines[i])?.[1] ?? lines[i]);
      out += `<blockquote>${depth < 5 ? blocks(body, o, depth + 1) : inline(body.join(' '), o)}</blockquote>`;
    } else if (isTable(lines, i)) {
      const head = cells(line), align = cells(lines[i + 1]).map(c => (/^:-+:$/.test(c) ? 'center' : /-:$/.test(c) ? 'right' : ''));
      const tr = (row, tag) => `<tr>${head.map((_, k) => `<${tag}${align[k] ? ` class="${align[k]}"` : ''}>${inline(row[k] ?? '', o).replace(/&lt;br ?\/?&gt;/g, '<br>')}</${tag}>`).join('')}</tr>`;
      const rows = [];
      for (i += 2; i < lines.length && lines[i].trim() && lines[i].includes('|'); i++) rows.push(cells(lines[i]));
      out += `<div class="md-table" tabindex="0"><table><thead>${tr(head, 'th')}</thead><tbody>${rows.map(r => tr(r, 'td')).join('')}</tbody></table></div>`;
    } else if (ITEM.test(line) && depth < 8) { const r = list(lines, i, o, depth); out += r.html; i = r.next; } else {
      const body = [line.trim()];
      for (i++; i < lines.length && lines[i].trim() && !starts(lines, i) && !/^\s*(?:[-*+•]|1[.)])\s+\S/.test(lines[i]); i++) body.push(lines[i].trim());
      out += `<p>${inline(body.join('\n'), o).replace(/\n/g, '<br>')}</p>`;
    }
  }
  return out;
}
/** A list and everything indented under its items. */
function list(lines, at, o, depth) {
  const first = ITEM.exec(lines[at]);
  const base = first[1].length, ordered = /\d/.test(first[2]);
  const items = [];
  let i = at, loose = false;
  while (i < lines.length) {
    const m = ITEM.exec(lines[i]);
    if (!m || RULE.test(lines[i]) || m[1].length > base + 1 || m[1].length < base || /\d/.test(m[2]) !== ordered) break;
    const own = [m[3] || ''], pad = m[1].length + m[2].length + 1;
    for (i++; i < lines.length; i++) {
      const l = lines[i];
      if (!l.trim()) {
        // A blank line stays in the item only when more of it follows.
        const n = lines.slice(i).findIndex(x => x.trim());
        if (n < 0) { i = lines.length; break; }
        if (indentOf(lines[i + n]) <= base) { const nx = ITEM.exec(lines[i + n]); if (nx && nx[1].length === base && /\d/.test(nx[2]) === ordered && !RULE.test(lines[i + n])) { i += n; } break; }
        own.push(''); loose = true; continue;
      }
      if (indentOf(l) <= base && (ITEM.test(l) || starts(lines, i))) break;
      own.push(l.slice(Math.min(pad, indentOf(l))));
    }
    items.push(own);
  }
  const li = own => {
    const box = /^\[([ xX])\]\s+/.exec(own[0]);
    if (box) own[0] = own[0].slice(box[0].length);
    let html = blocks(own, o, depth + 1);
    // One short line per item needs no paragraph around it.
    if (!loose) html = html.replace(/^<p>([\s\S]*?)<\/p>/, '$1');
    return box ? `<li class="md-task${box[1] === ' ' ? '' : ' on'}"><span class="md-box" role="img" aria-label="${box[1] === ' ' ? 'Not done' : 'Done'}"></span><div>${html}</div></li>` : `<li>${html}</li>`;
  };
  const start = ordered ? parseInt(first[2], 10) : 1;
  const tag = ordered ? 'ol' : 'ul';
  return { html: `<${tag}${start !== 1 ? ` start="${start}"` : ''}>${items.map(li).join('')}</${tag}>`, next: i };
}

/** The words alone, on one line: for a notification, a to-do or a card's status line. */
export function plain(text) {
  return String(text ?? '').replace(/^\s*(`{3,}|~{3,})[\s\S]*?^\s*\1\s*$/gm, ' ').replace(/^\s*\|.*$/gm, ' ').replace(/^\s*#{1,6}\s+(.*?)[.:]?\s*$/gm, '$1. ').replace(/^\s*(?:>|[-*+•]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/gm, '')
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/\*\*|__|~~|`/g, '').replace(/(^|\s)[*_](\S(?:.*?\S)?)[*_](?=[\s.,;:!?]|$)/g, '$1$2').replace(/\s+/g, ' ').trim();
}
