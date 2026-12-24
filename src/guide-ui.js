// Settings › Agent guide: the system prompt your agents share, all of it yours to edit. Your instructions for all
// of them, what your tabs are for, and each project's context and memory. Rules: lib/guide.js.

import { GUIDE_KEY, MAX_GUIDE, MAX_CONTEXT, MAX_TAB_RULES, MAX_PATTERN, MAX_ABOUT, MAX_FACT, cleanGuide, projectKey, projectName, matchesTab, aboutUrl, siteOf, editFacts, systemParts, missingSignals, DEFAULT_INSTRUCTIONS } from './lib/guide.js';
import { loadGuide, loadMemory } from './lib/guide-store.js';
import { compilePattern } from './lib/ai-core.js';

let guide = cleanGuide(null);
/** Keep the guide at hand for the cards. */
export async function initGuide(ctx) {
  guide = await loadGuide().catch(() => guide);
  chrome.storage.onChanged.addListener((ch, area) => {
    if (area !== 'local' || !ch[GUIDE_KEY]) return;
    guide = cleanGuide(ch[GUIDE_KEY].newValue);
    ctx.renderBoardIfShown();
  });
}
/** What a tab is for, in your words ('' when you haven't said). */
export const aboutTab = url => aboutUrl(guide, url);

export const guideIcon = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 6.5C10 5 7 4.5 3.5 4.5v14c3.5 0 6.5.5 8.5 2 2-1.5 5-2 8.5-2v-14C17 4.5 14 5 12 6.5zM12 6.5v14"/></svg>';

export function guidePanelHtml() {
  return `<h3 class="first">Agent guide</h3>
    <p class="ai-muted ai-small">This is the system prompt every agent gets. Tab Desk adds only a note on where the agent works. Changes count from the next time an agent starts.</p>
    <label class="ai-field"><span>Instructions for every agent</span><textarea id="gdAll" rows="18" maxlength="${MAX_GUIDE}" spellcheck="false"></textarea></label>
    <ul class="gd-missing" id="gdMissing" hidden></ul>
    <div class="wp-foot"><button class="link ai-small" id="gdReset" type="button">Go back to the default</button></div>
    <h3>What your tabs are for</h3>
    <p class="ai-muted ai-small">An agent gets the address of every tab on its card. Say what each site is, and it knows which one to use for what.</p>
    <div class="gd-tabs" id="gdTabs"></div>
    <div class="wp-foot"><button class="link ai-small" id="gdAdd" type="button">+ Add an address</button><button class="link ai-small" id="gdOpen" type="button">Add the sites I have open</button></div>
    <h3>Projects</h3>
    <p class="ai-muted ai-small">A project is a folder agents work in. They already read the CLAUDE.md in it.</p>
    <label class="ai-field gd-project"><span>Project</span><select id="gdProject"></select></label>
    <label class="ai-field" id="gdNewBox" hidden><span>Folder on this computer</span><input type="text" id="gdNew" spellcheck="false" maxlength="500" placeholder="~/code/app"></label>
    <div id="gdProjectBox"></div>
    <details class="gd-preview"><summary>See what an agent reads</summary>
      <p class="ai-muted ai-small">Claude Code gets this on top of its own system prompt, then a note on where it works (folder, branch, not losing your changes there), and then your message or task with the card’s tabs and links.</p>
      <label class="ai-field gd-project"><span>As read by</span><select id="gdAs"></select></label>
      <div id="gdPreview"></div></details>`;
}

/** What Settings needs to open: the guide, the memory, and every folder agents know. */
export async function loadGuidePanel() {
  const [g, memory, got] = await Promise.all([loadGuide(), loadMemory(), chrome.storage.local.get(['agentFolders', 'workItems', 'agentRuns'])]);
  const folders = [...(got.agentRuns || []).map(r => r.folder), ...Object.values(got.workItems || {}).map(i => i.folder), ...Object.values(got.agentFolders || {}), ...Object.keys(memory), ...Object.keys(g.projects)];
  return { guide: g, memory, folders: [...new Set(folders.map(projectKey).filter(Boolean))] };
}

/** Wire the editor. o.project: the folder to show. Returns { collect() → { guide, memory } | { error }, changed() }. */
export function wireGuide(box, { guide: saved, memory, folders }, { esc, toast, agents = [], project = '' }) {
  const $ = id => box.querySelector('#' + id);
  const NEW = '\n';
  let dirty = false;
  const g = { v: saved.v, instructions: saved.instructions, tabs: saved.tabs.map(t => ({ ...t })), projects: { ...saved.projects } };
  const list = [...new Set([projectKey(project), ...folders, ...agents.map(a => projectKey(a.folder))].filter(Boolean))];
  let sel = projectKey(project) || list[0] || NEW;
  const changes = {}; // folder → { edits, removed, added }
  const changeOf = k => (changes[k] ||= { edits: {}, removed: [], added: [] });

  $('gdAll').value = g.instructions;
  const checkAll = () => {
    const gone = missingSignals(g.instructions);
    $('gdMissing').innerHTML = `<li>Your instructions no longer ask for ${gone.length > 1 ? 'these lines' : 'this line'}, which Tab Desk acts on:</li>${gone.map(s => `<li><b>${esc(s.word)}</b> ${esc(s.does)}</li>`).join('')}`;
    $('gdMissing').hidden = !gone.length;
    $('gdReset').hidden = g.instructions.trim() === DEFAULT_INSTRUCTIONS;
  };
  $('gdAll').oninput = e => { g.instructions = e.target.value; dirty = true; checkAll(); };
  $('gdReset').onclick = () => {
    const mine = g.instructions;
    $('gdAll').value = g.instructions = DEFAULT_INSTRUCTIONS; dirty = true; checkAll();
    toast('The default instructions are back.', () => { $('gdAll').value = g.instructions = mine; checkAll(); });
  };
  checkAll();

  /* What tabs are for. */
  const tabsEl = $('gdTabs');
  function renderTabs() {
    tabsEl.innerHTML = g.tabs.map((t, i) => `<div class="gd-tab" data-i="${i}"><input type="text" data-f="pattern" spellcheck="false" maxlength="${MAX_PATTERN}" value="${esc(t.pattern)}" placeholder="grafana.example.com" aria-label="Address"><input type="text" data-f="about" maxlength="${MAX_ABOUT}" value="${esc(t.about)}" placeholder="What it’s for, and how to use it" aria-label="What it’s for"><button class="icon-btn ln-x" data-del="${i}" type="button" aria-label="Remove ${esc(t.pattern || 'this address')}" title="Remove">✕</button></div>`).join('');
    $('gdAdd').disabled = $('gdOpen').disabled = g.tabs.length >= MAX_TAB_RULES;
  }
  tabsEl.oninput = e => { const row = e.target.closest('.gd-tab'); if (row) { g.tabs[+row.dataset.i][e.target.dataset.f] = e.target.value; dirty = true; } };
  tabsEl.onclick = e => { const b = e.target.closest('[data-del]'); if (b) { g.tabs.splice(+b.dataset.del, 1); dirty = true; renderTabs(); } };
  const focusRow = (i, f) => tabsEl.querySelector(`[data-i="${i}"] [data-f=${f}]`)?.focus();
  $('gdAdd').onclick = () => { g.tabs.push({ pattern: '', about: '' }); renderTabs(); focusRow(g.tabs.length - 1, 'pattern'); };
  $('gdOpen').onclick = async () => {
    const urls = (await chrome.tabs.query({}).catch(() => [])).map(t => t.url || '').filter(u => siteOf(u));
    const sites = [...new Set(urls.filter(u => !g.tabs.some(t => t.pattern && matchesTab(t.pattern, u))).map(siteOf))].slice(0, MAX_TAB_RULES - g.tabs.length);
    if (!sites.length) { toast('Every site you have open is already here.'); return; }
    const first = g.tabs.length;
    g.tabs.push(...sites.map(pattern => ({ pattern, about: '' })));
    renderTabs(); focusRow(first, 'about');
  };

  /* Projects: context and memory. */
  const facts = k => editFacts(memory[k] || [], changes[k] || {});
  function renderProject() {
    const names = list.map(projectName);
    $('gdProject').innerHTML = list.map((f, i) => `<option value="${esc(f)}"${f === sel ? ' selected' : ''}>${esc(names.filter(n => n === names[i]).length > 1 ? f : names[i])}</option>`).join('') + `<option value="${NEW}"${sel === NEW ? ' selected' : ''}>Another folder…</option>`;
    $('gdProject').title = sel === NEW ? '' : sel;
    $('gdNewBox').hidden = sel !== NEW;
    if (sel === NEW) { $('gdProjectBox').innerHTML = ''; return; }
    const c = changes[sel] || { edits: {}, removed: [], added: [] };
    const known = (memory[sel] || []).filter(f => !c.removed.includes(f.id)).reverse();
    const row = (attr, text, who) => `<li><input type="text" ${attr} maxlength="${MAX_FACT}" value="${esc(text)}" title="${esc(text)}" aria-label="A note agents remember"><span>${esc(who || 'You')}</span><button class="icon-btn ln-x" type="button" ${attr.replace('data-', 'data-del-')} aria-label="Forget this" title="Forget this">✕</button></li>`;
    $('gdProjectBox').innerHTML = `<label class="ai-field"><span>What agents should know about ${esc(projectName(sel))}</span><textarea id="gdContext" rows="4" maxlength="${MAX_CONTEXT}" placeholder="What it is, how to run and test it, the environments, who owns what.">${esc(g.projects[sel] || '')}</textarea></label>
      <div class="ai-field"><span>What agents remember</span>
        ${known.length || c.added.length ? `<ul class="gd-mem">${c.added.map((t, i) => row(`data-new="${i}"`, t, '')).reverse().join('')}${known.map(f => row(`data-fact="${esc(f.id)}"`, c.edits[f.id] ?? f.text, c.edits[f.id] ? '' : f.who)).join('')}</ul>` : '<p class="ai-muted ai-small gd-none">Nothing yet. Agents add what they learn here, such as how to run the tests, and the next agent starts with it.</p>'}
        <div class="gd-add"><input type="text" id="gdFact" maxlength="${MAX_FACT}" placeholder="Add something to remember" aria-label="Add something to remember"><button class="btn sm" id="gdFactAdd" type="button">Add</button></div></div>`;
  }
  $('gdProject').onchange = e => { sel = e.target.value; renderProject(); if (sel === NEW) $('gdNew').focus(); };
  $('gdNew').onchange = e => {
    const k = projectKey(e.target.value);
    if (!k) return;
    if (!list.includes(k)) list.push(k);
    sel = k; e.target.value = ''; renderProject(); $('gdContext').focus();
  };
  const addFact = () => { const t = $('gdFact').value.trim(); if (!t) return false; changeOf(sel).added.push(t); dirty = true; return true; };
  const pbox = $('gdProjectBox');
  pbox.oninput = e => {
    const d = e.target.dataset;
    if (e.target.id === 'gdContext') g.projects[sel] = e.target.value;
    else if (d.fact) changeOf(sel).edits[d.fact] = e.target.value;
    else if (d.new) changeOf(sel).added[+d.new] = e.target.value;
    else return;
    dirty = true;
  };
  pbox.onclick = e => {
    const b = e.target.closest('button');
    if (!b) return;
    if (b.id === 'gdFactAdd') { if (addFact()) renderProject(); $('gdFact').focus(); return; }
    if (b.dataset.delFact) changeOf(sel).removed.push(b.dataset.delFact);
    else if (b.dataset.delNew) changeOf(sel).added.splice(+b.dataset.delNew, 1);
    else return;
    dirty = true; renderProject();
  };
  pbox.onkeydown = e => { if (e.key === 'Enter' && e.target.id === 'gdFact') { e.preventDefault(); if (addFact()) { renderProject(); $('gdFact').focus(); } } };

  const pre = box.querySelector('.gd-preview');
  const preview = () => {
    if (!pre.open) return;
    const folder = sel === NEW ? '' : sel;
    const a = agents[+$('gdAs').value] || { name: 'Agent', instructions: '', level: 'edit' };
    const FROM = {
      all: 'Instructions for every agent', tabs: 'What your tabs are for', project: `What agents should know about ${projectName(folder)}`,
      memory: 'What agents remember', agent: `${a.name}’s own instructions`,
    };
    $('gdPreview').innerHTML = systemParts(a, cleanGuide(g), { folder, memory: facts(folder) }).map(p => `<section class="gd-part"><header><b>${esc(FROM[p.from])}</b>${p.from === 'agent' ? '<button class="link ai-small" data-goagents type="button">Edit in Agents</button>' : ''}</header><pre>${esc(p.text)}</pre></section>`).join('') || '<p class="ai-muted ai-small">Nothing. Agents start with only your message or task.</p>';
  };
  $('gdAs').innerHTML = agents.map((a, i) => `<option value="${i}">${esc(a.name)}</option>`).join('') || '<option>Any agent</option>';
  $('gdPreview').onclick = e => { if (e.target.closest('[data-goagents]')) box.querySelector('#setTab-agents').click(); };
  pre.addEventListener('toggle', preview);
  box.querySelector('#setPanel-guide').addEventListener('input', preview);
  box.querySelector('#setPanel-guide').addEventListener('click', () => setTimeout(preview));

  renderTabs(); renderProject();
  if (project) $('gdProject').closest('label').previousElementSibling.previousElementSibling.scrollIntoView({ block: 'start' }); // from a card: its project
  return {
    changed: () => dirty,
    collect() {
      if (sel !== NEW && $('gdFact') && addFact()) renderProject(); // typed, Add not pressed
      const bad = g.tabs.findIndex(t => t.about.trim() && !compilePattern(t.pattern));
      if (bad >= 0) {
        box.querySelector('#setTab-guide').click();
        focusRow(bad, 'pattern');
        return { error: g.tabs[bad].pattern.trim() ? `“${g.tabs[bad].pattern.trim()}” isn’t an address. Use one like grafana.example.com or github.com/acme/app.` : 'Say which address this is for, like grafana.example.com.' };
      }
      return { guide: cleanGuide(g), memory: changes };
    },
  };
}
