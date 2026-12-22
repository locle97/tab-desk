#!/usr/bin/env node
// A fake `claude` for the agent tests: reads the prompt on stdin and prints a stream-json session like
// `claude -p --output-format stream-json --verbose`. It writes notes.txt in its folder, and its arguments
// to $FAKE_CLAUDE_LOG. The prompt picks what happens: "ask" ends with a NEEDS YOU question, "sleep" waits
// a long time (to be stopped), "fail" ends with an error result, "crash" exits without a result.
import { writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('9.9.9 (Claude Code)'); process.exit(0); }
// `node --test` runs every file under test/, this one too; with no claude arguments there is nothing to fake, so stop (it would wait on stdin forever).
if (!args.includes('-p')) process.exit(0);
if (process.env.FAKE_CLAUDE_LOG) appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ args, cwd: process.cwd() }) + '\n');
const sid = args[args.indexOf(args.includes('--resume') ? '--resume' : '--session-id') + 1];
let input = '';
process.stdin.on('data', d => { input += d; });
process.stdin.on('end', async () => {
  const delay = +process.env.FAKE_CLAUDE_DELAY || 0;
  const out = async o => { process.stdout.write(JSON.stringify({ session_id: sid, ...o }) + '\n'); if (delay) await new Promise(r => setTimeout(r, delay)); };
  await out({ type: 'system', subtype: 'init', cwd: process.cwd(), model: 'claude-sonnet-5-5', tools: ['Read', 'Edit', 'Bash'] });
  // A realistic-looking session for screenshots (FAKE_CLAUDE_STORY=1).
  if (process.env.FAKE_CLAUDE_STORY) {
    const cwd = process.cwd();
    const reply = args.includes('--resume');
    const story = reply ? [
      ['Bash', { command: 'git commit -am "Make the retry schedule take a clock"' }],
      ['Bash', { command: 'git push origin HEAD:fix/webhook-retry' }],
    ] : [
      ['TodoWrite', { todos: [{ content: 'Read the failed run', status: 'in_progress' }, { content: 'Fix it', status: 'pending' }] }],
      ['Bash', { command: 'gh run view 88231 --log-failed' }],
      ['Read', { file_path: join(cwd, 'test/e2e/webhook-retry.spec.ts') }],
      ['Bash', { command: 'npm run test:e2e -- webhook-retry' }],
      ['Edit', { file_path: join(cwd, 'src/webhooks/retry.ts') }],
      ['Edit', { file_path: join(cwd, 'test/e2e/webhook-retry.spec.ts') }],
      ['Bash', { command: 'npm run test:e2e' }],
    ];
    let n = 0;
    for (const [name, inp] of story) {
      n++;
      await out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `s${n}`, name, input: inp }] } });
      await out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `s${n}`, content: 'ok', is_error: n === 4 && !reply } ] } });
    }
    writeFileSync(join(cwd, 'notes.txt'), 'story\n');
    const result = reply
      ? 'The retry test failed because it compared real timestamps. I made the retry schedule take a clock, and the test uses a fixed one now. All 38 webhook tests pass locally. I pushed 1 commit to fix/webhook-retry, and CI is running again on the PR.'
      : 'I found the cause: the retry test compares real timestamps, so it fails when the runner is slow. I changed the retry schedule to take a clock.\n\nNEEDS YOU: The e2e test needs STRIPE_TEST_KEY, which isn’t set in this folder, so I can’t check my fix locally. Should I skip the e2e run and push, and let CI check it?';
    await out({ type: 'result', subtype: 'success', is_error: false, result, num_turns: 9, total_cost_usd: reply ? 0.21 : 0.42 });
    return;
  }
  const file = join(process.cwd(), 'notes.txt');
  await out({ type: 'assistant', message: { content: [{ type: 'text', text: 'Let me look at the code.' }, { type: 'tool_use', id: 't1', name: 'Read', input: { file_path: join(process.cwd(), 'a.txt') } }] } });
  await out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'hi' }] } });
  writeFileSync(file, `task: ${input}\n`);
  await out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't2', name: 'Write', input: { file_path: file, content: 'x' } }] } });
  await out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't2', content: 'ok' }] } });
  await out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't3', name: 'Bash', input: { command: 'git push origin main' } }] } });
  await out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't3', is_error: true, content: 'Permission to use Bash with command git push origin main has been denied.' }] } });
  if (/sleep/.test(input)) await new Promise(r => setTimeout(r, 60000));
  if (/crash/.test(input)) process.exit(3);
  if (/fail/.test(input)) { await out({ type: 'result', subtype: 'success', is_error: true, result: 'API Error: 529 overloaded', num_turns: 2, total_cost_usd: 0.01, api_error_status: 529 }); process.exit(1); }
  const result = /\blearn\b/.test(input) ? 'The tests run with Docker up.\n\nREMEMBER: Start Docker before npm test, or 12 tests fail.\nREMEMBER: api_key: abc123' : /\bask\b/.test(input) ? 'I fixed the test, but the e2e run needs a key.\n\nNEEDS YOU: Where should STRIPE_TEST_KEY come from?' : `Done. Wrote notes.txt for: ${input.trim().split('\n')[0]}`;
  await out({ type: 'result', subtype: 'success', is_error: false, result, num_turns: 4, total_cost_usd: args.includes('--resume') ? 0.24 : 0.12 });
});
