// Settings › Stages › Watch quick prompts: the "Start from" buttons of the Watch sheet. Add, rename,
// reword, reorder or remove them; Reset brings back the four built in. ai-ui.js puts this in the
// settings dialog and saves what collect() returns (lib/watch.js savePresets).

import { DEFAULT_PRESETS, MAX_PRESETS } from './lib/watch.js';

export function presetsPanelHtml() {
  return `<h3>Watch quick prompts</h3>
    <p class="ai-muted ai-small">The “Start from” buttons when you watch a task (W). Each one fills in “Tell me when…” with its words. “Ready for the next stage” is always there too, from the stage’s rule.</p>
    <div class="wp-list" id="wpList"></div>
    <div class="wp-foot"><button class="link ai-small" id="wpAdd" type="button">+ Add a quick prompt</button><button class="link ai-small" id="wpReset" type="button">Reset to the defaults</button></div>`;
}

/** Wire the editor. Returns { collect() → { presets } | { error }, changed() }. */
export function wirePresets(box, saved, { esc, toast }) {
  let list = saved.map(p => ({ ...p }));
  let dirty = false;
  const el = box.querySelector('#wpList');
  const add = box.querySelector('#wpAdd');

  function render() {
    el.innerHTML = list.length ? list.map((p, i) => `<div class="wp-row" data-i="${i}">
        <div class="wp-f"><input type="text" data-f="label" value="${esc(p.label)}" maxlength="40" placeholder="Button name, e.g. PR approved" aria-label="Button name">
        <textarea data-f="guide" rows="2" maxlength="600" placeholder="Tell me when… e.g. the pull request is approved, or a reviewer asks for changes." aria-label="What to watch for">${esc(p.guide)}</textarea></div>
        <button class="icon-btn ln-x" data-del="${i}" type="button" aria-label="Remove ${esc(p.label || 'this quick prompt')}">✕</button>
      </div>`).join('') : '<p class="ai-muted ai-small">No quick prompts. The Watch sheet offers “Ready for the next stage” and your own words.</p>';
    add.disabled = list.length >= MAX_PRESETS;
    add.textContent = list.length >= MAX_PRESETS ? `${MAX_PRESETS} quick prompts at most` : '+ Add a quick prompt';
  }
  el.addEventListener('input', e => {
    const row = e.target.closest('.wp-row');
    if (!row) return;
    list[+row.dataset.i][e.target.dataset.f] = e.target.value;
    dirty = true;
  });
  el.addEventListener('click', e => {
    const b = e.target.closest('[data-del]');
    if (!b) return;
    list.splice(+b.dataset.del, 1);
    dirty = true;
    render();
  });
  add.onclick = () => {
    if (list.length >= MAX_PRESETS) return;
    list.push({ label: '', guide: '' });
    dirty = true;
    render();
    el.querySelector('.wp-row:last-child input')?.focus();
  };
  box.querySelector('#wpReset').onclick = () => {
    list = DEFAULT_PRESETS.map(p => ({ ...p }));
    dirty = true;
    render();
    toast('Quick prompts reset. Save to use them.');
  };
  render();

  return {
    changed: () => dirty,
    collect() {
      const all = list.map(p => ({ label: p.label.trim(), guide: p.guide.trim() }));
      const names = new Set();
      for (const [i, p] of all.entries()) {
        if (!p.label && !p.guide) continue;
        if (!p.label) return fail(i, 'Every quick prompt needs a button name.');
        if (!p.guide) return fail(i, `Say what “${p.label}” watches for.`);
        if (names.has(p.label.toLowerCase())) return fail(i, `Two quick prompts are called “${p.label}”. Give each its own name.`);
        names.add(p.label.toLowerCase());
      }
      return { presets: all.filter(p => p.label || p.guide) };
    },
  };
  function fail(i, error) {
    box.querySelector('#setTab-board')?.click();
    const row = el.querySelectorAll('.wp-row')[i];
    row?.scrollIntoView({ block: 'center' });
    row?.querySelector('input')?.focus();
    return { error };
  }
}
