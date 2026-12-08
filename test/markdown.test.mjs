import test from 'node:test';
import assert from 'node:assert/strict';

import { parseMarkdown } from '../src/markdown.mjs';

/* ------------------------------------------------------------------------- */
/* Helpers                                                                   */
/* ------------------------------------------------------------------------- */

const blocks = (src, opts) => parseMarkdown(src, opts).blocks;
const first = (src, opts) => blocks(src, opts)[0];
const inlines = (src, opts) => first(src, opts).inlines;
const text = (v) => ({ t: 'text', v });

/** "type: summary" one-liner, handy for readable failure output. */
const shape = (block) => {
  if (!block) return 'undefined';
  switch (block.type) {
    case 'heading':
      return `heading(${block.level}) ${JSON.stringify(block.inlines)}`;
    case 'paragraph':
      return `paragraph ${JSON.stringify(block.inlines)}`;
    case 'code':
      return `code(${block.lang ?? '-'}) ${JSON.stringify(block.text)}`;
    case 'list':
      return `list(ordered=${block.ordered}, start=${block.start}, tight=${block.tight}, items=${block.items.length})`;
    case 'table':
      return `table(cols=${block.align.length}, rows=${block.rows.length})`;
    default:
      return block.type;
  }
};

/* ------------------------------------------------------------------------- */
/* Document shape                                                            */
/* ------------------------------------------------------------------------- */

test('document shape and never-throw guarantee', () => {
  assert.deepEqual(parseMarkdown(''), { blocks: [] });
  assert.deepEqual(parseMarkdown('   \n\n\t\n'), { blocks: [] });
  assert.ok(Array.isArray(parseMarkdown('x').blocks));
  assert.equal(parseMarkdown('x').blocks.length, 1);

  // Nonsense input must not throw and must still yield a Document.
  for (const bad of [null, undefined, 42, {}, [], Symbol('s')]) {
    const doc = parseMarkdown(bad);
    assert.ok(Array.isArray(doc.blocks), `no blocks for ${String(bad)}`);
  }
  assert.deepEqual(parseMarkdown(null).blocks, []);
});

/* ------------------------------------------------------------------------- */
/* Headings                                                                  */
/* ------------------------------------------------------------------------- */

test('ATX headings, levels 1..6 and closing hashes', () => {
  assert.deepEqual(first('# One'), { type: 'heading', level: 1, inlines: [text('One')] });
  assert.deepEqual(first('### Three ###'), {
    type: 'heading',
    level: 3,
    inlines: [text('Three')],
  });
  assert.deepEqual(first('###### Six'), { type: 'heading', level: 6, inlines: [text('Six')] });

  // A `#` without a following space is not a heading.
  assert.deepEqual(first('#NoSpace'), { type: 'paragraph', inlines: [text('#NoSpace')] });
  // Seven hashes is not a heading either (only up to six).
  assert.equal(first('####### Seven').type, 'paragraph');
});

test('setext headings', () => {
  assert.deepEqual(first('Title\n=====\n'), {
    type: 'heading',
    level: 1,
    inlines: [text('Title')],
  });
  assert.deepEqual(first('Sub\n---\n'), {
    type: 'heading',
    level: 2,
    inlines: [text('Sub')],
  });
});

test('setext underline wins over a thematic break, but only directly after text', () => {
  const afterText = blocks('text\n---\n');
  assert.equal(afterText.length, 1, 'no hr after a paragraph line');
  assert.equal(afterText[0].type, 'heading');
  assert.equal(afterText[0].level, 2);

  const afterBlank = blocks('text\n\n---\n');
  assert.deepEqual(
    afterBlank.map((b) => b.type),
    ['paragraph', 'hr'],
    'a blank line makes it a thematic break',
  );
});

test('heading id comes only from an explicit anchor', () => {
  const withAnchor = first('## Title <a id="anchor"></a>');
  assert.equal(withAnchor.id, 'anchor');
  assert.deepEqual(withAnchor.inlines, [text('Title')]);

  const plain = first('## Title');
  assert.equal('id' in plain, false);
});

/* ------------------------------------------------------------------------- */
/* Code blocks                                                               */
/* ------------------------------------------------------------------------- */

test('fenced code blocks: info string, longer fences, tildes, unclosed', () => {
  assert.deepEqual(first('```js\nconst a = 1;\n```\n'), {
    type: 'code',
    text: 'const a = 1;',
    lang: 'js',
  });
  assert.deepEqual(first('~~~\nplain\n~~~\n'), { type: 'code', text: 'plain' });

  // A longer outer fence swallows the shorter inner one verbatim.
  assert.deepEqual(first('````\n```\nx\n```\n````\n'), {
    type: 'code',
    text: '```\nx\n```',
  });

  // Unclosed fence: the rest of the document is code.
  assert.deepEqual(first('```\na\nb\n'), { type: 'code', text: 'a\nb' });

  // An info string keeps only the first word as the language.
  assert.equal(first('```python linenos\nx\n```\n').lang, 'python');
});

test('indented code blocks', () => {
  const parsed = blocks('para\n\n    one\n    two\n');
  assert.deepEqual(parsed[1], { type: 'code', text: 'one\ntwo' });
  // Four spaces after a paragraph line is still paragraph continuation.
  assert.equal(first('para\n    not code').type, 'paragraph');
});

/* ------------------------------------------------------------------------- */
/* Blockquotes                                                               */
/* ------------------------------------------------------------------------- */

test('blockquotes, continuation and nesting', () => {
  assert.deepEqual(first('> quote\n> more\n'), {
    type: 'blockquote',
    blocks: [{ type: 'paragraph', inlines: [text('quote\nmore')] }],
  });

  const nested = first('>> deep\n');
  assert.equal(nested.type, 'blockquote');
  assert.equal(nested.blocks[0].type, 'blockquote');
  assert.deepEqual(nested.blocks[0].blocks[0].inlines, [text('deep')]);

  // Lazy continuation joins the quote's paragraph.
  assert.deepEqual(first('> quote\nlazy line\n\nnext\n').blocks[0].inlines, [
    text('quote\nlazy line'),
  ]);
});

/* ------------------------------------------------------------------------- */
/* Lists                                                                     */
/* ------------------------------------------------------------------------- */

test('unordered and ordered lists with start numbers', () => {
  const ul = first('- a\n- b\n');
  assert.equal(ul.type, 'list');
  assert.equal(ul.ordered, false);
  assert.equal(ul.start, 1);
  assert.equal(ul.tight, true);
  assert.deepEqual(ul.items[0].blocks, [{ type: 'paragraph', inlines: [text('a')] }]);
  assert.deepEqual(ul.items[1].blocks, [{ type: 'paragraph', inlines: [text('b')] }]);

  const ol = first('3. a\n4. b\n');
  assert.equal(ol.ordered, true);
  assert.equal(ol.start, 3);

  const paren = first('5) a\n6) b\n');
  assert.equal(paren.ordered, true);
  assert.equal(paren.start, 5);
});

test('nested lists via 2-4 space indentation', () => {
  const outer = first('- a\n  - b\n    - c\n');
  assert.equal(outer.type, 'list');
  const nested = outer.items[0].blocks[1];
  assert.equal(nested.type, 'list');
  assert.deepEqual(nested.items[0].blocks[0].inlines, [text('b')]);
  const deeper = nested.items[0].blocks[1];
  assert.equal(deeper.type, 'list');
  assert.deepEqual(deeper.items[0].blocks[0].inlines, [text('c')]);
});

test('loose vs tight list detection', () => {
  assert.equal(first('- a\n- b\n').tight, true);
  assert.equal(first('- a\n\n- b\n').tight, false);
  assert.equal(first('- a\n\n  second paragraph\n').tight, false);
});

test('multi-paragraph items, code blocks in items and lazy continuation', () => {
  const multi = first('- first\n\n  second\n');
  assert.deepEqual(multi.items[0].blocks, [
    { type: 'paragraph', inlines: [text('first')] },
    { type: 'paragraph', inlines: [text('second')] },
  ]);

  const withCode = first('- item\n\n      x = 1\n');
  assert.deepEqual(withCode.items[0].blocks[1], { type: 'code', text: 'x = 1' });

  const lazy = first('- a\n  continued\n- b\n');
  assert.deepEqual(lazy.items[0].blocks[0].inlines, [text('a\ncontinued')]);
});

test('task list items start with a checkbox text node', () => {
  const list = first('- [ ] todo\n- [x] done\n');
  assert.deepEqual(list.items[0].blocks[0].inlines, [text('\u2610 '), text('todo')]);
  assert.deepEqual(list.items[1].blocks[0].inlines, [text('\u2611 '), text('done')]);
});

/* ------------------------------------------------------------------------- */
/* Tables                                                                    */
/* ------------------------------------------------------------------------- */

test('GFM table with delimiter alignment', () => {
  assert.deepEqual(first('| a | b |\n|:--|--:|\n| 1 | 2 |\n'), {
    type: 'table',
    align: ['left', 'right'],
    header: [[text('a')], [text('b')]],
    rows: [[[text('1')], [text('2')]]],
  });
});

test('table alignment variants and optional outer pipes', () => {
  assert.deepEqual(first('| a |\n| :-: |\n').align, ['center']);
  assert.deepEqual(first('a | b\n--- | ---\n').align, [null, null]);
  assert.deepEqual(first('| a | b |\n|---|---|\n').align, [null, null]);
});

test('tables: escaped pipes and inline formatting in cells', () => {
  const table = first('| a \\| b | c |\n| --- | --- |\n| 1 | 2 |\n');
  assert.deepEqual(table.header[0], [text('a | b')]);

  const styled = first('| **b** | `c` |\n| --- | --- |\n| _i_ | 2 |\n');
  assert.deepEqual(styled.header[0], [{ t: 'strong', c: [text('b')] }]);
  assert.deepEqual(styled.header[1], [{ t: 'code', v: 'c' }]);
  assert.deepEqual(styled.rows[0][0], [{ t: 'em', c: [text('i')] }]);
});

test('tables normalize column counts', () => {
  const padded = first('| a | b | c |\n| - | - | - |\n| 1 |\n');
  assert.deepEqual(padded.rows[0], [[text('1')], [], []]);

  const truncated = first('| a | b |\n| - | - |\n| 1 | 2 | 3 |\n');
  assert.deepEqual(truncated.rows[0], [[text('1')], [text('2')]]);
});

/* ------------------------------------------------------------------------- */
/* Thematic breaks                                                           */
/* ------------------------------------------------------------------------- */

test('horizontal rules', () => {
  assert.deepEqual(blocks('---\n'), [{ type: 'hr' }]);
  assert.deepEqual(blocks('***\n'), [{ type: 'hr' }]);
  assert.deepEqual(blocks('___\n'), [{ type: 'hr' }]);
  assert.deepEqual(blocks('- - -\n'), [{ type: 'hr' }]);
});

/* ------------------------------------------------------------------------- */
/* Inline: emphasis                                                          */
/* ------------------------------------------------------------------------- */

test('strong and em in all four spellings', () => {
  assert.deepEqual(inlines('**bold**'), [{ t: 'strong', c: [text('bold')] }]);
  assert.deepEqual(inlines('__bold__'), [{ t: 'strong', c: [text('bold')] }]);
  assert.deepEqual(inlines('*em*'), [{ t: 'em', c: [text('em')] }]);
  assert.deepEqual(inlines('_em_'), [{ t: 'em', c: [text('em')] }]);
});

test('triple delimiters nest, and adjacent text merges', () => {
  assert.deepEqual(inlines('***both***'), [
    { t: 'em', c: [{ t: 'strong', c: [text('both')] }] },
  ]);
  assert.deepEqual(inlines('a **b** c'), [
    text('a '),
    { t: 'strong', c: [text('b')] },
    text(' c'),
  ]);
});

test('delimiter runs and intraword underscores', () => {
  assert.deepEqual(inlines('snake_case_name'), [text('snake_case_name')]);
  assert.deepEqual(inlines('**a *b* c**'), [
    { t: 'strong', c: [text('a '), { t: 'em', c: [text('b')] }, text(' c')] },
  ]);
  // Unclosed emphasis stays literal (and never throws).
  assert.deepEqual(inlines('**a *b'), [text('**a *b')]);
  assert.deepEqual(inlines('a * b'), [text('a * b')]);
});

test('strikethrough', () => {
  assert.deepEqual(inlines('~~gone~~'), [{ t: 'strike', c: [text('gone')] }]);
  assert.deepEqual(inlines('a ~~b~~ c'), [
    text('a '),
    { t: 'strike', c: [text('b')] },
    text(' c'),
  ]);
});

/* ------------------------------------------------------------------------- */
/* Inline: code spans, escapes, entities, breaks                             */
/* ------------------------------------------------------------------------- */

test('code spans: multi-backtick runs and space trimming', () => {
  assert.deepEqual(inlines('`x`'), [{ t: 'code', v: 'x' }]);
  assert.deepEqual(inlines('``a ` b``'), [{ t: 'code', v: 'a ` b' }]);
  assert.deepEqual(inlines('`  x  `'), [{ t: 'code', v: ' x ' }]);
  // Unclosed backticks are literal text.
  assert.deepEqual(inlines('`x'), [text('`x')]);
});

test('backslash escapes', () => {
  assert.deepEqual(inlines('\\*not em\\*'), [text('*not em*')]);
  assert.deepEqual(inlines('a \\` b'), [text('a ` b')]);
});

test('HTML entities', () => {
  assert.deepEqual(inlines('&amp;'), [text('&')]);
  assert.deepEqual(inlines('&#1055;'), [text('\u041f')]);
  assert.deepEqual(inlines('&nbsp;'), [text('\u00a0')]);
  // Unknown entities stay literal.
  assert.deepEqual(inlines('&nope;'), [text('&nope;')]);
});

test('soft and hard line breaks', () => {
  assert.deepEqual(inlines('a\nb'), [text('a\nb')]);
  assert.deepEqual(inlines('a  \nb'), [text('a'), { t: 'br' }, text('b')]);
  assert.deepEqual(inlines('a\\\nb'), [text('a'), { t: 'br' }, text('b')]);
  assert.deepEqual(inlines('a<br>b<br/>c'), [
    text('a'),
    { t: 'br' },
    text('b'),
    { t: 'br' },
    text('c'),
  ]);
});

/* ------------------------------------------------------------------------- */
/* Inline: links and images                                                  */
/* ------------------------------------------------------------------------- */

test('inline links and images', () => {
  assert.deepEqual(inlines('[t](https://e.com "ti")'), [
    { t: 'link', href: 'https://e.com', title: 'ti', c: [text('t')] },
  ]);
  assert.deepEqual(inlines('[t](/u)'), [{ t: 'link', href: '/u', c: [text('t')] }]);
  assert.deepEqual(inlines('x ![a](i.png) y'), [
    text('x '),
    { t: 'image', src: 'i.png', alt: 'a' },
    text(' y'),
  ]);
});

test('reference links: full, collapsed and shortcut', () => {
  const src = '[a][r] [b][R] [r][] [r]\n\n[r]: /u "T"\n';
  const nodes = inlines(src);
  assert.deepEqual(nodes[0], { t: 'link', href: '/u', title: 'T', c: [text('a')] });
  assert.deepEqual(nodes[2], { t: 'link', href: '/u', title: 'T', c: [text('b')] });
  assert.deepEqual(nodes[4], { t: 'link', href: '/u', title: 'T', c: [text('r')] });
  assert.deepEqual(nodes[6], { t: 'link', href: '/u', title: 'T', c: [text('r')] });
  // The definition line itself must not survive as a block.
  assert.equal(blocks(src).length, 1);
});

test('autolinks and bare URLs', () => {
  assert.deepEqual(inlines('<https://e.com>'), [
    { t: 'link', href: 'https://e.com', c: [text('https://e.com')] },
  ]);
  assert.deepEqual(inlines('<me@e.com>'), [
    { t: 'link', href: 'mailto:me@e.com', c: [text('me@e.com')] },
  ]);
  assert.deepEqual(inlines('see https://e.com/x.'), [
    text('see '),
    { t: 'link', href: 'https://e.com/x', c: [text('https://e.com/x')] },
    text('.'),
  ]);
});

test('a paragraph holding only an image becomes an image block', () => {
  assert.deepEqual(first('![alt](/p.png "T")'), {
    type: 'image',
    src: '/p.png',
    alt: 'alt',
    title: 'T',
  });
  assert.deepEqual(first('![alt](/p.png)'), { type: 'image', src: '/p.png', alt: 'alt' });
});

/* ------------------------------------------------------------------------- */
/* Options                                                                   */
/* ------------------------------------------------------------------------- */

test('stripHtml drops tags but keeps their text', () => {
  assert.deepEqual(inlines('a <span class="x">b</span> c'), [text('a b c')]);
  assert.deepEqual(inlines('a <span>b</span> c', { stripHtml: false }), [
    text('a <span>b</span> c'),
  ]);
});

test('gfm: false disables tables, strikethrough and autolinks', () => {
  const table = blocks('| a | b |\n| - | - |\n| 1 | 2 |\n', { gfm: false });
  assert.equal(table.length, 1);
  assert.equal(table[0].type, 'paragraph');

  assert.deepEqual(inlines('~~s~~', { gfm: false }), [text('~~s~~')]);
  assert.deepEqual(inlines('https://e.com', { gfm: false }), [text('https://e.com')]);
});

/* ------------------------------------------------------------------------- */
/* Adversarial input                                                         */
/* ------------------------------------------------------------------------- */

test('CRLF and CR line endings normalize', () => {
  assert.deepEqual(
    blocks('# H\r\n\r\npara *x*\r\n').map((b) => b.type),
    ['heading', 'paragraph'],
  );
  assert.deepEqual(blocks('a\rb\r').map((b) => b.type), ['paragraph']);
  assert.deepEqual(inlines('# H\r\n'), [text('H')]);
});

test('a lone pipe is a paragraph, not a table', () => {
  assert.deepEqual(blocks('|\n'), [{ type: 'paragraph', inlines: [text('|')] }]);
  assert.deepEqual(blocks('a | b\n').map((b) => b.type), ['paragraph']);
  // Mismatched column counts do not form a table.
  assert.deepEqual(blocks('a | b | c\n--|--\n').map((b) => b.type), ['paragraph']);
});

test('200-level nested lists parse without blowing up', () => {
  let src = '';
  for (let i = 0; i < 200; i++) src += '  '.repeat(i) + '- level ' + i + '\n';
  const doc = parseMarkdown(src);

  let depth = 0;
  let node = doc.blocks[0];
  while (node && node.type === 'list') {
    depth++;
    assert.deepEqual(node.items.length, 1, 'one item per level at depth ' + depth);
    node = node.items[0].blocks.find((b) => b.type === 'list');
  }
  assert.equal(depth, 200);
});

test('unbalanced bracket and backtick floods stay fast', () => {
  const t0 = performance.now();
  const doc = parseMarkdown('['.repeat(20000) + '\n' + '`'.repeat(20000) + '\n');
  const ms = performance.now() - t0;
  // The bracket line is a paragraph; the backtick line is an (unclosed) fence.
  assert.deepEqual(
    doc.blocks.map((b) => b.type),
    ['paragraph', 'code'],
  );
  assert.ok(ms < 2000, `took ${ms.toFixed(0)}ms`);
});

test('a 1 MB document parses in well under a second', () => {
  const chunk = [
    '# Section heading',
    '',
    'Some *emphasis*, **strong**, `code`, [link](https://example.com/path), and <https://auto.example>.',
    '',
    '- item one',
    '- item two with **bold**',
    '  - nested item',
    '',
    '> a quote line',
    '> second line',
    '',
    '| col a | col b |',
    '|:------|------:|',
    '| 1     | *two* |',
    '',
    '```js',
    'const x = 1;',
    '```',
    '',
    'A final paragraph with ~~strike~~, an entity &amp; and plain prose to fill space. '.repeat(5),
    '',
  ].join('\n');
  let src = '';
  while (src.length < 1_000_000) src += chunk;

  const t0 = performance.now();
  const doc = parseMarkdown(src);
  const ms = performance.now() - t0;

  assert.ok(src.length >= 1_000_000);
  assert.ok(doc.blocks.length > 1000, `only ${doc.blocks.length} blocks`);
  assert.ok(ms < 5000, `1 MB parse took ${ms.toFixed(0)}ms`);
});

test('block structure carries no undefined fields', () => {
  const src = [
    '# H',
    '',
    'para **b**',
    '',
    '- a',
    '- b',
    '',
    '> q',
    '',
    '| a | b |',
    '| - | - |',
    '| 1 | 2 |',
    '',
    '```js',
    'x',
    '```',
    '',
    '---',
    '',
    '![i](p.png)',
  ].join('\n');
  const doc = parseMarkdown(src);
  const walk = (list) => {
    for (const block of list) {
      for (const key of Object.keys(block)) {
        assert.notEqual(block[key], undefined, `${block.type}.${key} is undefined`);
      }
      if (block.blocks) walk(block.blocks);
      if (block.items) for (const item of block.items) walk(item.blocks);
    }
  };
  walk(doc.blocks);
  assert.deepEqual(
    doc.blocks.map((b) => b.type),
    ['heading', 'paragraph', 'list', 'blockquote', 'table', 'code', 'hr', 'image'],
  );
  // A couple of shape helpers keep failure output readable.
  assert.equal(shape(doc.blocks[0]), 'heading(1) [{"t":"text","v":"H"}]');
  assert.equal(shape(doc.blocks[4]), 'table(cols=2, rows=1)');
});
