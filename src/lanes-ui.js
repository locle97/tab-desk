// Settings › Stages: edit your production line (lib/lanes.js). The stages on the left, in order (drag,
// or Alt+↑/↓), the selected stage's editor on the right, presets above and a small preview below.
// ai-ui.js puts this in the settings dialog and saves what collect() returns.

import { COLORS, WHO, WHO_HINT, ACTIONS, PRESETS, MAX_LANES, MAX_BUTTONS, cleanLanes, cloneLanes, slug } from './lib/lanes.js';

const EXAMPLES = ['Payments webhook', 'Billing refactor', 'Onboarding flow', 'Flaky e2e hunt', 'Release notes', 'Docs site'];
const GCOL = ['orange', 'blue', 'green', 'purple', 'grey', 'cyan'];

export function lanesPanelHtml(esc) {
  return `<h3 class="first">Stages</h3>
    <p class="ai-muted ai-small">Every tab group is one task, and it moves along these stages one at a time: forward to the next stage, or back to an earlier one. For each task the AI checks the current stage’s rule and says whether it’s ready for the next stage, still in progress, or needs you. Done is always the end of the line.</p>
    <label class="ai-field ln-preset"><span>Start from a preset</span><select id="lnPreset"><option value="">Choose a preset…</option>${Object.entries(PRESETS).map(([k, p]) => `<option value="${k}">${esc(p.name)}</option>`).join('')}</select></label>
    <div class="ln-editor"><nav class="ln-list" id="lnList" aria-label="Stages"></nav><div class="ln-form" id="lnForm"></div></div>
    <h3>Preview</h3>
    <div class="ln-pv" id="lnPv" aria-label="Board preview"></div>
    <p class="ai-muted ai-small">Tasks in a stage you delete go back to the first stage.</p>`;
}

/** Wire the editor. Returns { collect() → { lanes } | { error }, changed() }. */
export function wireLanes(box, saved, { esc, toast }) {
  let lanes = cloneLanes(saved);
  let sel = 0;
  let dirty = false;
  const $ = id => box.querySelector('#' + id);
  const list = $('lnList'), form = $('lnForm'), pv = $('lnPv');
  const nextLabel = i => (lanes[i + 1]?.label || (i + 1 < lanes.length ? 'Untitled' : 'Done'));

  function render() { renderList(); renderForm(); renderPreview(); }
  function renderList() {
    list.innerHTML = `<div class="ln-sec">Your stages · ${lanes.length}</div>` +
      lanes.map((l, i) => `<button class="ln-item" type="button" draggable="true" data-i="${i}" aria-current="${i === sel}"><span class="grip" aria-hidden="true">⋮⋮</span><span class="num" style="background:var(--g-${l.color})">${i + 1}</span><span class="nm">${esc(l.label || 'Untitled')}</span><span class="who">${WHO[l.who]}</span></button>`).join('') +
      `<div class="ln-item fixed"><span class="grip"></span><span class="num done">✓</span><span class="nm">Done</span><span class="who">end</span></div>
       <button class="btn sm ln-add" id="lnAdd" type="button" ${lanes.length >= MAX_LANES ? 'disabled' : ''}>+ Add stage</button>
       <div class="ai-muted ai-small ln-tip">Drag to change the order. Alt+↑/↓ moves the selected stage.</div>`;
  }
  const buttonRow = (b, i) => {
    const needsArg = b.action === 'link' || b.action === 'copy';
    return `<div class="ln-act" data-kind="buttons" data-i="${i}">
      <input type="text" data-f="label" value="${esc(b.label)}" maxlength="24" aria-label="Label" placeholder="Label">
      <select data-f="action" aria-label="What it does">${Object.entries(ACTIONS).map(([k, v]) => `<option value="${k}"${b.action === k ? ' selected' : ''}>${v}</option>`).join('')}</select>
      ${needsArg ? `<input type="text" data-f="arg" value="${esc(b.arg || '')}" maxlength="500" placeholder="${b.action === 'link' ? 'https://example.com/search?q={title}' : 'Text with {url}'}" aria-label="${b.action === 'link' ? 'Link' : 'Text'}" title="Use {url}, {title}, {group} and {summary}">` : '<span></span>'}
      <button class="icon-btn ln-x" data-del="${i}" type="button" aria-label="Remove">✕</button>
    </div>`;
  };
  function renderForm() {
    const l = lanes[sel];
    if (!l) { form.innerHTML = '<p class="ai-muted ai-small">Add a stage to start.</p>'; return; }
    const watchSel = l.watch === 'ready' ? 'ready' : l.watch ? 'custom' : '';
    form.innerHTML = `
      <label class="ai-field"><span>Name</span><input type="text" id="lnName" maxlength="40" value="${esc(l.label)}"></label>
      <div class="ai-field"><span>Color</span><div class="ln-colors" role="group" aria-label="Color">${COLORS.map(c => `<button type="button" data-color="${c}" style="background:var(--g-${c})" aria-label="${c}" aria-pressed="${l.color === c}"></button>`).join('')}</div></div>
      <div class="ai-field"><span>Who works in it</span>
        <div class="ln-seg" role="group" aria-label="Who works in it">${Object.entries(WHO).map(([k, v]) => `<button type="button" data-who="${k}" aria-pressed="${l.who === k}">${v}</button>`).join('')}</div>
        <div class="ai-muted ai-small">${WHO_HINT[l.who]}</div></div>
      <label class="ai-field"><span>Ready for ${esc(nextLabel(sel))} when…</span>
        <textarea id="lnExit" rows="2" maxlength="300" placeholder="For example: the pull request is approved and its checks pass.">${esc(l.exit)}</textarea>
        <span class="ai-muted ai-small">The AI checks the task’s pages against this and says Ready, Not yet (with what’s left) or Needs you.</span></label>
      <label class="ai-check ln-auto"><input type="checkbox" id="lnAuto" ${l.auto ? 'checked' : ''}><span>Move on to ${esc(nextLabel(sel))} by itself when it’s ready</span></label>
      <p class="ai-muted ai-small ai-indent">Off: the row shows “Ready for ${esc(nextLabel(sel))}” and waits for you to press it.</p>
      <label class="ai-field"><span>Watch every task in this stage</span>
        <select id="lnWatch"><option value=""${watchSel === '' ? ' selected' : ''}>Don’t watch</option><option value="ready"${watchSel === 'ready' ? ' selected' : ''}>Until it’s ready for ${esc(nextLabel(sel))}</option><option value="custom"${watchSel === 'custom' ? ' selected' : ''}>With my own words…</option></select>
        <span class="ai-muted ai-small">A watcher starts when a task enters this stage, checks every minute, and notifies you.</span></label>
      ${watchSel === 'custom' ? `<label class="ai-field"><span>Tell me when…</span><textarea id="lnWatchText" rows="2" maxlength="400" placeholder="For example: the agent stops running or asks me something.">${esc(l.watch)}</textarea></label>` : ''}
      <div class="ln-box"><b>Extra row buttons</b>
        <span class="ai-muted ai-small">The main button is always “Move to ${esc(nextLabel(sel))}” (or Answer when it needs you). Links and text can use {url}, {title}, {group} and {summary}.</span>
        ${l.buttons.map(buttonRow).join('')}
        ${l.buttons.length < MAX_BUTTONS ? '<button class="link ai-small" data-add="buttons" type="button">+ Add a button</button>' : ''}</div>
      <div class="ln-del"><button class="btn sm" id="lnDel" type="button" ${lanes.length < 2 ? 'disabled' : ''}>Delete stage</button></div>`;
  }
  function renderPreview() {
    pv.innerHTML = lanes.map((l, li) => {
      const rows = EXAMPLES.filter((_, i) => i % lanes.length === li).slice(0, 2);
      return `<div class="ln-pv-lane${l.who === 'agent' ? ' quiet' : ''}" style="--lc:var(--g-${l.color})">
        <div class="ln-pv-head"><i></i>${li + 1} · ${esc(l.label || 'Untitled')}</div>
        ${rows.map((r, ri) => `<div class="ln-pv-row"><div class="n"><s style="background:var(--g-${GCOL[EXAMPLES.indexOf(r)]})"></s>${esc(r)}</div>
          <div class="b"><span class="act${ri === 0 ? ' go' : ''}">${esc(`Move to ${nextLabel(li)}`)}${ri === 0 ? ' →' : ''}</span></div></div>`).join('') || '<div class="ln-pv-empty">Nothing here.</div>'}
      </div>`;
    }).join('');
  }
  const touch = (full = false) => { dirty = true; if (full) render(); else { renderList(); renderPreview(); } };

  list.addEventListener('click', e => {
    if (e.target.closest('#lnAdd')) {
      lanes.push({ id: slug('new stage', lanes.map(l => l.id)), _new: true, label: 'New stage', color: 'yellow', who: 'you', exit: '', auto: false, watch: '', buttons: [] });
      sel = lanes.length - 1; touch(true); $('lnName')?.select(); return;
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
    if (e.target.id === 'lnExit') { l.exit = e.target.value; return touch(); }
    if (e.target.id === 'lnAuto') { l.auto = e.target.checked; return touch(); }
    if (e.target.id === 'lnWatch') { l.watch = e.target.value === 'custom' ? (l.watch && l.watch !== 'ready' ? l.watch : 'The agent stops running or asks me something.') : e.target.value; return touch(true); }
    if (e.target.id === 'lnWatchText') { l.watch = e.target.value || ' '; return touch(); }
    const row = e.target.closest('.ln-act[data-kind]');
    if (!row) return;
    const b = l.buttons[+row.dataset.i];
    const f = e.target.dataset.f;
    b[f] = e.target.value;
    if (f === 'action') { if (b.action !== 'link' && b.action !== 'copy') delete b.arg; return touch(true); }
    touch();
  });
  form.addEventListener('click', e => {
    const l = lanes[sel];
    const t = e.target.closest('button');
    if (!t || !l) return;
    if (t.dataset.color) { l.color = t.dataset.color; return touch(true); }
    if (t.dataset.who) { l.who = t.dataset.who; return touch(true); }
    if (t.dataset.add === 'buttons') { l.buttons.push({ label: 'Open', action: 'open' }); return touch(true); }
    if (t.dataset.del != null) { l.buttons.splice(+t.dataset.del, 1); return touch(true); }
    if (t.id === 'lnDel') {
      const gone = lanes.splice(sel, 1)[0];
      sel = Math.max(0, sel - 1);
      touch(true);
      toast(`Deleted ${esc(gone.label || 'the stage')}. When you save, its tasks go back to the first stage.`);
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
        if (!name) return fail(i, 'Every stage needs a name.');
        if (/^done$/i.test(name)) return fail(i, '“Done” is already the end of the line. Pick another name.');
        if (names.has(name.toLowerCase())) return fail(i, `Two stages are called “${name}”. Give each its own name.`);
        names.add(name.toLowerCase());
        if (!l.exit.trim()) return fail(i, `Say when ${name} is ready for the next stage.`);
        if (l.buttons.some(b => (b.action === 'link' || b.action === 'copy') && !String(b.arg || '').trim())) return fail(i, `A button on ${name} needs its link or text.`);
        if (l.buttons.some(b => !b.label.trim())) return fail(i, `A button on ${name} needs a label.`);
      }
      // Stages added here get their id from their final name.
      const taken = lanes.filter(l => !l._new).map(l => l.id);
      const out = lanes.map(l => { if (!l._new) return l; const id = slug(l.label, taken); taken.push(id); return { ...l, id }; });
      return { lanes: cleanLanes(out.map(l => ({ ...l, watch: typeof l.watch === 'string' ? l.watch.trim() : l.watch }))) };
    },
  };
  function fail(i, error) { sel = i; render(); box.querySelector('#setTab-board')?.click(); return { error }; }
}
