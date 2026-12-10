// The element picker (the Watch button opens it): a DevTools-style highlight on the watched tab. You point
// at the part of the page to watch and click it; ↑ widens the pick to the element around it, ↓ goes back,
// Esc cancels, and *Whole page* watches all of it. The watcher then reads only that element (reading.js),
// found again by the selectors made here.

/**
 * Pick an element on `tab`: brings the tab to the front, shows the picker and waits for your click.
 * Returns { sels, label, chars }, { whole: true } when you chose the whole page, or null when you cancelled.
 * Throws when Chrome doesn't let extensions script the page.
 */
export async function pickElement(tab) {
  await chrome.tabs.update(tab.id, { active: true });
  if (tab.windowId != null) await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
  const [res] = await chrome.scripting.executeScript({ target: { tabId: tab.id }, func: pickInPage });
  return res?.result || null;
}

/**
 * Runs inside the page. Must be self-contained. Resolves with { sels, label, chars } on a click, { whole: true }
 * from the Whole page button, null on Esc or Cancel.
 * Selectors, most lasting first, each checked to find this element first on the page: an id that isn't
 * generated, a test id, an ARIA label, a path from the nearest such anchor through classes that aren't
 * generated, and a plain position path as the last resort.
 */
export function pickInPage() {
  if (window.__tabDeskPick) window.__tabDeskPick(null);
  return new Promise(resolve => {
    const host = document.createElement('tab-desk-picker');
    host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;pointer-events:none';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>
      .box{position:fixed;border:2px solid #2f6feb;background:rgba(47,111,235,.12);border-radius:3px;transition:all .06s;pointer-events:none}
      .tag{position:fixed;max-width:420px;padding:3px 7px;border-radius:4px;background:#1f2328;color:#fff;font:12px/1.4 system-ui,sans-serif;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;pointer-events:none}
      .bar{position:fixed;left:50%;top:12px;transform:translateX(-50%);display:flex;gap:10px;align-items:center;padding:8px 12px;border-radius:8px;background:#1f2328;color:#fff;font:13px/1.4 system-ui,sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.3);pointer-events:auto}
      .bar kbd{font:11px ui-monospace,monospace;padding:1px 5px;border-radius:3px;background:#3b4048}
      .bar button{font:inherit;color:#fff;background:#3b4048;border:0;border-radius:5px;padding:3px 9px;cursor:pointer}
    </style>
    <div class="box" hidden></div><div class="tag" hidden></div>
    <div class="bar"><b>Tab Desk</b><span>Click the part to watch</span><span><kbd>↑</kbd> bigger <kbd>↓</kbd> smaller <kbd>Esc</kbd> cancel</span><button type="button" data-v="whole">Whole page</button><button type="button" data-v="cancel">Cancel</button></div>`;
    const box = root.querySelector('.box'), tag = root.querySelector('.tag'), bar = root.querySelector('.bar');
    document.documentElement.append(host);
    let cur = null;
    const trail = [];
    const name = el => {
      const lbl = el.getAttribute('aria-label') || '';
      const txt = (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim();
      const what = lbl || txt;
      return `${el.tagName.toLowerCase()}${what ? `: “${what.length > 50 ? `${what.slice(0, 49)}…` : what}”` : ''}`;
    };
    const show = el => {
      cur = el;
      if (!el) { box.hidden = tag.hidden = true; return; }
      const r = el.getBoundingClientRect();
      Object.assign(box.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
      const chars = (el.innerText || '').length;
      tag.textContent = `${name(el)} · ${chars.toLocaleString()} characters`;
      Object.assign(tag.style, { left: `${Math.max(4, r.left)}px`, top: `${r.top > 28 ? r.top - 26 : Math.min(innerHeight - 24, r.bottom + 4)}px` });
      box.hidden = tag.hidden = false;
    };
    const finish = (el, whole = false) => {
      removeEventListener('mousemove', onMove, true);
      removeEventListener('keydown', onKey, true);
      for (const t of ['click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup']) removeEventListener(t, block, true);
      host.remove();
      delete window.__tabDeskPick;
      resolve(whole ? { whole: true } : el ? { sels: selectorsFor(el), label: name(el), chars: (el.innerText || '').length } : null);
    };
    window.__tabDeskPick = finish;
    const inBar = e => e.composedPath().includes(bar);
    const onMove = e => {
      if (inBar(e)) return;
      const el = document.elementFromPoint(e.clientX, e.clientY);
      if (el && el !== host && el !== cur && el !== document.documentElement) { trail.length = 0; show(el); }
    };
    const block = e => {
      if (inBar(e)) {
        const b = e.composedPath().find(n => n.dataset?.v);
        if (e.type === 'click' && b) finish(null, b.dataset.v === 'whole');
        e.stopPropagation(); return;
      }
      e.preventDefault(); e.stopPropagation(); e.stopImmediatePropagation();
      if (e.type === 'click' && cur) finish(cur);
    };
    const onKey = e => {
      if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); finish(null); }
      else if (e.key === 'ArrowUp' && cur?.parentElement && cur.parentElement !== document.documentElement) { e.preventDefault(); e.stopPropagation(); trail.push(cur); show(cur.parentElement); }
      else if (e.key === 'ArrowDown' && trail.length) { e.preventDefault(); e.stopPropagation(); show(trail.pop()); }
      else if (e.key === 'Enter' && cur) { e.preventDefault(); e.stopPropagation(); finish(cur); }
    };
    addEventListener('mousemove', onMove, true);
    addEventListener('keydown', onKey, true);
    for (const t of ['click', 'mousedown', 'mouseup', 'pointerdown', 'pointerup']) addEventListener(t, block, true);

    function selectorsFor(el) {
      const out = [];
      const finds = s => { try { return document.querySelector(s) === el; } catch { return false; } };
      const add = s => { if (s && !out.includes(s) && finds(s)) out.push(s); };
      const q = v => `"${String(v).replace(/["\\]/g, '\\$&')}"`;
      const stableId = id => !!id && /^[A-Za-z][\w-]{1,60}$/.test(id) && !/\d{3,}/.test(id) && !/^(r|radix|headlessui|mui|react|ember|ext)[-_:]/i.test(id);
      // Generated class names (css-1x2y3z, sc-abc, Button_root__a1B2c, anything with digits) change between deploys.
      const stableClass = c => /^[A-Za-z][\w-]{1,40}$/.test(c) && !/\d/.test(c) && !/^(css|sc|jsx|emotion|svelte|tw)-/i.test(c) && !/__/.test(c);
      const TEST = ['data-testid', 'data-test', 'data-qa', 'data-cy', 'data-test-id'];
      const anchorOf = n => {
        if (stableId(n.id)) return `#${CSS.escape(n.id)}`;
        for (const a of TEST) if (n.getAttribute?.(a)) return `[${a}=${q(n.getAttribute(a))}]`;
        return '';
      };
      add(anchorOf(el));
      const tagName = el.tagName.toLowerCase();
      const role = el.getAttribute('role');
      const al = el.getAttribute('aria-label');
      if (al && al.length <= 80) add(`${tagName}[aria-label=${q(al)}]`);
      if (role && /^(main|log|status|feed|region|article|complementary|alert)$/.test(role)) add(role === 'main' ? '[role=main]' : `${tagName}[role=${role}]`);
      if (['main', 'article'].includes(tagName)) add(tagName);
      // A path from the nearest anchor (or the body), each step its tag, up to two lasting classes and,
      // when its siblings look the same, its position.
      const step = (n, withClass) => {
        let s = n.tagName.toLowerCase();
        if (withClass) {
          const cls = [...n.classList].filter(stableClass).slice(0, 2);
          if (cls.length) s += cls.map(c => `.${CSS.escape(c)}`).join('');
        }
        const p = n.parentElement;
        if (p) {
          const same = [...p.children].filter(c => c.tagName === n.tagName && (!withClass || c.matches(s)));
          if (same.length > 1) s += `:nth-of-type(${[...p.children].filter(c => c.tagName === n.tagName).indexOf(n) + 1})`;
        }
        return s;
      };
      const path = withClass => {
        const parts = [];
        let n = el;
        while (n && n !== document.body && n !== document.documentElement && parts.length < 12) {
          const a = n !== el ? anchorOf(n) : '';
          if (a) { parts.unshift(a); break; }
          parts.unshift(step(n, withClass));
          n = n.parentElement;
        }
        if (!n || n === document.body) parts.unshift('body');
        return parts.join(' > ');
      };
      add(path(true));
      add(path(false));
      return out.slice(0, 5);
    }
  });
}
