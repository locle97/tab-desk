// Settings: the tab strip, the Claude Code helper (agents and GitHub use it), GitHub badges, the parts
// watchers read on pages like one you picked, page access, your stages and your agents.

import { lanesPanelHtml, wireLanes } from './lanes-ui.js';
import { currentLanes } from './lib/board.js';
import { LANES_KEY } from './lib/lanes.js';
import { agentsPanelHtml, wireAgents, botIcon } from './agents-ui.js';
import { guidePanelHtml, wireGuide, loadGuidePanel, guideIcon } from './guide-ui.js';
import { saveGuide, applyMemory } from './lib/guide-store.js';
import { loadAgents, saveAgents, loadAllowed, dropAllowed } from './lib/agent-runs.js';
import { NEVER } from './lib/allowed.js';
import * as AI from './lib/ai.js';
import { claudeCodeInstallCommand } from './lib/ai-core.js';
import { getTabStrip, saveTabStrip } from './lib/tab-strip.js';

const IC = {
  lanes: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="5" height="16" rx="1.5"/><rect x="10" y="4" width="5" height="11" rx="1.5"/><rect x="17" y="4" width="4" height="7" rx="1.5"/></svg>',
  gear: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>',
};

let ctx = null;

/** c: { esc, toast, openModal, closeModal, render }. */
export function initSettings(c) {
  ctx = c;
  document.getElementById('settingsBtn')?.addEventListener('click', () => openSettings());
}

const esc = s => ctx.esc(s);
const LOCK = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="10.5" width="14" height="9.5" rx="2.5"/><path d="M8.5 10.5V8a3.5 3.5 0 0 1 7 0v2.5"/></svg>';
const CC_OK = 'tabdesk.claudeCodeOk';
const ccWorked = () => { try { return !!localStorage.getItem(CC_OK); } catch { return false; } };
const TAB_KEY = 'tabdesk.settingsTab';
const TABS = ['general', 'board', 'agents', 'guide', 'allowed'];
const lastTab = () => { try { const t = localStorage.getItem(TAB_KEY); return TABS.includes(t) ? t : 'general'; } catch { return 'general'; } };

/** The Claude Code helper part of Settings: Test connection, and the install command for each OS. */
function wireClaudeCode(box, os, extId) {
  const $b = sel => box.querySelector(sel);
  const cmd = $b('#ccCmd'), msg = $b('#ccMsg'), dot = $b('#ccDot');
  box.querySelectorAll('[data-os]').forEach(b => b.onclick = () => {
    box.querySelectorAll('[data-os]').forEach(x => { x.classList.toggle('on', x === b); x.setAttribute('aria-selected', String(x === b)); });
    cmd.value = claudeCodeInstallCommand(b.dataset.os, extId);
    $b('#ccUn').textContent = b.dataset.os === 'win' ? '-Uninstall' : '--uninstall';
  });
  $b('#ccCopy').onclick = async e => {
    try { await navigator.clipboard.writeText(cmd.value); } catch { cmd.select(); document.execCommand('copy'); }
    e.target.textContent = 'Copied';
    setTimeout(() => { e.target.textContent = 'Copy'; }, 1500);
  };
  $b('#ccTest').onclick = async e => {
    // Ask for the permission inside the click, before any other await.
    const granted = AI.requestNativeAccess();
    const btn = e.target;
    btn.disabled = true;
    dot.className = 'ai-dot downloading';
    msg.textContent = 'Checking the helper and Claude Code… (the first answer can take a few seconds)';
    try {
      if (!(await granted)) throw new Error('Chrome didn’t allow Tab Desk to talk to the helper. Press Test connection again and choose Allow.');
      const r = await AI.testClaudeCode((await AI.getSettings()).claudeCodeModel);
      dot.className = 'ai-dot available';
      msg.innerHTML = `<span class="ai-ok">Connected.</span> ${esc(r.claude || 'Claude Code')} answered with ${esc(r.model)}.`;
      try { localStorage.setItem(CC_OK, '1'); } catch {}
    } catch (err) {
      dot.className = 'ai-dot unavailable';
      msg.innerHTML = `<span class="ai-bad">${esc(err.message)}</span>`;
      if (err.code === 'host') $b('.ai-cc-install').open = true;
    } finally { btn.disabled = false; }
  };
}

/** A saved part for pages like one you watched: watchers on those pages read only that part. */
const pickRow = r => `<li data-pattern="${esc(r.pattern)}"><b><code>${esc(r.pattern)}</code></b><span>${esc(r.pick.label || 'A part of the page')}</span><button class="icon-btn" data-m="pickdel" type="button" title="Forget this part" aria-label="Forget the part for ${esc(r.pattern)}">${IC.close}</button></li>`;

export async function openSettings(opts = {}) {
  const s = await AI.getSettings();
  const access = await AI.hasPageAccess().catch(() => false);
  const extId = chrome.runtime.id;
  const os = /Win/i.test(navigator.userAgentData?.platform || navigator.platform) ? 'win' : /Mac/i.test(navigator.userAgentData?.platform || navigator.platform) ? 'mac' : 'linux';
  const strip = await getTabStrip();
  const agentDefs = await loadAgents().catch(() => []);
  const guideDefs = await loadGuidePanel();
  const allowed = await loadAllowed();
  const picks = (s.rules || []).filter(r => r.pick);
  const tab = TABS.includes(opts.tab) ? opts.tab : lastTab();
  const tabBtn = (id, icon, label) => `<button class="settings-tab" role="tab" id="setTab-${id}" data-tab="${id}" aria-controls="setPanel-${id}" aria-selected="${tab === id}" tabindex="${tab === id ? 0 : -1}" type="button">${icon}<span>${label}</span></button>`;
  ctx.openModal(`<div class="dialog-head"><h2>Settings</h2></div>
    <div class="settings-layout">
      <nav class="settings-nav" role="tablist" aria-label="Settings sections" aria-orientation="vertical">
        ${tabBtn('general', IC.gear, 'General')}${tabBtn('board', IC.lanes, 'Stages')}${tabBtn('agents', botIcon(), 'Agents')}${tabBtn('guide', guideIcon, 'Agent guide')}${tabBtn('allowed', LOCK, 'Permissions')}
      </nav>
      <div class="dialog-body ai-settings settings-panels">
      <section class="settings-panel" role="tabpanel" id="setPanel-general" aria-labelledby="setTab-general" ${tab === 'general' ? '' : 'hidden'}>
      <h3 class="first">Tab strip</h3>
      <label class="ai-check"><input type="checkbox" id="stripCollapseOthers" ${strip.collapseOthers ? 'checked' : ''}><span>Collapse other groups when I switch to a tab in a group</span></label>
      <p class="ai-muted ai-small ai-indent">Keeps only the active tab’s group open in Chrome’s tab bar, in that window. Ungrouped tabs leave the groups as they are.</p>

      <h3>Claude Code helper</h3>
      <p class="ai-muted ai-small">Agents run Claude Code on this computer, and GitHub badges read with <code>gh</code>, through a small helper installed once.</p>
      <div class="ai-status-line"><span class="ai-dot unavailable" id="ccDot"></span><span class="ai-cc-msg" id="ccMsg">Press Test connection to check the helper and your Claude Code sign-in.</span><button class="btn sm" id="ccTest" type="button">Test connection</button></div>
      <details class="ai-cc-install" ${ccWorked() ? '' : 'open'}><summary>Install the helper</summary>
        <p class="ai-small">Tab Desk can’t start programs on its own, so a small helper runs Claude Code and <code>gh</code> for it. It uses your existing sign-ins and never reads your credentials. You need <a href="https://nodejs.org" target="_blank" rel="noopener">Node.js 18+</a> and <a href="https://claude.com/claude-code" target="_blank" rel="noopener">Claude Code</a>, signed in (<code>claude</code> works in a terminal).</p>
        <p class="ai-small">In a terminal, from the Tab Desk folder (the one with <code>native-host</code> in it), run:</p>
        <div class="ai-cc-os" role="tablist" aria-label="Operating system">${[['mac', 'macOS'], ['linux', 'Linux'], ['win', 'Windows']].map(([k, l]) => `<button class="btn sm${k === os ? ' on' : ''}" type="button" role="tab" aria-selected="${k === os}" data-os="${k}">${l}</button>`).join('')}</div>
        <div class="ai-key-row"><input id="ccCmd" readonly spellcheck="false" value="${esc(claudeCodeInstallCommand(os, extId))}" aria-label="Install command"><button class="btn sm" id="ccCopy" type="button">Copy</button></div>
        <p class="ai-muted ai-small">This copy of Tab Desk has the ID <code>${esc(extId)}</code>, which the command includes. Then restart Chrome if Test connection says the helper isn’t installed. To remove it, run the same script with <code id="ccUn">${os === 'win' ? '-Uninstall' : '--uninstall'}</code>.</p>
      </details>

      <h3>GitHub</h3>
      <p class="ai-muted ai-small">Tab Desk uses the GitHub CLI (<code>gh</code>) on this computer through the helper above and your <code>gh auth login</code>.</p>
      <div class="ai-status-line"><span class="ai-dot unavailable" id="ghDot"></span><span id="ghMsg">Press Test gh to check the helper and the GitHub CLI.</span><button class="btn sm" id="ghTest" type="button">Test gh</button></div>
      <label class="ai-check"><input type="checkbox" id="aiPrBadges" ${s.prBadges ? 'checked' : ''}><span>Show badges for pull requests and Actions runs</span></label>
      <p class="ai-muted ai-small ai-indent">A tab on a GitHub pull request gets a badge on its row: CI, new Sonar issues and unresolved review comments. gh reads each PR every few minutes, and soon after CI finishes. A tab on an Actions run gets a badge for that run; a tab on a workflow page, for its latest run. Without gh, a badge shows CI from the tab.</p>

      <h3>Watching</h3>
      <p class="ai-muted ai-small">Parts you chose to read on every page like one you watched.</p>
      ${picks.length ? `<ul class="ai-glist" id="pickList">${picks.map(pickRow).join('')}</ul>` : '<p class="ai-muted ai-small">None yet. When you pick a part in the Watch sheet, you can keep it for pages like that one.</p>'}

      <h3>Privacy</h3>
      <div class="ai-status-line"><span class="ai-dot ${access ? 'available' : 'unavailable'}"></span><span id="aiAccessText">Page access: ${access ? 'Tab Desk can read the pages you watch.' : 'Off. Watching a page needs it.'}</span>
        <button class="btn sm" id="aiAccess" type="button">${access ? 'Revoke' : 'Allow'}</button></div>
      </section>

      <section class="settings-panel" role="tabpanel" id="setPanel-board" aria-labelledby="setTab-board" ${tab === 'board' ? '' : 'hidden'}>
      ${lanesPanelHtml(esc)}
      </section>

      <section class="settings-panel" role="tabpanel" id="setPanel-agents" aria-labelledby="setTab-agents" ${tab === 'agents' ? '' : 'hidden'}>
      ${agentsPanelHtml()}
      </section>

      <section class="settings-panel" role="tabpanel" id="setPanel-guide" aria-labelledby="setTab-guide" ${tab === 'guide' ? '' : 'hidden'}>
      ${guidePanelHtml()}
      </section>

      <section class="settings-panel" role="tabpanel" id="setPanel-allowed" aria-labelledby="setTab-allowed" ${tab === 'allowed' ? '' : 'hidden'}>
      <h3 class="first">Allowed without asking</h3>
      <p class="ai-muted ai-small">What you chose “Always allow” for in a chat. It counts for every agent. Remove one, and agents ask again from their next answer on.</p>
      <div id="pmList"></div>
      <h3>Never allowed</h3>
      <p class="ai-muted ai-small">Agents can’t do these, and don’t ask. What each agent may push is set under Agents.</p>
      <ul class="pm-never">${NEVER.map(t => `<li>${esc(t)}</li>`).join('')}</ul>
      </section>
      </div>
    </div>
    <div class="dialog-foot"><button class="btn" data-m="cancel" type="button">Cancel</button><button class="btn primary" data-m="ok" type="button">Save</button></div>`,
  box => {
    const $b = sel => box.querySelector(sel);
    box.classList.add('settings-dialog');
    // Sidebar tabs: click, or arrow keys while a tab is focused.
    const tabs = [...box.querySelectorAll('.settings-tab')];
    const show = (name, focusTab = false) => {
      tabs.forEach(t => {
        const on = t.dataset.tab === name;
        t.setAttribute('aria-selected', String(on));
        t.tabIndex = on ? 0 : -1;
        box.querySelector('#' + t.getAttribute('aria-controls')).hidden = !on;
        if (on && focusTab) t.focus();
      });
      box.querySelector('.settings-panels').scrollTop = 0;
      try { localStorage.setItem(TAB_KEY, name); } catch {}
    };
    tabs.forEach(t => {
      t.onclick = () => show(t.dataset.tab);
      t.onkeydown = e => {
        const i = tabs.indexOf(t);
        const j = { ArrowDown: i + 1, ArrowRight: i + 1, ArrowUp: i - 1, ArrowLeft: i - 1, Home: 0, End: tabs.length - 1 }[e.key];
        if (j == null) return;
        e.preventDefault();
        show(tabs[(j + tabs.length) % tabs.length].dataset.tab, true);
      };
    });
    const lanesEd = wireLanes(box, currentLanes(), { esc, toast: ctx.toast });
    const agentsEd = wireAgents(box, agentDefs, { esc, toast: ctx.toast });
    const guideEd = wireGuide(box, guideDefs, { esc, toast: ctx.toast, agents: agentDefs, project: opts.project });
    const dropped = new Set();
    const drawAllowed = () => {
      const left = allowed.filter(x => !dropped.has(x.id)).reverse(), what = { command: 'Command', server: 'MCP server', tool: 'Tool' };
      $b('#pmList').innerHTML = `${left.length ? `<ul class="pm-list">${left.map(x => `<li><span><b>${esc(x.label)}</b><span>${what[x.kind] || 'Tool'}, since ${esc(new Date(x.at).toLocaleDateString([], { day: 'numeric', month: 'long', year: 'numeric' }))}</span></span><button class="link ai-small" type="button" data-pmdrop="${esc(x.id)}" aria-label="Remove ${esc(x.label)}">Remove</button></li>`).join('')}</ul>` : '<p class="ai-muted ai-small">Nothing yet. Agents ask you first.</p>'}${dropped.size ? '<button class="link ai-small" type="button" data-pmback>Put back what you removed</button>' : ''}`;
    };
    $b('#pmList').onclick = e => { const d = e.target.closest('[data-pmdrop]'); if (d) dropped.add(d.dataset.pmdrop); else if (e.target.closest('[data-pmback]')) dropped.clear(); else return; drawAllowed(); };
    drawAllowed();
    wireClaudeCode(box, os, extId);
    const forget = new Set();
    box.querySelectorAll('[data-m=pickdel]').forEach(b => b.onclick = () => { const li = b.closest('li'); forget.add(li.dataset.pattern); li.remove(); });
    $b('[data-m=cancel]').onclick = ctx.closeModal;
    $b('#aiAccess').onclick = e => {
      const has = e.target.textContent === 'Revoke';
      (has ? AI.revokePageAccess() : AI.requestPageAccess()).then(async () => {
        const now = await AI.hasPageAccess().catch(() => false);
        await AI.saveSettings({ pageAccessDeclined: !now });
        e.target.textContent = now ? 'Revoke' : 'Allow';
        $b('#aiAccessText').textContent = `Page access: ${now ? 'Tab Desk can read the pages you watch.' : 'Off. Watching a page needs it.'}`;
        e.target.parentElement.querySelector('.ai-dot').className = `ai-dot ${now ? 'available' : 'unavailable'}`;
      });
    };
    $b('#ghTest').onclick = async e => {
      // Ask for the permission inside the click, before any other await.
      const granted = AI.requestNativeAccess();
      const btn = e.target, dot = $b('#ghDot'), msg = $b('#ghMsg');
      btn.disabled = true;
      dot.className = 'ai-dot downloading';
      msg.textContent = 'Checking the helper and gh…';
      try {
        if (!(await granted)) throw new Error('Chrome didn’t allow Tab Desk to talk to the helper. Press Test gh again and choose Allow.');
        const r = await AI.testGh();
        dot.className = 'ai-dot available';
        msg.innerHTML = `<span class="ai-ok">Ready.</span> ${esc(r.gh)}. Run <code>gh auth status</code> in a terminal to check it’s signed in.`;
      } catch (err) {
        dot.className = 'ai-dot unavailable';
        msg.innerHTML = `<span class="ai-bad">${esc(err.message)}</span>`;
      } finally { btn.disabled = false; }
    };
    $b('[data-m=ok]').onclick = async () => {
      const lanesOut = lanesEd.collect();
      if (lanesOut.error) { ctx.toast(esc(lanesOut.error)); return; }
      const agentsOut = agentsEd.collect();
      if (agentsOut.error) { ctx.toast(esc(agentsOut.error)); return; }
      const guideOut = guideEd.collect();
      if (guideOut.error) { ctx.toast(esc(guideOut.error)); return; }
      // Agents and badges talk to the helper: ask for native messaging inside the click, before any await.
      if ((agentsEd.changed() && agentsOut.agents.length) || ($b('#aiPrBadges').checked && !s.prBadges)) AI.requestNativeAccess();
      await saveTabStrip({ collapseOthers: $b('#stripCollapseOthers').checked });
      // Every Tab Desk page applies the new stages when this is stored (board-ui.js loadLanes).
      if (lanesEd.changed()) await chrome.storage.local.set({ [LANES_KEY]: lanesOut.lanes });
      if (agentsEd.changed()) await saveAgents(agentsOut.agents);
      if (guideEd.changed()) { await saveGuide(guideOut.guide); await applyMemory(guideOut.memory); }
      if (dropped.size) await dropAllowed([...dropped]);
      const patch = { prBadges: $b('#aiPrBadges').checked };
      if (forget.size) {
        const now = await AI.getSettings();
        patch.rules = now.rules.map(r => (forget.has(r.pattern) && r.pick ? (({ pick, ...rest }) => rest)(r) : r)).filter(r => r.pick || r.instructions || r.fields || r.watch);
      }
      await AI.saveSettings(patch);
      ctx.closeModal();
      ctx.render();
      ctx.toast('Settings saved');
    };
  });
}
