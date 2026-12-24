#!/usr/bin/env node
// A fake `claude` for the agent tests: reads stream-json messages on stdin and prints a stream-json session like
// `claude -p --input-format stream-json --output-format stream-json --verbose --replay-user-messages`. Like the real one it
// reads a message sent while it works after its current step, answers late ones in a turn of their own, and ends with its input. It writes notes.txt in its folder, and its arguments
// to $FAKE_CLAUDE_LOG. The prompt picks what happens: "ask" ends with a NEEDS YOU question, "sleep" waits
// a long time (to be stopped), "why" answers with Markdown, "slow" takes a few more steps, "fail" ends with an error result, "crash" exits without a result.
import { writeFileSync, appendFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('9.9.9 (Claude Code)'); process.exit(0); }
// `node --test` runs every file under test/, this one too; with no claude arguments there is nothing to fake, so stop (it would wait on stdin forever).
if (!args.includes('-p')) process.exit(0);
if (process.env.FAKE_CLAUDE_LOG) appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ args, cwd: process.cwd() }) + '\n');
const sid = args[args.indexOf(args.includes('--resume') ? '--resume' : '--session-id') + 1];
const MARKDOWN = `## The second discount uses the wrong price

The check fails because of a **real bug**, not a flaky test. The second code is taken from the *first* price instead of the discounted one, in \`cart/discounts.js\`.

| Codes | Expected | Got |
|---|---:|---:|
| SAVE10 | 90.00 | 90.00 |
| SAVE10 + SHIP5 | 81.00 | 80.00 |

Here is the line, and what I would change:

\`\`\`diff
- total = price - price * code.rate;
+ total = total - total * code.rate;
\`\`\`

What I checked:

1. The failed run, https://github.com/acme/payments/actions/runs/88231
2. The pricing rules, which say:
   - codes apply **one after the other**
   - the total is rounded once
3. The same test on my side, with \`npm test\`:

\`\`\`js
// two codes, applied in order
test('codes stack', () => {
  expect(total(100, ['SAVE10', 'SHIP5'])).toBe(81);
});
\`\`\`

> Orders are charged correctly. Only the number in the cart is wrong.

The change is in #139.

ASK NEXT: Does it only happen with two codes?
ASK NEXT: When did this start?`;
// Images are named in the words, so an answer shows that they came through.
const raw = new Map();
const wordsOf = c => { if (typeof c === 'string') return c; const pics = c.filter(x => x.type === 'image'), [first, ...rest] = c[0].text.split('\n'), t = [`${first} (${pics.length} image: ${pics.map(x => x.source.media_type).join(', ')})`, ...rest].join('\n'); raw.set(t, c); return t; };
const queue = [];
let ended = false, wake = () => {}, buf = '';
process.stdin.on('data', d => {
  buf += d;
  let nl;
  while ((nl = buf.indexOf('\n')) >= 0) { const l = buf.slice(0, nl); buf = buf.slice(nl + 1); if (l.trim()) queue.push(wordsOf(JSON.parse(l).message.content)); }
  wake();
});
process.stdin.on('end', () => { ended = true; wake(); });
const delay = +process.env.FAKE_CLAUDE_DELAY || 0;
const pause = ms => new Promise(r => setTimeout(r, ms));
// Usage as the real one reports it: what the model read with each message, and the model's window in the result.
let seen = +process.env.FAKE_CLAUDE_CONTEXT || 41000;
const withUsage = o => (o.type === 'assistant' ? { parent_tool_use_id: null, ...o, message: { ...o.message, usage: { input_tokens: 5, cache_read_input_tokens: seen, cache_creation_input_tokens: 900, output_tokens: 1 } } }
  : o.type === 'result' ? { ...o, modelUsage: { 'claude-sonnet-5-5': { contextWindow: 200000 } } } : o);
const out = async ev => { const o = withUsage(ev); seen += 900; process.stdout.write(JSON.stringify({ session_id: sid, ...o }) + '\n'); if (delay) await pause(delay); };
let turns = 0;
for (;;) {
  while (!queue.length && !ended) await new Promise(r => { wake = r; });
  if (!queue.length) break;
  turns++;
  await turn(queue.shift());
}

async function turn(input) {
  // The words to act on: the task's first lines, not the notes and tabs after them.
  const task = input.split('\n').slice(0, 3).filter(l => !l.startsWith('(')).join(' ');
  // What came in while it worked, read between two steps.
  const joined = [];
  const read = async () => { while (queue.length) { const content = queue.shift(); joined.push(content); await out({ type: 'user', message: { role: 'user', content: raw.get(content) || content }, isReplay: true }); } };
  await out({ type: 'system', subtype: 'init', cwd: process.cwd(), model: 'claude-sonnet-5-5', tools: ['Read', 'Edit', 'Bash'] });
  await out({ type: 'user', message: { role: 'user', content: raw.get(input) || input }, isReplay: true });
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
  await read();
  if (/slow/.test(task)) for (let i = 1; i <= 6; i++) { await out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `w${i}`, name: 'Bash', input: { command: `gh run view ${i}` } }] } }); await pause(300); await read(); }
  if (/sleep/.test(task)) await pause(60000);
  if (/crash/.test(task)) process.exit(3);
  if (/fail/.test(task)) { await out({ type: 'result', subtype: 'success', is_error: true, result: 'API Error: 529 overloaded', num_turns: 2, total_cost_usd: 0.01, api_error_status: 529 }); process.exit(1); }
  const said = joined.length ? `\n\nAlso read: ${joined.join(' | ')}` : '';
  const result = (/\bwhy\b/i.test(task) ? MARKDOWN : /\blearn\b/.test(task) ? 'The tests run with Docker up.\n\nREMEMBER: Start Docker before npm test, or 12 tests fail.\nREMEMBER: api_key: abc123' : /\bask\b/.test(task) ? 'I fixed the test, but the e2e run needs a key.\n\nNEEDS YOU: Where should STRIPE_TEST_KEY come from?' : `Done. Wrote notes.txt for: ${input.trim().split('\n')[0]}`) + said;
  await out({ type: 'result', subtype: 'success', is_error: false, result, num_turns: 4, total_cost_usd: (args.includes('--resume') ? 0.12 : 0) + 0.12 * turns });
}
