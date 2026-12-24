// What agents may use without asking, beyond their own setting: the rules you chose "Always allow" for, and the
// words of a permission question. Pure: no chrome.* here. Storage: agent-runs.js. The helper asks and enforces
// (native-host/ "Permission questions"); the rules are Claude Code's ("Bash(npm test *)", "mcp__jira__search").
//
// Stored in chrome.storage.local:
//   agentAllowed: [{ id, rules, label, kind: 'command'|'tool'|'server', at }]  for every agent, oldest first

export const ALLOWED_KEY = 'agentAllowed';
export const MAX_ALLOWED = 200;
/** What agents can't do and don't ask for, as Settings says it (the helper's permissionArgs). */
export const NEVER = ['Merge a pull request, or make a release', 'Force-push, or push to main or master', 'Delete a repository, or your home folder', 'Change files, commit or push while on Look only'];

const cap = s => s && s[0].toUpperCase() + s.slice(1);
/** "claude.ai Atlassian", "plugin:figma:figma" → "Atlassian", "Figma". */
export function serverName(s) {
  const n = String(s || '').replace(/^claude[._ ]ai[ _]/i, '').replace(/^plugin[:_]/, '').split(':').at(-1).replace(/[_-]+/g, ' ').replace(/\bmcp\b/gi, '').replace(/\s+/g, ' ').trim();
  return cap(n || String(s || ''));
}
const lower = s => { const t = String(s || '').replace(/^mcp__.+?__/, '').replace(/[_-]+/g, ' ').trim(); return /^[A-Z][a-z]/.test(t) ? t.toLowerCase() : t; };

const commandOf = rule => { const m = /^Bash\((.*)\)$/s.exec(rule); return m ? m[1].replace(/\\([()\\])/g, '$1') : ''; };
/** The commands some rules cover, in words: "commands that start with npm test", "exactly node -p 1". */
function commandWords(rules) {
  const cmds = rules.map(commandOf), starts = cmds.filter(c => /^[^*]+ \*$/.test(c)).map(c => c.slice(0, -2)), like = cmds.filter(c => /\*/.test(c) && !/^[^*]+ \*$/.test(c)), one = cmds.filter(c => !/\*/.test(c));
  return [starts.length && `commands that start with ${starts.join(' or ')}`, like.length && `commands like ${like.join(' or ')}`, one.length && `exactly ${one.join(' and ')}`].filter(Boolean).join(', and ');
}

/**
 * A question in words. ask: as the helper gives it (askOf there). Returns { title, detail: [[name, value]], cmd, scope (what "Always allow" covers),
 * always (can it be offered?), all (the words of "everything of this server", or ''), line (all of it in one line) }.
 */
export function askWords(ask, name = 'The agent') {
  const always = !!ask.rules?.length;
  if (ask.tool === 'Bash') {
    return { title: `${name} wants to run a command`, detail: [], cmd: ask.cmd, always, all: '', line: ask.cmd,
      scope: always ? `“Always allow” covers ${commandWords(ask.rules)}.` : 'This one can only be allowed once: Claude Code can’t tell what else it would cover.' };
  }
  const server = ask.server && serverName(ask.server), tool = lower(ask.name || ask.tool);
  return { title: server ? `${name} wants to use ${server}` : `${name} wants to use ${ask.name || ask.tool}`, what: server ? cap(tool) : '', detail: ask.args || [], cmd: '', always, scope: '',
    all: ask.serverRule ? `Always allow everything in ${server}, not only “${tool}”` : '',
    line: [server ? cap(tool) : ask.name || ask.tool, ...(ask.args || []).slice(0, 2).map(([k, v]) => `${k}: ${v}`)].join(', ') };
}

/** What "Always allow" adds to the list for a question. wide: everything of its MCP server. */
export function ruleFor(ask, { wide = false, now = Date.now() } = {}) {
  const server = ask.server && serverName(ask.server);
  if (wide && ask.serverRule) return { id: ask.serverRule, rules: [ask.serverRule], label: `Everything in ${server}`, kind: 'server', at: now };
  if (!ask.rules?.length) return null;
  const label = ask.tool === 'Bash' ? cap(commandWords(ask.rules)) : server ? `${server}: ${lower(ask.name || ask.tool)}` : cap(ask.name || ask.tool);
  return { id: ask.rules.join('\n'), rules: ask.rules, label: label.slice(0, 500), kind: ask.tool === 'Bash' ? 'command' : 'tool', at: now };
}
export const addAllowed = (list, rule) => (rule ? [...(list || []).filter(x => x.id !== rule.id), rule].slice(-MAX_ALLOWED) : list || []);
/** The rules as the helper takes them. */
export const rulesOf = list => [...new Set((list || []).flatMap(x => x.rules || []))];
