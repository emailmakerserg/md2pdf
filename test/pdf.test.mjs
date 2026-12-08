// Structural tests for the PDF writer: the file must be a *valid* PDF, not merely a blob
// that looks like one. These checks catch the classic failure modes — broken xref offsets,
// a missing font program, wrong object counts — without pulling in a PDF library.

import test from 'node:test'
import assert from 'node:assert/strict'
import { deflateSync, inflateSync } from 'node:zlib'
import { PdfDoc } from '../src/pdf.mjs'
import { loadFontBook, faceKey } from '../src/fonts.mjs'

const fonts = loadFontBook();

function drawText(doc, page, text, x, y, size = 12) {
  for (const ch of text) {
    const hit = fonts.glyph(ch.codePointAt(0), faceKey({}));
    fonts.touch(hit.face, hit.gid, ch.codePointAt(0));
    doc.text(page, x, y, [{ gid: hit.gid, cp: ch.codePointAt(0) }], { face: hit.face, size });
    x += fonts.advance(hit.face, hit.gid, size);
  }
}

/** Read the xref table and return one entry per object. */
function readXref(buf) {
  const text = buf.toString('latin1');
  const startxref = Number(/startxref\s+(\d+)/.exec(text)?.[1]);
  assert.ok(Number.isFinite(startxref), 'startxref missing');
  assert.equal(text.slice(startxref, startxref + 4), 'xref', 'startxref must point at the xref table');
  const header = /xref\s+0\s+(\d+)\s+/.exec(text.slice(startxref));
  assert.ok(header, 'xref header malformed');
  const count = Number(header[1]);
  const body = text.slice(startxref + header[0].length);
  const entries = [];
  let cursor = 0;
  for (let i = 0; i < count; i++) {
    const line = body.slice(cursor, cursor + 20);
    if (line.trim().length < 18) break;
    entries.push({ id: i, offset: Number(line.slice(0, 10)), kind: line.slice(17, 18) });
    cursor += 20;
  }
  return { entries, startxref };
}

/** Inflate every FlateDecode stream that looks like page content (not a font program). */
function contentText(buf) {
  const text = buf.toString('latin1');
  const re = /<<([^>]*\/Filter \/FlateDecode[^>]*)>>\s*stream\r?\n/g;
  let match;
  let out = '';
  while ((match = re.exec(text))) {
    if (/\/Length1|FontFile|\/Subtype \/Image/.test(match[1])) continue;
    const start = match.index + match[0].length;
    const end = text.indexOf('endstream', start);
    try {
      out += inflateSync(buf.subarray(start, end)).toString('latin1') + '\n';
    } catch {
      // Not a content stream after all.
    }
  }
  return out;
}

test('PDF has a well-formed xref and every object sits at its declared offset', () => {
  const doc = new PdfDoc({ title: 'Verification' });
  const page = doc.addPage(595.28, 841.89);
  doc.rect(page, 40, 40, 100, 50, { fill: '#eef1f4', stroke: '#c7cdd4' });
  drawText(doc, page, 'Hello, world!', 50, 80);
  const buf = doc.output();
  assert.equal(buf.subarray(0, 8).toString('latin1'), '%PDF-1.7');
  assert.ok(buf.toString('latin1').trimEnd().endsWith('%%EOF'));

  const { entries } = readXref(buf);
  assert.equal(entries[0].kind, 'f', 'object 0 is the free-list head');
  const text = buf.toString('latin1');
  for (const entry of entries.slice(1)) {
    assert.equal(entry.kind, 'n', `object ${entry.id} must be in use`);
    assert.ok(entry.offset > 0, `object ${entry.id} has no offset`);
    assert.match(
      text.slice(entry.offset, entry.offset + 24),
      new RegExp(`^${entry.id} 0 obj`),
      `object ${entry.id} not found at its offset`,
    );
  }
});

test('fonts are embedded as subsets with a ToUnicode map', () => {
  const doc = new PdfDoc({ title: 'Fonts', fonts });
  const page = doc.addPage(595.28, 841.89);
  drawText(doc, page, 'The quick brown fox jumps over café', 40, 60);
  const buf = doc.output();
  const text = buf.toString('latin1');
  assert.match(text, /\/Subtype \/Type0/);
  assert.match(text, /\/Encoding \/Identity-H/);
  assert.match(text, /\/Subtype \/CIDFontType2/);
  assert.match(text, /\/FontFile2 \d+ 0 R/);
  assert.match(text, /\/ToUnicode \d+ 0 R/);
  assert.match(text, /\/BaseFont \/[A-Z]{6}\+PTSans/, 'subset tag must prefix the font name');
  // A document this size must not carry the whole 430 KB family face.
  assert.ok(buf.length < 60_000, `unexpectedly large PDF: ${buf.length}`);
});

test('text is round-trippable through the ToUnicode CMap', () => {
  const doc = new PdfDoc({ title: 'ToUnicode', fonts });
  const page = doc.addPage(595.28, 841.89);
  drawText(doc, page, 'Résumé', 40, 60);
  const buf = doc.output();
  const text = buf.toString('latin1');

  const streamRe = /<< \/Filter \/FlateDecode[^>]*>>\s*stream\r?\n/g;
  let match;
  let cmap = '';
  while ((match = streamRe.exec(text))) {
    const start = match.index + match[0].length;
    const end = text.indexOf('endstream', start);
    const inflated = inflateSync(buf.subarray(start, end)).toString('latin1');
    if (inflated.includes('beginbfchar')) cmap = inflated;
  }
  assert.ok(cmap, 'ToUnicode CMap not found');
  const mapped = new Set(
    [...cmap.matchAll(/<([0-9A-F]{4})> <([0-9A-F]{4})>/g)].map(m => String.fromCharCode(parseInt(m[2], 16))),
  );
  for (const ch of 'Résumé') assert.ok(mapped.has(ch), `glyph for ${ch} is not mapped back to Unicode`);
});

test('link annotations and bookmarks are emitted', () => {
  const doc = new PdfDoc({ title: 'Links' });
  const page = doc.addPage(595.28, 841.89);
  drawText(doc, page, 'link', 40, 60);
  doc.link(page, 40, 50, 60, 12, 'https://example.com/path');
  doc.link(page, 40, 80, 60, 12, 'https://example.com/café');
  doc.bookmark('Section §1', 1, 0, 40);
  const text = doc.output().toString('latin1');
  assert.match(text, /\/Subtype \/Link/);
  assert.match(text, /\/URI \(https:\/\/example\.com\/path\)/, 'ASCII URIs stay literal strings');
  // Non-ASCII URIs must be UTF-16BE with a BOM, or viewers mangle them.
  assert.match(text, /\/URI <FEFF/, 'non-ASCII URI must be a UTF-16 string');
  assert.match(text, /\/Type \/Outlines/);
  assert.match(text, /\/Title <FEFF/);
});

test('PNG images are decoded, re-encoded and referenced', () => {
  // 2×2 RGB PNG built by hand: no fixtures, no dependencies.
  const width = 2;
  const height = 2;
  const raw = Buffer.from([
    0, 255, 0, 0, 0, 255, 0, // row 1 filter + red, green
    0, 0, 0, 255, 255, 255, 255, // row 2 filter + blue, white
  ]);
  const idat = deflateSync(raw);
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(body));
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // truecolour
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ]);

  const doc = new PdfDoc({ title: 'Image' });
  const page = doc.addPage(595.28, 841.89);
  const entry = doc.registerImage(png, 'image/png');
  assert.equal(entry.failed, false);
  assert.equal(entry.info.width, 2);
  assert.equal(entry.info.height, 2);
  doc.image(page, entry, 40, 40, 100, 100);
  const buf = doc.output();
  const text = buf.toString('latin1');
  assert.match(text, /\/Subtype \/Image/);
  assert.match(text, /\/Width 2 \/Height 2/);
  assert.match(text, /\/ColorSpace \/DeviceRGB/);
  assert.match(contentText(buf), /\/Im1 Do/);
});

test('JPEG passes through untouched (DCTDecode)', () => {
  // Minimal JPEG header with a SOF0 frame describing an 8×8 RGB image.
  const jpeg = Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]),
    Buffer.from('JFIF\0', 'latin1'),
    Buffer.from([0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]),
    Buffer.from([0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x08, 0x00, 0x08, 0x03]),
    Buffer.from([0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01]),
    Buffer.from([0xff, 0xd9]),
  ]);
  const doc = new PdfDoc({ title: 'Jpeg' });
  doc.registerImage(jpeg, 'image/jpeg');
  assert.match(doc.output().toString('latin1'), /\/Filter \/DCTDecode/);
});

function crc32(buf) {
  let crc = 0xffffffff;
  for (const byte of buf) {
    crc ^= byte;
    for (let k = 0; k < 8; k++) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}
