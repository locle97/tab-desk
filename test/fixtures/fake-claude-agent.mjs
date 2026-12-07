#!/usr/bin/env node
// A fake `claude` for the agent tests: reads the prompt on stdin and prints a stream-json session like
// `claude -p --output-format stream-json --verbose`. It writes notes.txt in its folder, and its arguments
// to $FAKE_CLAUDE_LOG. The prompt picks what happens: "ask" ends with a NEEDS YOU question, "sleep" waits
// a long time (to be stopped), "fail" ends with an error result, "crash" exits without a result.
import { writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('9.9.9 (Claude Code)'); process.exit(0); }
if (process.env.FAKE_CLAUDE_LOG) appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ args, cwd: process.cwd() }) + '\n');
const sid = args[args.indexOf(args.includes('--resume') ? '--resume' : '--session-id') + 1];
let input = '';
process.stdin.on('data', d => { input += d; });
process.stdin.on('end', async () => {
  const out = o => process.stdout.write(JSON.stringify({ session_id: sid, ...o }) + '\n');
  out({ type: 'system', subtype: 'init', cwd: process.cwd(), model: 'claude-sonnet-5-5', tools: ['Read', 'Edit', 'Bash'] });
  const file = join(process.cwd(), 'notes.txt');
  out({ type: 'assistant', message: { content: [{ type: 'text', text: 'Let me look at the code.' }, { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: join(process.cwd(), 'a.txt') } }] } });
  out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'hi' }] } });
  writeFileSync(file, `task: ${input}\n`);
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't2', name: 'Write', input: { file_path: file, content: 'x' } }] } });
  out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't2', content: 'ok' }] } });
  out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't3', name: 'Bash', input: { command: 'git push origin main' } }] } });
  out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't3', is_error: true, content: 'Permission to use Bash with command git push origin main has been denied.' }] } });
  if (/sleep/.test(input)) await new Promise(r => setTimeout(r, 60000));
  if (/crash/.test(input)) process.exit(3);
  if (/fail/.test(input)) { out({ type: 'result', subtype: 'success', is_error: true, result: 'API Error: 529 overloaded', num_turns: 2, total_cost_usd: 0.01, api_error_status: 529 }); process.exit(1); }
  const result = /ask/.test(input) ? 'I fixed the test, but the e2e run needs a key.\n\nNEEDS YOU: Where should STRIPE_TEST_KEY come from?' : `Done. Wrote notes.txt for: ${input.trim().split('\n')[0]}`;
  out({ type: 'result', subtype: 'success', is_error: false, result, num_turns: 4, total_cost_usd: 0.12 });
});
