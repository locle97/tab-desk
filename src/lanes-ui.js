// Settings › Board: edit your lanes (lib/lanes.js). A list of lanes on the left, ordered by urgency
// (drag to reorder), the selected lane's editor on the right, presets above and a small preview below.
// ai-ui.js puts this in the settings dialog and saves what collect() returns.

import { COLORS, WHO, WHO_HINT, ACTIONS, PRESETS, MAX_LANES, MAX_BUTTONS, MAX_MOVES, cleanLanes, cloneLanes, slug } from './lib/lanes.js';

const EXAMPLES = ['Payments webhook', 'Billing refactor', 'Onboarding flow', 'Flaky e2e hunt', 'Release notes', 'Docs site'];
const GCOL = ['orange', 'blue', 'green', 'purple', 'grey', 'cyan'];

export function lanesPanelHtml(esc) {
  return `<h3 class="first">Lanes</h3>
    <p class="ai-muted ai-small">Each lane is a status. The AI picks one per tab, and a group sits in the lane of its most urgent tab, so put the most urgent lane first. Done is always there, as the line under the board. Page rules can use these names too.</p>
    <label class="ai-field ln-preset"><span>Start from a preset</span><select id="lnPreset"><option value="">Choose a preset…</option>${Object.entries(PRESETS).map(([k, p]) => `<option value="${k}">${esc(p.name)}</option>`).join('')}</select></label>
    <div class="ln-editor"><nav class="ln-list" id="lnList" aria-label="Lanes"></nav><div class="ln-form" id="lnForm"></div></div>
    <h3>Preview</h3>
    <div class="ln-pv" id="lnPv" aria-label="Board preview"></div>
    <p class="ai-muted ai-small" id="lnNote">Changing names or meanings changes the AI prompt, so tabs are read again the next time they’re summarized.</p>`;
}

/** Wire the editor. Returns { collect() → { lanes } | { error }, changed() }. */
export function wireLanes(box, saved, { esc, toast }) {
  let lanes = cloneLanes(saved);
  let sel = 0;
  let dirty = false;
  const $ = id => box.querySelector('#' + id);
  const list = $('lnList'), form = $('lnForm'), pv = $('lnPv');
  const targetsFor = l => [...lanes.filter(x => x !== l).map(x => [x.id, x.label || 'Untitled']), ['done', 'Done']];
  const moveTargetsFor = l => [...targetsFor(l), ['snooze', 'Snooze 1 h']];
  const firstTarget = l => targetsFor(l)[0][0];

  function render() { renderList(); renderForm(); renderPreview(); }
  function renderList() {
    list.innerHTML = `<div class="ln-sec">Your lanes · ${lanes.length}</div>` +
      lanes.map((l, i) => `<button class="ln-item" type="button" draggable="true" data-i="${i}" aria-current="${i === sel}"><span class="grip" aria-hidden="true">⋮⋮</span><span class="dot" style="background:var(--g-${l.color})"></span><span class="nm">${esc(l.label || 'Untitled')}</span><span class="who">${WHO[l.who]}</span></button>`).join('') +
      `<button class="btn sm ln-add" id="lnAdd" type="button" ${lanes.length >= MAX_LANES ? 'disabled' : ''}>+ Add lane</button>
       <div class="ln-sec">Always there</div>
       <div class="ln-item fixed"><span class="grip"></span><span class="dot" style="background:var(--faint)"></span><span class="nm">Done</span><span class="who">line</span></div>
       <div class="ai-muted ai-small ln-tip">Drag to change the order, most urgent first. Alt+↑/↓ moves the selected lane.</div>`;
  }
  const actionRow = (l, b, i, kind) => {
    const opts = kind === 'moves' ? null : ACTIONS;
    const needsTo = kind === 'moves' || b.action === 'move' || b.action === 'openMove';
    const needsArg = b.action === 'link' || b.action === 'copy';
    const tg = kind === 'moves' ? moveTargetsFor(l) : targetsFor(l);
    return `<div class="ln-act" data-kind="${kind}" data-i="${i}">
      <input type="text" data-f="label" value="${esc(b.label)}" maxlength="${kind === 'moves' ? 40 : 24}" aria-label="Label" placeholder="${kind === 'buttons' && b.action === 'open' ? 'Auto: Answer, Fix or Open' : 'Label'}">
      ${opts ? `<select data-f="action" aria-label="What it does">${Object.entries(opts).map(([k, v]) => `<option value="${k}"${b.action === k ? ' selected' : ''}>${v}</option>`).join('')}</select>` : '<span class="ai-muted ai-small">Move to</span>'}
      ${needsTo ? `<select data-f="to" aria-label="Lane">${tg.map(([id, label]) => `<option value="${esc(id)}"${b.to === id ? ' selected' : ''}>${esc(label)}</option>`).join('')}</select>`
        : needsArg ? `<input type="text" data-f="arg" value="${esc(b.arg || '')}" maxlength="500" placeholder="${b.action === 'link' ? 'https://example.com/search?q={title}' : 'Text with {url}'}" aria-label="${b.action === 'link' ? 'Link' : 'Text'}" title="Use {url}, {title}, {group} and {summary}">`
        : '<span></span>'}
      <button class="icon-btn ln-x" data-del="${kind}:${i}" type="button" aria-label="Remove">✕</button>
    </div>`;
  };
  function renderForm() {
    const l = lanes[sel];
    if (!l) { form.innerHTML = '<p class="ai-muted ai-small">Add a lane to start.</p>'; return; }
    form.innerHTML = `
      <label class="ai-field"><span>Name</span><input type="text" id="lnName" maxlength="40" value="${esc(l.label)}"></label>
      <div class="ai-field"><span>Color</span><div class="ln-colors" role="group" aria-label="Color">${COLORS.map(c => `<button type="button" data-color="${c}" style="background:var(--g-${c})" aria-label="${c}" aria-pressed="${l.color === c}"></button>`).join('')}</div></div>
      <div class="ai-field"><span>Who acts on it</span>
        <div class="ln-seg" role="group" aria-label="Who acts on it">${Object.entries(WHO).map(([k, v]) => `<button type="button" data-who="${k}" aria-pressed="${l.who === k}">${v}</button>`).join('')}</div>
        <div class="ai-muted ai-small">${WHO_HINT[l.who]}</div></div>
      <label class="ai-field"><span>When the AI puts a tab here</span>
        <textarea id="lnHint" rows="2" maxlength="300" placeholder="For example: a pull request where my review is requested.">${esc(l.hint)}</textarea>
        <span class="ai-muted ai-small">One or two sentences. This goes into the prompt as this status’s meaning.</span></label>
      <div class="ln-box"><b>Row buttons</b>
        ${l.buttons.map((b, i) => actionRow(l, b, i, 'buttons')).join('')}
        ${l.buttons.length < MAX_BUTTONS ? '<button class="link ai-small" data-add="buttons" type="button">+ Second button</button>' : ''}
        <span class="ai-muted ai-small">The first is the main button (Enter). Links and text can use {url}, {title}, {group} and {summary}.</span></div>
      <div class="ln-box"><b>Moves in the resume card</b>
        ${l.moves.length ? l.moves.map((b, i) => actionRow(l, b, i, 'moves')).join('') : '<span class="ai-muted ai-small">No moves. Rows can still be dragged.</span>'}
        ${l.moves.length < MAX_MOVES ? '<button class="link ai-small" data-add="moves" type="button">+ Add move</button>' : ''}</div>
      <div class="ln-del"><button class="btn sm" id="lnDel" type="button" ${lanes.length < 2 ? 'disabled' : ''}>Delete lane</button></div>`;
  }
  function renderPreview() {
    pv.innerHTML = lanes.map((l, li) => {
      const rows = EXAMPLES.filter((_, i) => i % lanes.length === li).slice(0, 2);
      const quiet = l.who !== 'you';
      return `<div class="ln-pv-lane${quiet ? ' quiet' : ''}" style="--lc:${l.who === 'nobody' ? 'var(--faint)' : `var(--g-${l.color})`}">
        <div class="ln-pv-head"><i></i>${esc(l.label || 'Untitled')}</div>
        ${rows.map(r => `<div class="ln-pv-row"><div class="n"><s style="background:var(--g-${GCOL[EXAMPLES.indexOf(r)]})"></s>${esc(r)}</div>
          <div class="b">${l.who === 'you' ? '<span class="ack">✓</span>' : ''}${[...l.buttons].reverse().map(b => `<span class="act">${esc(b.label || 'Answer')}</span>`).join('')}</div></div>`).join('') || '<div class="ln-pv-empty">Nothing here.</div>'}
      </div>`;
    }).join('');
  }
  const touch = (full = false) => { dirty = true; if (full) render(); else { renderList(); renderPreview(); } };

  list.addEventListener('click', e => {
    if (e.target.closest('#lnAdd')) {
      // A new lane goes above the lanes nobody acts on, so parked work stays at the bottom.
      const at = lanes.findIndex(l => l.who === 'nobody');
      sel = at < 0 ? lanes.length : at;
      lanes.splice(sel, 0, { id: slug('new lane', lanes.map(l => l.id)), _new: true, label: 'New lane', color: 'yellow', who: 'you', hint: '', buttons: [{ label: 'Open', action: 'open' }], moves: [] });
      touch(true); $('lnName')?.select(); return;
    }
    const it = e.target.closest('.ln-item[data-i]');
    if (it) { sel = +it.dataset.i; render(); }
  });
  const moveLane = (from, to) => { const [m] = lanes.splice(from, 1); lanes.splice(to, 0, m); sel = to; touch(true); };
  list.addEventListener('keydown', e => {
    const it = e.target.closest('.ln-item[data-i]');
    if (!it || !e.altKey || (e.key !== 'ArrowUp' && e.key !== 'ArrowDown')) return;
    e.preventDefault();
    const i = +it.dataset.i, j = i + (e.key === 'ArrowUp' ? -1 : 1);
    if (j < 0 || j >= lanes.length) return;
    moveLane(i, j);
    list.querySelector(`.ln-item[data-i="${j}"]`)?.focus();
  });
  let dragI = null;
  list.addEventListener('dragstart', e => { const it = e.target.closest('.ln-item[data-i]'); if (!it) return; dragI = +it.dataset.i; e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', String(dragI)); });
  list.addEventListener('dragover', e => { if (dragI != null && e.target.closest('.ln-item[data-i]')) e.preventDefault(); });
  list.addEventListener('drop', e => {
    const it = e.target.closest('.ln-item[data-i]');
    if (!it || dragI == null) return;
    e.preventDefault();
    moveLane(dragI, +it.dataset.i);
    dragI = null;
  });
  list.addEventListener('dragend', () => { dragI = null; });

  form.addEventListener('input', e => {
    const l = lanes[sel];
    if (e.target.id === 'lnName') { l.label = e.target.value; return touch(); }
    if (e.target.id === 'lnHint') { l.hint = e.target.value; return touch(); }
    const row = e.target.closest('.ln-act[data-kind]');
    if (!row) return;
    const b = l[row.dataset.kind][+row.dataset.i];
    const f = e.target.dataset.f;
    b[f] = e.target.value;
    if (f === 'action') {
      if ((b.action === 'move' || b.action === 'openMove') && !b.to) b.to = firstTarget(l);
      if (b.action !== 'move' && b.action !== 'openMove') delete b.to;
      if (b.action !== 'link' && b.action !== 'copy') delete b.arg;
      return touch(true);
    }
    touch(f === 'to');
  });
  form.addEventListener('click', e => {
    const l = lanes[sel];
    const t = e.target.closest('button');
    if (!t || !l) return;
    if (t.dataset.color) { l.color = t.dataset.color; return touch(true); }
    if (t.dataset.who) { l.who = t.dataset.who; return touch(true); }
    if (t.dataset.add === 'buttons') { l.buttons.push({ label: 'Open', action: 'open' }); return touch(true); }
    if (t.dataset.add === 'moves') { l.moves.push({ label: 'Move', to: firstTarget(l) }); return touch(true); }
    if (t.dataset.del) { const [k, i] = t.dataset.del.split(':'); l[k].splice(+i, 1); return touch(true); }
    if (t.id === 'lnDel') {
      const gone = lanes.splice(sel, 1)[0];
      // Buttons and moves that went to the deleted lane go nowhere now: drop them.
      for (const x of lanes) {
        x.moves = x.moves.filter(m => m.to !== gone.id);
        x.buttons = x.buttons.filter(b => b.to !== gone.id);
        if (!x.buttons.length) x.buttons = [{ label: 'Open', action: 'open' }];
      }
      sel = Math.max(0, sel - 1);
      touch(true);
      toast(`Deleted ${esc(gone.label || 'the lane')}. When you save, its groups follow their tabs again, and tabs it held are read again.`);
    }
  });
  $('lnPreset').onchange = e => {
    const p = PRESETS[e.target.value];
    if (!p) return;
    lanes = cloneLanes(p.lanes); sel = 0; dirty = true; render();
    e.target.value = '';
    toast(`Loaded ${esc(p.name)}. Save to use it.`);
  };
  render();

  return {
    changed: () => dirty,
    collect() {
      const names = new Set();
      for (const [i, l] of lanes.entries()) {
        const name = l.label.trim();
        if (!name) return fail(i, 'Every lane needs a name.');
        if (/^(done|reference)$/i.test(name)) return fail(i, `“${name}” is already taken by a built-in status. Pick another name.`);
        if (names.has(name.toLowerCase())) return fail(i, `Two lanes are called “${name}”. Give each its own name.`);
        names.add(name.toLowerCase());
        if (l.buttons.some(b => (b.action === 'link' || b.action === 'copy') && !String(b.arg || '').trim())) return fail(i, `A button on ${name} needs its link or text.`);
        if (l.buttons.some(b => b.action !== 'open' && !b.label.trim())) return fail(i, `A button on ${name} needs a label.`);
      }
      // Lanes added here get their id from their final name, so the AI sees a readable status.
      const remap = {};
      const taken = lanes.filter(l => !l._new).map(l => l.id);
      for (const l of lanes.filter(x => x._new)) { const id = slug(l.label, taken); taken.push(id); remap[l.id] = id; }
      const out = lanes.map(l => ({
        ...l, id: remap[l.id] || l.id, _new: undefined,
        buttons: l.buttons.map(b => (b.to ? { ...b, to: remap[b.to] || b.to } : b)),
        moves: l.moves.map(m => ({ ...m, to: remap[m.to] || m.to })),
      }));
      return { lanes: cleanLanes(out) };
    },
  };
  function fail(i, error) { sel = i; render(); box.querySelector('#setTab-board')?.click(); return { error }; }
}
