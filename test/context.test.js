import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_NOTES, applyContext, contextFor, forgetNote, notesIn, notesOf, putBackNote, takeContext, undoWrote, withoutContext } from '../src/lib/context.js';
import { answerParts, chatPrompt, chatLine, defaultAgent, onlyContext, saveOf, savedBy, seeOpened, unheard } from '../src/lib/chat.js';
import { finishOf, notification } from '../src/lib/agents.js';
import { asksForContext, cleanGuide, withContextSection, CONTEXT_SECTION, DEFAULT_INSTRUCTIONS } from '../src/lib/guide.js';

const by = (at, o = {}) => ({ at, who: 'CI fixer', runId: 'r1', chatId: 'c1', msg: `r1:${at}`, ...o });
const write = (c, text, at, o) => applyContext(c, takeContext(text).ops, by(at, o));
const ANSWER = `The check passes now.

CARD NOW: #139 passes its checks.
It waits for alice.

CONTEXT NOTE: **Retries may take 8 seconds**
You decided this.

Stripe gives up after 10.
END NOTE
FORGET NOTE: "Old idea"
NEEDS YOU: Should I merge?`;

test('an answer’s lines for the context are read, and leave the answer', () => {
  const { text, ops } = takeContext(ANSWER);
  assert.equal(text, 'The check passes now.\n\nNEEDS YOU: Should I merge?');
  assert.deepEqual(ops, [
    { op: 'now', title: '', text: '#139 passes its checks. It waits for alice.' },
    { op: 'note', title: 'Retries may take 8 seconds', text: 'You decided this.\n\nStripe gives up after 10.' },
    { op: 'forget', title: 'Old idea', text: '' },
  ]);
  const p = answerParts(ANSWER);
  assert.equal(p.body, 'The check passes now.');
  assert.equal(p.question, 'Should I merge?');
  assert.equal(p.context.length, 3);
  assert.equal(finishOf(ANSWER).summary, 'The check passes now.\n\nNEEDS YOU: Should I merge?');
});

test('a note ends at END NOTE, at another line Tab Desk reads, or with the answer; a code block around it goes too', () => {
  assert.equal(takeContext('CONTEXT NOTE: A\none\nREMEMBER: x').ops[0].text, 'one');
  assert.equal(takeContext('CONTEXT NOTE: A\none\nREMEMBER: x').text, 'REMEMBER: x');
  assert.equal(takeContext('CONTEXT NOTE: A\none\n\ntwo').ops[0].text, 'one\n\ntwo');
  assert.equal(withoutContext('Saved.\n\n```\nCONTEXT NOTE: A\none\nEND NOTE\n```'), 'Saved.');
  assert.deepEqual(takeContext('CONTEXT NOTE: No text\nEND NOTE').ops, []);
  assert.deepEqual(takeContext('The context note: is fine').ops, []);
});

test('the same title replaces a note; the oldest makes room when the card is full; secrets stay out', () => {
  let { context: c, wrote } = write(null, 'CONTEXT NOTE: The retry code\none\nEND NOTE', 1);
  assert.deepEqual(wrote.map(w => [w.op, w.title, !!w.again]), [['note', 'The retry code', false]]);
  const id = c.notes[0].id;
  ({ context: c, wrote } = write(c, 'CONTEXT NOTE: the retry code.\ntwo\nEND NOTE', 2));
  assert.deepEqual([c.notes.length, c.notes[0].id, c.notes[0].text, wrote[0].again], [1, id, 'two', true]);
  assert.equal(write(c, 'CONTEXT NOTE: The retry code\nlate\nEND NOTE', 1).context, c, 'an older answer changes nothing');
  const secret = write(c, 'CONTEXT NOTE: Login\npassword: hunter2\nEND NOTE', 3);
  assert.equal(secret.context, c);
  assert.deepEqual(secret.wrote, [{ op: 'secret', title: 'Login' }]);
  for (let i = 0; i < MAX_NOTES; i++) ({ context: c, wrote } = write(c, `CONTEXT NOTE: n${i}\nx\nEND NOTE`, 10 + i));
  assert.equal(c.notes.length, MAX_NOTES);
  assert.equal(notesOf(c)[0].title, `n${MAX_NOTES - 1}`);
  assert.deepEqual(wrote.map(w => [w.op, w.title]), [['note', 'n11'], ['forget', 'the retry code.']]);
});

test('Undo brings back what was there, unless it changed since', () => {
  const a = write(null, 'CONTEXT NOTE: A\none\nEND NOTE', 1), b = write(a.context, 'CONTEXT NOTE: A\ntwo\nEND NOTE', 2);
  assert.deepEqual(undoWrote(a.context, a.wrote[0], 'r1:1').notes, []);
  assert.equal(undoWrote(b.context, b.wrote[0], 'r1:2').notes[0].text, 'one');
  assert.equal(undoWrote(b.context, a.wrote[0], 'r1:1'), b.context, 'rewritten since');
  const gone = write(b.context, 'FORGET NOTE: a', 3);
  assert.deepEqual(gone.context.notes, []);
  assert.equal(undoWrote(gone.context, gone.wrote[0], 'r1:3').notes[0].text, 'two');
  const n = b.context.notes[0], less = forgetNote(b.context, n.id);
  assert.deepEqual(putBackNote(putBackNote(less, n), n).notes, [n]);
});

test('a new agent gets where it stands and the titles, with the notes as files; one that goes on gets what others changed', () => {
  const at = Date.UTC(2026, 11, 25, 12), msg = { id: 'm1', at: 1, from: 'you', text: 'Go on', agentId: 'a', agentName: 'A', state: 'sending' };
  const { context } = write(null, 'CARD NOW: Waits for alice.\n\nCONTEXT NOTE: Why\nBecause.\nEND NOTE', at), id = context.notes[0].id;
  const p = chatPrompt({ item: { name: 'Card' }, msg, chat: { msgs: [msg] }, context });
  assert.match(p.text, /# This card’s context, which agents before you wrote\nWhere it stands \(CI fixer, 2026-12-25\): Waits for alice\.\n\nNotes \(1, room for 12\)\. Open the ones you need:\n- Why \(CI fixer, 2026-12-25\): tabdesk-file:note-/);
  assert.doesNotMatch(p.text, /Because/);
  assert.deepEqual(p.files.map(f => f.name), [`note-${id}.md`]);
  assert.match(p.files[0].text, /^# Why\n.*\n\nBecause\.\n$/);
  assert.deepEqual(p.got, { msgs: 0, images: 0, tabs: 0, again: false, context: { now: 'Waits for alice.', notes: [{ id, title: 'Why' }] } });
  const run = { id: 'r2', chat: true }, chat = { msgs: [msg], toldContext: { r2: p.toldContext } };
  const next = c => chatPrompt({ item: { name: 'Card' }, msg, chat, run, context: c });
  assert.equal(next(context).text, 'Go on', 'nothing changed');
  const more = write(context, 'CONTEXT NOTE: Where\nIn a.js.\nEND NOTE', at + 1).context;
  assert.match(next(more).text, /^Go on\n\n# Changed in this card’s context\nNotes that are new or changed:\n- Where \(/);
  assert.equal(next(more).files.length, 1);
  assert.equal(next(write(context, 'CONTEXT NOTE: Mine\nx\nEND NOTE', at + 1, { runId: 'r2' }).context).text, 'Go on', 'it knows what it wrote');
  assert.match(next(forgetNote(context, id)).text, /No longer kept: “Why”$/);
  assert.match(contextFor(context, { run }).lines[1], /^# This card’s context/, 'a session from before cards had a context');
  assert.deepEqual(contextFor(null).lines, []);
});

test('no more files than the helper takes: older images make room', () => {
  let c = null;
  for (let i = 0; i < 12; i++) c = write(c, `CONTEXT NOTE: n${i}\nx\nEND NOTE`, i + 1).context;
  const pics = (n, k) => Array.from({ length: n }, (_, i) => ({ id: `${k}${i}`, ext: 'png' }));
  const old = { id: 'm0', at: 1, from: 'you', text: 'x'.repeat(9000), images: pics(10, 'o'), agentName: 'A', state: 'sent' }, msg = { id: 'm1', at: 2, from: 'you', text: 'Now?', images: pics(5, 'n'), agentName: 'A', state: 'sending' };
  const p = chatPrompt({ item: { name: 'Card' }, msg, chat: { msgs: [old, msg] }, context: c });
  assert.equal(p.files.length, 20);
  assert.equal(p.files.filter(f => f.name.startsWith('o')).length, 2);
});

test('Save to context is asked in the same chat, and isn’t talk', () => {
  const you = { id: 'm1', at: 1, from: 'you', text: 'Why?', agentId: 'a', agentName: 'A', runId: 'r1', state: 'sent' }, said = { id: 'r1:1', at: 2, from: 'agent', runId: 'r1', agentId: 'a', name: 'A', text: 'Because.', steps: [] };
  const ask = { id: 'm2', at: 3, from: 'you', text: '', save: { of: 'r1:1', quote: 'Because.' }, agentId: 'a', agentName: 'A', runId: 'r1', state: 'sent' };
  const note = { id: 'r1:2', at: 4, from: 'agent', runId: 'r1', agentId: 'a', name: 'A', text: 'CONTEXT NOTE: Why\nBecause.\nEND NOTE', steps: [] };
  const chat = { msgs: [you, said, ask, note] };
  assert.equal(onlyContext(note), true);
  assert.equal(saveOf(chat, note), ask);
  assert.equal(savedBy(chat, ask), note);
  assert.equal(savedBy({ msgs: [you, said, ask] }, ask), undefined);
  assert.equal(saveOf({ msgs: [you, note] }, note), null, 'you asked in words: it shows');
  assert.equal(chatLine(chat).snip, 'Because.');
  const next = { ...you, id: 'm3', state: 'sending', agentId: 'b', agentName: 'B' };
  assert.doesNotMatch(chatPrompt({ item: { name: 'Card' }, msg: next, chat: { msgs: [...chat.msgs, next] } }).text, /CONTEXT NOTE|ended without/);
  assert.equal(unheard(chat, null, 'nope').length, 4);
  const p = chatPrompt({ item: { name: 'Card' }, msg: ask, chat, run: { id: 'r1', chat: true } });
  assert.match(p.text, /^Save your answer to the card’s context[\s\S]*> Because\.[\s\S]*CONTEXT NOTE: </);
  const b = { id: 'b' };
  assert.equal(defaultAgent({ msgs: [{ ...you, agentId: 'b' }, ask, note] }, [{ id: 'a' }, b]), b, 'saving doesn’t change who you write to');
  assert.equal(notification({ name: 'A', status: 'done', talk: true, result: note.text }).message, 'Saved to context: Why');
});

test('which notes an agent opened is remembered from its steps', () => {
  assert.deepEqual(notesIn([{ text: 'Read /x/files/note-ab12.md' }, { text: 'Read a.js' }, { text: 'Read /x/files/note-ab12.md' }]), ['ab12']);
  const item = { id: 'i' }, run = { id: 'r1', itemId: 'i', chatId: 'c', status: 'running', created: 1, steps: [{ text: 'Read /x/note-ab12.md' }] }, chat = { id: 'c', msgs: [] };
  const seen = seeOpened(chat, item, [run]);
  assert.deepEqual(seen.opened, { r1: ['ab12'] });
  assert.equal(seeOpened(seen, item, [{ ...run, steps: [] }]), seen);
  const none = { id: 'c', msgs: [] };
  assert.equal(seeOpened(none, item, []), none);
});

test('the guide asks for the context; an untouched older default gets that, one of your own on a click', () => {
  const was = DEFAULT_INSTRUCTIONS.replace(CONTEXT_SECTION, '');
  assert.notEqual(was, DEFAULT_INSTRUCTIONS);
  assert.equal(cleanGuide({ v: 2, instructions: was }).instructions, DEFAULT_INSTRUCTIONS);
  assert.equal(asksForContext(DEFAULT_INSTRUCTIONS), true);
  assert.equal(asksForContext(was), false);
  assert.equal(withContextSection(was), DEFAULT_INSTRUCTIONS);
  assert.equal(asksForContext(withContextSection('Be brief.')), true);
});
