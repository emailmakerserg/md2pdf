// Layout tests: pagination, table headers, code splitting, page geometry.
//
// They work on the in-memory page model (text ops carry code points), so a failure points
// at the layout engine rather than at PDF syntax.

import test from 'node:test'
import assert from 'node:assert/strict'
import { parseMarkdown } from '../src/markdown.mjs'
import { renderDocument, PAGE_SIZES, mobilePage } from '../src/layout.mjs'
import { loadFontBook } from '../src/fonts.mjs'

const fonts = loadFontBook();

function render(markdown, options = {}) {
  return renderDocument(parseMarkdown(markdown), { fonts, ...options });
}

/** Text of a page, reassembled from the glyph code points of its text ops. */
function pageText(page) {
  return page.ops
    .filter(op => op.op === 'text')
    .map(op => op.chars.map(c => (c.cp ? String.fromCodePoint(c.cp) : '')).join(''))
    .join(' ');
}

/** Advances of a text op, measured with the same faces the renderer used. */
function opWidth(op) {
  return op.chars.reduce((sum, ch) => sum + fonts.advance(ch.face ?? op.face, ch.gid, op.size), 0);
}

/**
 * Runs drawn on the same baseline must not overlap. This is the invariant that broke when
 * inline code was measured at one font size and drawn at another.
 */
function assertNoOverlap(page) {
  const byBaseline = new Map();
  for (const op of page.ops) {
    if (op.op !== 'text') continue;
    const key = op.baseline.toFixed(2);
    const group = byBaseline.get(key) ?? [];
    group.push(op);
    byBaseline.set(key, group);
  }
  for (const [baseline, group] of byBaseline) {
    group.sort((a, b) => a.x - b.x);
    for (let i = 1; i < group.length; i++) {
      const prev = group[i - 1];
      const prevEnd = prev.x + opWidth(prev);
      assert.ok(
        group[i].x >= prevEnd - 0.6,
        `overlap at baseline ${baseline}: "${pageSlice(prev)}" ends at ${prevEnd.toFixed(1)}, ` +
          `next "${pageSlice(group[i])}" starts at ${group[i].x.toFixed(1)}`,
      );
    }
  }
}

const pageSlice = op => op.chars.map(c => String.fromCodePoint(c.cp)).join('').slice(0, 24);

function assertInsidePage(page) {  for (const op of page.ops) {
    if (op.op === 'text') {
      assert.ok(op.x >= -1 && op.x <= page.width + 1, `text x=${op.x} outside page width ${page.width}`);
      const top = op.baseline - op.size;
      const bottom = op.baseline + op.size * 0.3;
      assert.ok(top >= -1 && bottom <= page.height + 1, `text y=${op.baseline} outside page height ${page.height}`);
      continue;
    }
    const xs = op.op === 'line' ? [op.x1, op.x2] : [op.x, op.x + (op.w ?? 0)];
    const ys = op.op === 'line' ? [op.y1, op.y2] : [op.y, op.y + (op.h ?? 0)];
    for (const x of xs) {
      assert.ok(x >= -1 && x <= page.width + 1, `op ${op.op} x=${x} outside page width ${page.width}`);
    }
    for (const y of ys) {
      assert.ok(y >= -1 && y <= page.height + 1, `op ${op.op} y=${y} outside page height ${page.height}`);
    }
  }
}

test('a short document produces one page inside the A4 geometry', () => {
  const pdf = render('# Heading\n\nA paragraph with **bold** text.');
  assert.equal(pdf.pages.length, 1);
  assert.equal(pdf.pages[0].width, PAGE_SIZES.A4.width);
  assert.ok(pageText(pdf.pages[0]).includes('Heading'));
  assertInsidePage(pdf.pages[0]);
});

test('content is inset by the left margin', () => {
  const pdf = render('Text');
  const op = pdf.pages[0].ops.find(o => o.op === 'text');
  // 15 mm = 42.52 pt: the first glyph must start at the margin, not at the page edge.
  assert.ok(op.x > 42 && op.x < 44, `expected x≈42.5, got ${op.x}`);
});

test('a long document paginates and keeps every line inside the page', () => {
  const paragraph = 'Word '.repeat(60).trim();
  const md = Array.from({ length: 40 }, (_, i) => `## Section ${i + 1}\n\n${paragraph}\n`).join('\n');
  const pdf = render(md);
  assert.ok(pdf.pages.length >= 4, `expected several pages, got ${pdf.pages.length}`);
  for (const page of pdf.pages) {
    assert.ok(pageText(page).trim().length > 0, 'no page may be empty');
    assertInsidePage(page);
  }
  // Sections must appear in order across pages.
  const all = pdf.pages.map(pageText).join('\n');
  const first = all.indexOf('Section 1');
  const last = all.indexOf('Section 40');
  assert.ok(first >= 0 && last > first, 'sections out of order');
});

test('a table that spans pages repeats its header row', () => {
  const rows = Array.from({ length: 70 }, (_, i) => `| Item ${i} | Value ${i} |`).join('\n');
  const md = `| Name | Count |\n| --- | --- |\n${rows}\n`;
  const pdf = render(md);
  assert.ok(pdf.pages.length >= 2, 'table must span pages');
  const withHeader = pdf.pages.filter(page => pageText(page).includes('Name'));
  assert.ok(withHeader.length >= 2, `header repeated on ${withHeader.length} page(s), expected ≥2`);
  for (const page of pdf.pages) assertInsidePage(page);
});

test('a long code block splits across pages without losing lines', () => {
  const lines = Array.from({ length: 120 }, (_, i) => `line ${i};`);
  const md = '```js\n' + lines.join('\n') + '\n```\n';
  const pdf = render(md);
  assert.ok(pdf.pages.length >= 2, 'code must split');
  const all = pdf.pages.map(pageText).join('\n');
  for (const i of [0, 1, 59, 118, 119]) {
    assert.ok(all.includes(`line ${i};`), `line ${i} missing after pagination`);
  }
  for (const page of pdf.pages) assertInsidePage(page);
});

test('an unbreakable token wraps instead of overflowing the margin', () => {
  const pdf = render('X'.repeat(400));
  for (const op of pdf.pages[0].ops) {
    if (op.op !== 'text') continue;
    assert.ok(op.x >= 0 && op.x <= pdf.pages[0].width, `x=${op.x} out of bounds`);
  }
  assertInsidePage(pdf.pages[0]);
});

test('page numbers are drawn only when requested', () => {
  const md = Array.from({ length: 60 }, () => 'Paragraph of text.').join('\n\n');
  const without = render(md);
  assert.ok(!pageText(without.pages[0]).includes('1 /'));
  const withNumbers = render(md, { pageNumbers: true });
  assert.ok(withNumbers.pages.length >= 2);
  assert.match(pageText(withNumbers.pages[0]), new RegExp(`1 / ${withNumbers.pages.length}`));
});

test('mobile page size mirrors the old --mobile flag', () => {
  const pdf = render('Text', { pageSize: 'mobile' });
  const page = pdf.pages[0];
  assert.equal(page.width, 390 * 0.75);
  assert.equal(page.height, 844 * 0.75);
  assert.equal(page.width, mobilePage().width);
});

test('"compact" is accepted as the name of the narrow column page', () => {
  const compact = render('# Heading\n\nText', { pageSize: 'compact' });
  const mobile = render('# Heading\n\nText', { pageSize: 'mobile' });
  assert.equal(compact.pages[0].width, mobile.pages[0].width);
  assert.equal(compact.pages[0].height, mobile.pages[0].height);
});

/** The size most text is drawn at — i.e. the body size of the document. */
function bodySize(page) {
  const counts = new Map();
  for (const op of page.ops) {
    if (op.op !== 'text') continue;
    counts.set(op.size, (counts.get(op.size) ?? 0) + 1);
  }
  return [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
}

test('"large" is the same A4 sheet with bigger type and full-width text', () => {
  const paragraph = 'A paragraph of text spanning multiple lines to verify the full-width text column. '.repeat(6);
  const normal = render(`# Heading\n\n${paragraph}`);
  const large = render(`# Heading\n\n${paragraph}`, { pageSize: 'large' });

  // Same paper.
  assert.equal(large.pages[0].width, normal.pages[0].width);
  assert.equal(large.pages[0].height, normal.pages[0].height);

  // Bigger type: ~1.45× the normal body size (10.5 pt → 15.2 pt).
  assert.ok(bodySize(large.pages[0]) > bodySize(normal.pages[0]) * 1.4, 'type must grow');
  assert.ok(Math.abs(bodySize(large.pages[0]) - 15.225) < 0.05, `body size ${bodySize(large.pages[0])}`);

  // And it is not a narrow column: lines run out to the right margin.
  const rightEdge = page => Math.max(...page.ops
    .filter(op => op.op === 'text')
    .map(op => op.x + opWidth(op)));
  const margin = 42.5;
  assert.ok(rightEdge(large.pages[0]) > large.pages[0].width - margin - 60, 'text must use the sheet width');
  assertInsidePage(large.pages[0]);
  assertNoOverlap(large.pages[0]);
});

test('fontScale scales the type of any page size', () => {
  const md = 'Sample text for checking font scaling.';
  const base = render(md);
  const scaled = render(md, { fontScale: 1.2 });
  assert.equal(scaled.pages[0].width, base.pages[0].width);
  assert.ok(Math.abs(bodySize(scaled.pages[0]) - 12.6) < 0.05, `got ${bodySize(scaled.pages[0])}`);
  // Compact page scales from its own 0.75 baseline.
  const phone = render(md, { pageSize: 'compact', fontScale: 1.2 });
  assert.ok(Math.abs(bodySize(phone.pages[0]) - 10.5 * 0.75 * 1.2) < 0.05);
});

test('large-print tables keep header words intact', () => {
  const md = [
    '| No. | Rating | Protected circuit / purpose |',
    '| --- | --- | --- |',
    '| 1 | 30 A | Audio amplifier |',
    '| 2 | 15 A | Power sunroof |',
  ].join('\n');
  const pdf = render(md, { pageSize: 'large' });
  assertNoOverlap(pdf.pages[0]);
  assertInsidePage(pdf.pages[0]);
  // A word split between two runs would show up as "Ratin g" here.
  assert.match(pageText(pdf.pages[0]), /Rating/);
});

test('compact mode keeps a single narrow text column', () => {
  const md = Array.from({ length: 12 }, (_, i) => `Paragraph ${i} with enough text to verify the narrow column width.`).join('\n\n');
  const pdf = render(md, { pageSize: 'compact' });
  const page = pdf.pages[0];
  for (const op of page.ops) {
    let right;
    if (op.op === 'text') {
      const width = op.chars.reduce((sum, ch) => sum + fonts.advance(ch.face ?? op.face, ch.gid, op.size), 0);
      right = op.x + width;
    } else {
      right = op.x + (op.w ?? 0);
    }
    assert.ok(right <= page.width + 1, `content column exceeds the compact page: ${right} > ${page.width}`);
  }
});

test('images from data URLs are embedded and scale to the text column', () => {
  // 1×1 transparent PNG.
  const png =
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
  const pdf = render(`![pixel](data:image/png;base64,${png})`);
  assert.equal(pdf.pages.length, 1);
  const imageOps = pdf.pages[0].ops.filter(op => op.op === 'image');
  assert.equal(imageOps.length, 1);
  assert.ok(imageOps[0].w <= pdf.pages[0].width);
  const imaged = pdf.output();
  assert.match(imaged.toString('latin1'), /\/Subtype \/Image/);
});

test('inline code is measured and drawn at the same size', () => {
  const md = [
    'message **`GLASS AJAR`** or trailing text so the line gets long enough to wrap.',
    '',
    'And here is `regular code` in the middle of a line plus a few more words to wrap.',
    '',
    '## Heading with `code` inside',
  ].join('\n');
  const pdf = render(md);
  for (const page of pdf.pages) {
    assertNoOverlap(page);
    assertInsidePage(page);
  }
  // The chip must be smaller than the paragraph and sit inside its own space.
  const codeRun = pdf.pages[0].ops.find(
    op => op.op === 'text' && op.chars.map(c => String.fromCodePoint(c.cp)).join('') === 'GLASS AJAR',
  );
  assert.ok(codeRun, 'inline code run not found');
  assert.ok(codeRun.size < 10.5, `inline code size should be smaller than body text, got ${codeRun.size}`);
});

test('inline code never overlaps in lists, quotes and tables', () => {
  const md = [
    '- item with `code` and trailing text to check line end in a list',
    '',
    '> quote with **`CODE`** and text after it',
    '',
    '| A | B |',
    '| --- | --- |',
    '| `x = 1` | text |',
  ].join('\n');
  const pdf = render(md);
  for (const page of pdf.pages) assertNoOverlap(page);
});

test('a code chip at the end of a line stays inside the text column', () => {
  // Long words push the chip towards the right margin.
  const md = 'word word word word word word word `LONG-CODE-FRAGMENT` end.';
  const pdf = render(md);
  for (const page of pdf.pages) {
    assertNoOverlap(page);
    assertInsidePage(page);
  }
});

test('unknown page size is rejected with a clear error', () => {
  assert.throws(() => render('x', { pageSize: 'A0' }), /Unknown page size/);
});

test('blockquotes, lists and tables nest without escaping the text column', () => {
  const md = [
    '> Quote with continuation',
    '>',
    '> - item inside quote',
    '',
    '- top item',
    '  - nested item',
    '    1. deep item',
  ].join('\n');
  const pdf = render(md);
  const text = pageText(pdf.pages[0]);
  for (const needle of ['Quote', 'item inside', 'top item', 'nested item', 'deep item']) {
    assert.ok(text.includes(needle), `missing ${needle}`);
  }
  assertInsidePage(pdf.pages[0]);
});
