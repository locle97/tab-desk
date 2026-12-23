import { test } from 'node:test';
import assert from 'node:assert/strict';
import { markdown, inline, highlight, plain } from '../src/lib/markdown.js';

test('inside a line: bold, italic, struck, code and links', () => {
  assert.equal(inline('a **b** *c* ~~d~~ `e**f**`'), 'a <strong>b</strong> <em>c</em> <del>d</del> <code>e**f**</code>');
  assert.equal(inline('snake_case_name and 2 * 3 * 4, __init__.py'), 'snake_case_name and 2 * 3 * 4, __init__.py');
  assert.match(inline('[the **run**](https://ci.dev/1)'), /^<a href="https:\/\/ci\.dev\/1" target="_blank" rel="noreferrer noopener"[^>]*>the <strong>run<\/strong><\/a>$/);
  assert.match(inline('see (https://x.dev/a_(b)).'), /href="https:\/\/x\.dev\/a_\(b\)"[^>]*>x\.dev\/a_\(b\)<\/a>\)\.$/);
  assert.match(inline('https://github.com/acme/pay/pull/139'), />#139<\/a>$/);
  assert.match(inline('Fixed in #139 and acme/web#7', { repo: 'acme/pay' }), /acme\/pay\/issues\/139"[^>]*>#139<\/a> and <a href="https:\/\/github\.com\/acme\/web\/issues\/7"[^>]*>acme\/web#7/);
  assert.equal(inline('step #2'), 'step #2', 'no repo, no link');
  assert.equal(inline('[retry.ts](src/retry.ts)'), '<code title="src/retry.ts">retry.ts</code>', 'a file isn’t a web page');
  assert.equal(inline('**`a`** b'), '<strong><code>a</code></strong> b');
});

test('nothing an agent repeats becomes HTML or a script link', () => {
  for (const t of ['<img src=x onerror=alert(1)>', '**<script>x</script>**', '`<b>`', '```html\n<script>1</script>\n```', '| <i>a</i> |\n|---|\n| <u>b</u> |', '[<b>x</b>](https://a.dev)', '# <h1>', '```"><img src=x>\na\n```']) {
    assert.doesNotMatch(markdown(t).replace(/<\/?(?:strong|code|pre|div|span|button|p|table|thead|tbody|tr|th|td|a|h3)\b(?: [a-z-]+="[^"<>]*")*>/g, ''), /[<>]/, t);
  }
  assert.doesNotMatch(markdown('[x](javascript:alert(1)) [y](data:text/html,1)'), /<a /);
  assert.doesNotMatch(markdown('[x](https://a.dev/"onclick="alert(1))'), /" ?onclick=/);
  assert.doesNotMatch(markdown('![logo](https://a.dev/i.png)'), /<img/);
  assert.doesNotMatch(markdown('a \u00000\u0000 b'), /undefined|\u0000/);
});

test('blocks: headings, paragraphs, lists in lists, tasks, quotes and rules', () => {
  assert.equal(markdown('## Cause\nOne\ntwo\n\nThree'), '<h4>Cause</h4><p>One<br>two</p><p>Three</p>');
  assert.equal(markdown('Found:\n- a\n- b\n  - c\n  - d\n- e'), '<p>Found:</p><ul><li>a</li><li>b<ul><li>c</li><li>d</li></ul></li><li>e</li></ul>');
  assert.equal(markdown('1. a\n\n   more\n2. b'), '<ol><li><p>a</p><p>more</p></li><li><p>b</p></li></ol>');
  assert.equal(markdown('1. a\n\n2. b'), '<ol><li>a</li><li>b</li></ol>', 'one list, not two');
  assert.equal(markdown('3. c\n4. d'), '<ol start="3"><li>c</li><li>d</li></ol>');
  assert.match(markdown('1. Run:\n   ```sh\n   npm test\n   ```\n2. Done'), /<ol><li>Run:<div class="md-code">[\s\S]*npm test<\/code><\/pre><\/div><\/li><li>Done<\/li><\/ol>/);
  assert.match(markdown('- [x] a\n- [ ] b'), /md-task on"[\s\S]*aria-label="Done"[\s\S]*md-task"[\s\S]*aria-label="Not done"/);
  assert.equal(markdown('> a\n> - b'), '<blockquote><p>a</p><ul><li>b</li></ul></blockquote>');
  assert.equal(markdown('a\n\n---\n\nb'), '<p>a</p><hr><p>b</p>');
  assert.equal(markdown('In 2024. It broke\n2025 was fine'), '<p>In 2024. It broke<br>2025 was fine</p>');
});

test('tables keep their alignment, pipes in code, and short rows', () => {
  const h = markdown('Before\n| A | B |\n|:--|--:|\n| `x|y` | 1 |\n| z |\n\nAfter');
  assert.equal(h, '<p>Before</p><div class="md-table" tabindex="0"><table><thead><tr><th>A</th><th class="right">B</th></tr></thead><tbody><tr><td><code>x|y</code></td><td class="right">1</td></tr><tr><td>z</td><td class="right"></td></tr></tbody></table></div><p>After</p>');
  assert.equal(markdown('a | b'), '<p>a | b</p>');
});

test('code: its language, a copy button, quiet colors, and an unfinished block', () => {
  assert.match(markdown('```js\nconst a = "x"; // hi\n```'), /<span>js<\/span><button[^>]*data-act="md-copy"[\s\S]*<span class="hl-k">const<\/span> a = <span class="hl-s">&quot;x&quot;<\/span>; <span class="hl-c">\/\/ hi<\/span>/);
  assert.equal(highlight('- a\n+ b\n c', 'diff'), '<span class="ln del">- a</span><span class="ln add">+ b</span><span class="ln"> c</span>');
  assert.equal(highlight('a#b # c', 'sh'), 'a#b <span class="hl-c"># c</span>');
  assert.match(markdown('```\nnot closed <b>'), /<pre tabindex="0"><code>not closed &lt;b&gt;<\/code>/);
});

test('hard input ends quickly', () => {
  for (const t of ['*'.repeat(8000), '['.repeat(8000), '`'.repeat(8001), '- '.repeat(4000), '> '.repeat(4000), '|a'.repeat(4000) + '\n' + '|-'.repeat(4000), '**a '.repeat(3000), '('.repeat(5000) + 'https://a.dev/' + ')'.repeat(5000), '~~a '.repeat(3000), '- a\n\n'.repeat(3000), ('[a](' + 'b'.repeat(20)).repeat(500)]) {
    const at = Date.now(); markdown(t); plain(t);
    assert.ok(Date.now() - at < 1500, `${t.slice(0, 12)} took ${Date.now() - at} ms`);
  }
});

test('plain: the words alone', () => {
  assert.equal(plain('## Cause\nThe **second** code uses `price`.\n\n```js\nx\n```\n- see [run](https://a.dev)\n| a | b |\n|---|---|'), 'Cause. The second code uses price. see run');
});
