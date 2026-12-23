import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const window = {};
vm.runInNewContext(fs.readFileSync(fileURLToPath(new URL('../../extension/markdown.js', import.meta.url)), 'utf8'), { window, document: {} });
// The parser runs in its own vm context: a JSON round trip gives plain objects the assertions can compare.
const parse = (text) => JSON.parse(JSON.stringify(window.Markdown.parse(text)));
const kinds = (text) => parse(text).map((n) => n.t);
const plain = (nodes) => nodes.map((n) => n.v ?? plain(n.c || [])).join('');

test('headings, rules, paragraphs and fenced code', () => {
  assert.deepEqual(kinds('# Title\n\nSome text\nmore\n\n---\n\n```js\nconst a = 1;\n```'), ['h', 'p', 'hr', 'fence']);
  const fence = parse('```js\nconst a = 1;\n```')[0];
  assert.deepEqual([fence.lang, fence.v], ['js', 'const a = 1;']);
  assert.equal(parse('```\nstill streaming')[0].v, 'still streaming'); // no closing fence yet
});

test('the table in the screenshot becomes a table with inline code cells', () => {
  const [table] = parse('| Icon | Line | Element |\n|---|---|---|\n| Create (+) | 76 | `#headerCreateIcon` |\n| Approvals | 83 | `#igniteApprovalNotificationIcon` |');
  assert.equal(table.t, 'table');
  assert.deepEqual(table.head.map(plain), ['Icon', 'Line', 'Element']);
  assert.equal(table.rows.length, 2);
  assert.deepEqual(table.rows[0][2], [{ t: 'code', v: '#headerCreateIcon' }]);
});

test('lists nest, numbers keep their start, task items are marked', () => {
  const [list] = parse('1. one\n2. two\n   - inner a\n   - inner b\n3. three');
  assert.deepEqual([list.ordered, list.items.length], [true, 3]);
  assert.equal(list.items[1].c[1].t, 'list');
  assert.equal(parse('- [x] done\n- [ ] todo')[0].items.map((i) => i.task).join(), 'true,false');
  assert.equal(parse('3. c\n4. d')[0].start, 3);
});

test('inline: bold, italic, strike, code, links; unsafe links are not links', () => {
  const [p] = parse('**bold** and *it* and ~~gone~~ and `x*y` and [site](https://a.com/x) and https://b.com.');
  assert.deepEqual(p.c.filter((n) => n.t !== 'text').map((n) => n.t), ['strong', 'em', 'del', 'code', 'a', 'a']);
  assert.equal(p.c.find((n) => n.t === 'code').v, 'x*y');
  assert.equal(p.c.filter((n) => n.t === 'a')[1].href, 'https://b.com');
  const [bad] = parse('[x](javascript:alert(1))');
  assert.equal(bad.c[0].t, 'a'); // parsed as a link node, the DOM step refuses to make it a real link
  assert.ok(!/^(https?:|mailto:)/i.test(bad.c[0].href));
  assert.equal(plain(parse('snake_case_name and my_var_2')[0].c), 'snake_case_name and my_var_2'); // underscores inside words stay
});

test('block quotes and escapes', () => {
  assert.deepEqual(kinds('> quoted\n> more\n\ntext'), ['quote', 'p']);
  assert.equal(plain(parse('\\*not bold\\*')[0].c), '*not bold*');
});

test('raw HTML stays text (the renderer never builds HTML)', () => {
  assert.equal(plain(parse('<img src=x onerror=alert(1)>')[0].c), '<img src=x onerror=alert(1)>');
});
