// PDF 1.7 writer, zero dependencies.
//
// Enough of the format to typeset a document: pages, embedded subset TrueType fonts
// (Type0/Identity-H, with a ToUnicode map so text stays copyable and searchable),
// filled and stroked rectangles, lines, JPEG/PNG images, URI link annotations and a
// document outline.
//
// Coordinates in this module are top-down (y grows downwards, origin at the top-left
// corner of the page) because that is how the layout engine thinks; they are flipped
// when content streams are serialised.

import { deflateSync, inflateSync } from 'node:zlib'
import { createHash } from 'node:crypto'
import { parseFont, subsetFont } from './ttf.mjs'

// ── small helpers ────────────────────────────────────────────────────────────
const num = n => {
  if (!Number.isFinite(n)) return '0';
  const r = Math.round(n * 1000) / 1000;
  return Object.is(r, -0) ? '0' : String(r);
};

export function parseColor(input) {
  if (Array.isArray(input)) return input.slice(0, 3);
  if (typeof input !== 'string') return [0, 0, 0];
  const s = input.trim().replace(/^#/, '');
  if (s.length === 3) return [...s].map(c => parseInt(c + c, 16) / 255);
  if (s.length === 6) {
    return [0, 2, 4].map(i => parseInt(s.slice(i, i + 2), 16) / 255);
  }
  return [0, 0, 0];
}

const pdfString = s => {
  const str = String(s);
  // Plain ASCII stays a literal string; anything else becomes UTF-16BE with a BOM.
  if (/^[\x20-\x7e]*$/.test(str)) {
    return `(${str.replace(/([\\()])/g, '\\$1')})`;
  }
  const utf16 = Buffer.from(str, 'utf16le').swap16();
  return `<FEFF${utf16.toString('hex').toUpperCase()}>`;
};

/** Builds PDF object bodies plus the trailer/xref scaffolding. */
class PdfFile {
  constructor() {
    this.objects = new Map();
    this.nextId = 1;
  }

  alloc() {
    const id = this.nextId++;
    this.objects.set(id, null);
    return id;
  }

  set(id, body) {
    this.objects.set(id, body);
    return id;
  }

  add(body) {
    const id = this.alloc();
    return this.set(id, body);
  }

  stream(dict, data) {
    const payload = Buffer.isBuffer(data) ? data : Buffer.from(data, 'latin1');
    const id = this.alloc();
    const head = Buffer.from(`<< ${dict} /Length ${payload.length} >>\nstream\n`, 'latin1');
    const tail = Buffer.from('\nendstream', 'latin1');
    this.set(id, Buffer.concat([head, payload, tail]));
    return id;
  }

  build(rootId, infoId) {
    const maxId = this.nextId - 1;
    const chunks = [Buffer.from('%PDF-1.7\n%\xE2\xE3\xCF\xD3\n', 'latin1')];
    let offset = chunks[0].length;
    const offsets = new Map();
    for (let id = 1; id <= maxId; id++) {
      const body = this.objects.get(id);
      if (body == null) continue;
      offsets.set(id, offset);
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(body, 'latin1');
      const head = Buffer.from(`${id} 0 obj\n`, 'latin1');
      const tail = Buffer.from('\nendobj\n', 'latin1');
      chunks.push(head, buf, tail);
      offset += head.length + buf.length + tail.length;
    }
    const xrefStart = offset;
    const lines = [`xref`, `0 ${maxId + 1}`, '0000000000 65535 f '];
    for (let id = 1; id <= maxId; id++) {
      const off = offsets.get(id);
      lines.push(off === undefined ? '0000000000 65535 f ' : `${String(off).padStart(10, '0')} 00000 n `);
    }
    const trailerId = createHash('md5')
      .update(`${rootId}:${infoId}:${maxId}:${xrefStart}`)
      .digest('hex')
      .toUpperCase();
    const trailer =
      `${lines.join('\n')}\n` +
      `trailer\n<< /Size ${maxId + 1} /Root ${rootId} 0 R /Info ${infoId} 0 R ` +
      `/ID [<${trailerId}> <${trailerId}>] >>\n` +
      `startxref\n${xrefStart}\n%%EOF\n`;
    chunks.push(Buffer.from(trailer, 'latin1'));
    return Buffer.concat(chunks);
  }
}

// ── fonts ────────────────────────────────────────────────────────────────────

/**
 * Loads the font files a document may need and decides which text face serves each
 * character. Faces are subset at output time, so a document only carries the glyphs
 * it uses.
 */
export class FontBook {
  constructor() {
    this.faces = new Map(); // key -> { font, label, style, codepoints:Set, used:Set }
    this.order = [];
  }

  /** Register a face. `style` is { weight: 400|700, italic: bool, mono: bool }. */
  register(key, data, { label, style, priority = 50 }) {
    const font = parseFont(data);
    this.faces.set(key, {
      key,
      font,
      label: label || key,
      style,
      priority,
      codepoints: new Set(),
      used: new Set(),
      subsetTag: null,
    });
    this.order.push(key);
    this.order.sort((a, b) => this.faces.get(a).priority - this.faces.get(b).priority);
    return this.faces.get(key);
  }

  has(key) {
    return this.faces.has(key);
  }

  /** Character → { face, gid } using `preferred` first, then the fallback ladder. */
  glyph(cp, preferred) {
    const first = this.faces.get(preferred);
    if (first) {
      const gid = first.font.cmap.get(cp);
      if (gid !== undefined && gid !== 0) return { face: first, gid };
    }
    for (const key of this.order) {
      const face = this.faces.get(key);
      const gid = face.font.cmap.get(cp);
      if (gid !== undefined && gid !== 0) return { face, gid };
    }
    // Last resort: .notdef from the preferred face (a visible empty box).
    return first ? { face: first, gid: 0 } : null;
  }

  /** Advance width in points. Widths come from the full font; subsets keep them. */
  advance(face, gid, size) {
    return (face.font.advances[gid] * size) / face.font.unitsPerEm;
  }

  size(key, size) {
    // Vertical metrics in points for a face.
    const face = this.faces.get(key);
    const { font } = face;
    return {
      ascender: (font.ascender * size) / font.unitsPerEm,
      descender: (font.descender * size) / font.unitsPerEm,
      capHeight: (font.capHeight * size) / font.unitsPerEm,
      unitsPerEm: font.unitsPerEm,
    };
  }

  /** Mark a character as used so the subset includes its glyph. */
  touch(face, gid, cp) {
    face.codepoints.add(cp);
    face.used.add(gid);
  }
}

// ── document ─────────────────────────────────────────────────────────────────

export class PdfDoc {
  constructor(meta = {}) {
    this.meta = {
      title: meta.title || 'Document',
      author: meta.author || '',
      subject: meta.subject || '',
      creator: meta.creator || 'md2pdf',
      keywords: meta.keywords || '',
      producer: 'md2pdf',
    };
    this.file = new PdfFile();
    this.pages = []; // { id, width, height, ops, annots }
    this.images = new Map(); // key -> { id, smaskId?, width, height, ... }
    this.fonts = meta.fonts || new FontBook();
    this.outline = [];
  }

  addPage(width, height) {
    const page = { width, height, ops: [], annots: [], links: [] };
    this.pages.push(page);
    return page;
  }

  // ── low-level drawing ops (top-down coordinates) ───────────────────────────
  rect(page, x, y, w, h, { fill, stroke, lineWidth = 1, radius = 0 } = {}) {
    if (w <= 0 || h <= 0) return;
    page.ops.push({ op: 'rect', x, y, w, h, fill, stroke, lineWidth, radius });
  }

  line(page, x1, y1, x2, y2, { color = '#000000', width = 1, dash = null } = {}) {
    page.ops.push({ op: 'line', x1, y1, x2, y2, color, width, dash });
  }

  text(page, x, baseline, chars, { face, size, color = '#000000' }) {
    // Drawing a glyph is what registers it for subsetting, so the low-level API stays
    // correct even when it is used without the layout engine.
    if (face && Array.isArray(chars)) {
      for (const ch of chars) this.fonts.touch(face, ch.gid, ch.cp);
    }
    page.ops.push({ op: 'text', x, baseline, chars, face, size, color });
  }

  image(page, imageRef, x, y, w, h) {
    page.ops.push({ op: 'image', imageRef, x, y, w, h });
  }

  link(page, x, y, w, h, url) {
    page.links.push({ x, y, w, h, url });
  }

  bookmark(title, level, pageIndex, y) {
    this.outline.push({ title, level, pageIndex, y });
  }

  /** Register image bytes and return a handle for draw calls. */
  registerImage(bytes, mime) {
    const key = createHash('sha1').update(bytes).digest('hex');
    if (!this.images.has(key)) {
      const entry = { key, bytes, mime, id: null, info: null, failed: false };
      try {
        // Decode once, here: layout needs pixel dimensions before serialisation.
        entry.info = decodeImage(bytes);
        entry.failed = !entry.info;
      } catch {
        entry.failed = true;
      }
      this.images.set(key, entry);
    }
    return this.images.get(key);
  }

  // ── serialisation ──────────────────────────────────────────────────────────
  output() {
    // Serialisation is final: subsets are built and object ids allocated here, so a
    // second call returns the same bytes instead of appending a duplicate document.
    if (this.bytes) return this.bytes;
    const { file } = this;
    const fontObjects = this.#writeFonts();
    const imageObjects = this.#writeImages();
    const catalogId = file.alloc();
    const pagesId = file.alloc();
    const infoId = file.alloc();

    const kids = [];
    const pageIds = this.pages.map(page => {
      // Content streams compress well (long hex strings of glyph ids).
      const contentId = file.stream(
        '/Filter /FlateDecode',
        deflateSync(this.#contentStream(page, fontObjects), { level: 9 }),
      );
      const resources = [fontObjects.resource, imageObjects.resource]
        .filter(Boolean)
        .join(' ');
      const annots = page.links.map(link => {
        const rect = [link.x, page.height - link.y - link.h, link.x + link.w, page.height - link.y];
        return file.add(
          `<< /Type /Annot /Subtype /Link /Rect [${rect.map(num).join(' ')}] /Border [0 0 0] ` +
            `/A << /Type /Action /S /URI /URI ${pdfString(link.url)} >> >>`,
        );
      });
      const annotsRef = annots.length ? `/Annots [${annots.map(id => `${id} 0 R`).join(' ')}]` : '';
      const id = file.add(
        `<< /Type /Page /Parent ${pagesId} 0 R /MediaBox [0 0 ${num(page.width)} ${num(page.height)}] ` +
          `/Resources << ${resources} >> /Contents ${contentId} 0 R ${annotsRef} >>`,
      );
      kids.push(`${id} 0 R`);
      return id;
    });

    file.set(pagesId, `<< /Type /Pages /Kids [${kids.join(' ')}] /Count ${this.pages.length} >>`);
    this.pagesObjectId = pagesId;

    const outlineId = this.#writeOutline(pageIds);
    file.set(
      catalogId,
      `<< /Type /Catalog /Pages ${pagesId} 0 R${outlineId ? ` /Outlines ${outlineId} 0 R /PageMode /UseOutlines` : ''} >>`,
    );
    file.set(
      infoId,
      `<< /Title ${pdfString(this.meta.title)} /Author ${pdfString(this.meta.author)} ` +
        `/Subject ${pdfString(this.meta.subject)} /Creator ${pdfString(this.meta.creator)} ` +
        `/Producer ${pdfString(this.meta.producer)} /Keywords ${pdfString(this.meta.keywords)} >>`,
    );
    this.bytes = file.build(catalogId, infoId);
    return this.bytes;
  }

  // ── fonts on disk ─────────────────────────────────────────────────────────
  #writeFonts() {
    const names = [];
    const map = new Map();
    let index = 0;
    for (const [key, face] of this.fonts.faces) {
      if (face.used.size === 0) continue;
      index++;
      const { data, gidMap } = subsetFont(face.font, face.used);
      const reverse = new Map();
      for (const [oldGid, newGid] of gidMap) reverse.set(newGid, oldGid);

      // newGlyph → code point, so extracted text matches the source.
      const toUnicode = new Map();
      for (const cp of face.codepoints) {
        const oldGid = face.font.cmap.get(cp);
        const newGid = gidMap.get(oldGid);
        if (newGid !== undefined && !toUnicode.has(newGid)) toUnicode.set(newGid, cp);
      }
      face.toUnicode = toUnicode;

      const baseName = face.label.replace(/[ <>()[\]]/g, '');
      const psName = `${letters(index)}+${baseName}`;
      const { font } = face;
      const scale = 1000 / font.unitsPerEm;
      const bbox = font.bbox.map(v => Math.round(v * scale));

      const fontFileId = this.file.stream(
        `/Filter /FlateDecode /Length1 ${data.length}`,
        deflateSync(data, { level: 9 }),
      );
      const descriptorId = this.file.add(
        `<< /Type /FontDescriptor /FontName /${psName} /Flags 4 ` +
          `/FontBBox [${bbox.join(' ')}] /ItalicAngle ${num(font.italicAngle)} ` +
          `/Ascent ${Math.round(font.ascender * scale)} /Descent ${Math.round(font.descender * scale)} ` +
          `/CapHeight ${Math.round(font.capHeight * scale)} ` +
          `/StemV ${font.weightClass >= 700 ? 120 : 80} /FontFile2 ${fontFileId} 0 R >>`,
      );

      // /W is one entry per consecutive glyph id run.
      const widths = [];
      let run = null;
      for (const newGid of [...toUnicode.keys()].sort((a, b) => a - b)) {
        const oldGid = reverse.get(newGid);
        const w = Math.round(font.advances[oldGid] * scale);
        if (run && run.gid + run.w.length === newGid) run.w.push(w);
        else {
          run = { gid: newGid, w: [w] };
          widths.push(run);
        }
      }
      const wArray = widths.map(r => `${r.gid} [${r.w.join(' ')}]`).join(' ');

      const cidFontId = this.file.add(
        `<< /Type /Font /Subtype /CIDFontType2 /BaseFont /${psName} ` +
          `/CIDSystemInfo << /Registry (Adobe) /Ordering (Identity) /Supplement 0 >> ` +
          `/FontDescriptor ${descriptorId} 0 R /DW 1000 /W [${wArray}] /CIDToGIDMap /Identity >>`,
      );
      const toUnicodeId = this.file.stream(
        '/Filter /FlateDecode',
        deflateSync(Buffer.from(this.#toUnicodeCMap(toUnicode), 'latin1'), { level: 9 }),
      );
      const type0Id = this.file.add(
        `<< /Type /Font /Subtype /Type0 /BaseFont /${psName} /Encoding /Identity-H ` +
          `/DescendantFonts [${cidFontId} 0 R] /ToUnicode ${toUnicodeId} 0 R >>`,
      );

      const resourceName = `F${index}`;
      map.set(key, { resourceName, newGid: gidMap });
      names.push(`/${resourceName} ${type0Id} 0 R`);
    }
    return { resource: names.length ? ` /Font << ${names.join(' ')} >>` : '', map };
  }

  #toUnicodeCMap(toUnicode) {
    const entries = [...toUnicode.entries()].sort((a, b) => a[0] - b[0]);
    const hex = n => n.toString(16).toUpperCase().padStart(4, '0');
    const utf16 = cp => {
      if (cp <= 0xffff) return hex(cp);
      const v = cp - 0x10000;
      return hex(0xd800 + (v >> 10)) + hex(0xdc00 + (v & 0x3ff));
    };
    const blocks = [];
    for (let i = 0; i < entries.length; i += 100) {
      const slice = entries.slice(i, i + 100);
      blocks.push(
        `${slice.length} beginbfchar\n` +
          slice.map(([gid, cp]) => `<${hex(gid)}> <${utf16(cp)}>`).join('\n') +
          `\nendbfchar`,
      );
    }
    return (
      `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n` +
      `/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n` +
      `/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n` +
      `1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n` +
      blocks.join('\n') +
      `\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend`
    );
  }

  // ── images ────────────────────────────────────────────────────────────────
  #writeImages() {
    const names = [];
    let n = 0;
    for (const entry of this.images.values()) {
      const info = entry.info;
      if (!info || entry.failed) continue;
      try {
        const imageId = this.file.stream(
          `/Type /XObject /Subtype /Image /Width ${info.width} /Height ${info.height} ` +
            `/ColorSpace /${info.colorSpace} /BitsPerComponent ${info.bitsPerComponent || 8} ` +
            `/Filter /${info.filter}` +
            (info.smask ? ` /SMask ${this.#writeSmask(info.smask)} 0 R` : ''),
          info.data,
        );
        const resourceName = `Im${++n}`;
        entry.resourceName = resourceName;
        entry.pixelWidth = info.width;
        entry.pixelHeight = info.height;
        names.push(`/${resourceName} ${imageId} 0 R`);
      } catch {
        entry.failed = true;
      }
    }
    return { resource: names.length ? ` /XObject << ${names.join(' ')} >>` : '' };
  }

  #writeSmask(smask) {
    return this.file.stream(
      `/Type /XObject /Subtype /Image /Width ${smask.width} /Height ${smask.height} ` +
        `/ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode`,
      deflateSync(smask.data, { level: 9 }),
    );
  }

  // ── outline ───────────────────────────────────────────────────────────────
  #writeOutline(pageIds) {
    if (!this.outline.length) return null;
    // Build a tree from heading levels.
    const roots = [];
    const stack = [];
    for (const item of this.outline) {
      const node = { ...item, children: [] };
      while (stack.length && stack[stack.length - 1].level >= node.level) stack.pop();
      if (stack.length) stack[stack.length - 1].children.push(node);
      else roots.push(node);
      stack.push(node);
    }

    const ids = new Map();
    for (const node of flatten(roots)) ids.set(node, this.file.alloc());
    const outlineId = this.file.alloc();

    const destOf = node => {
      const page = this.pages[node.pageIndex];
      const pageId = pageIds[node.pageIndex] ?? pageIds[0];
      return `[${pageId} 0 R /XYZ 0 ${num((page?.height ?? 0) - (node.y ?? 0))} null]`;
    };

    const write = (node, parent, prevNode, nextNode) => {
      const parts = [
        `/Title ${pdfString(node.title)}`,
        `/Parent ${ids.get(parent) ?? `${this.pagesObjectId} 0 R`}`,
        `/Dest ${destOf(node)}`,
      ];
      if (prevNode) parts.push(`/Prev ${ids.get(prevNode)} 0 R`);
      if (nextNode) parts.push(`/Next ${ids.get(nextNode)} 0 R`);
      if (node.children.length) {
        parts.push(
          `/First ${ids.get(node.children[0])} 0 R /Last ${ids.get(node.children[node.children.length - 1])} 0 R`,
          `/Count ${countAll(node)}`,
        );
      }
      this.file.set(ids.get(node), `<< ${parts.join(' ')} >>`);
      node.children.forEach((child, i) =>
        write(child, node, node.children[i - 1] ?? null, node.children[i + 1] ?? null),
      );
    };
    roots.forEach((node, i) => write(node, null, roots[i - 1] ?? null, roots[i + 1] ?? null));

    const count = roots.reduce((sum, node) => sum + countAll(node), 0);
    this.file.set(
      outlineId,
      `<< /Type /Outlines /First ${ids.get(roots[0])} 0 R /Last ${ids.get(roots[roots.length - 1])} 0 R /Count ${count} >>`,
    );
    return outlineId;
  }

  // ── content streams ───────────────────────────────────────────────────────
  #contentStream(page, fontObjects) {
    const out = [];
    const H = page.height;
    const flip = y => H - y;
    for (const op of page.ops) {
      if (op.op === 'rect') {
        const fill = op.fill != null ? parseColor(op.fill) : null;
        const stroke = op.stroke != null ? parseColor(op.stroke) : null;
        const setup = [];
        if (fill) setup.push(`${fill.map(num).join(' ')} rg`);
        if (stroke) setup.push(`${stroke.map(num).join(' ')} RG`, `${num(op.lineWidth)} w`);
        const y = H - op.y - op.h;
        const body =
          op.radius > 0
            ? pathRoundRect(op.x, y, op.w, op.h, op.radius)
            : `${num(op.x)} ${num(y)} ${num(op.w)} ${num(op.h)} re`;
        out.push(`q\n${setup.join('\n')}\n${body}\n${fill ? 'f' : 'S'}\nQ`);
      } else if (op.op === 'line') {
        const color = parseColor(op.color);
        out.push(
          `q\n${color.map(num).join(' ')} RG\n${num(op.width)} w\n` +
            `${op.dash ? `[${op.dash.map(num).join(' ')}] 0 d\n` : ''}` +
            `${num(op.x1)} ${num(flip(op.y1))} m\n${num(op.x2)} ${num(flip(op.y2))} l\nS\nQ`,
        );
      } else if (op.op === 'text') {
        const entry = fontObjects.map.get(op.face.key);
        if (!entry) continue;
        const color = parseColor(op.color);
        const hex = op.chars
          .map(ch => {
            const gid = entry.newGid.get(ch.gid);
            return (gid === undefined ? 0 : gid).toString(16).toUpperCase().padStart(4, '0');
          })
          .join('');
        if (!hex) continue;
        out.push(
          `q\n${color.map(num).join(' ')} rg\nBT\n/${entry.resourceName} ${num(op.size)} Tf\n` +
            `${num(op.x)} ${num(flip(op.baseline))} Td\n<${hex}> Tj\nET\nQ`,
        );
      } else if (op.op === 'image') {
        const entry = op.imageRef;
        if (!entry.resourceName) continue;
        out.push(
          `q\n${num(op.w)} 0 0 ${num(op.h)} ${num(op.x)} ${num(H - op.y - op.h)} cm\n/${entry.resourceName} Do\nQ`,
        );
      }
    }
    return Buffer.from(out.join('\n'), 'latin1');
  }
}

function letters(n) {
  // 6 uppercase letters, deterministic from the face index.
  let s = '';
  let v = n * 7919;
  for (let i = 0; i < 6; i++) {
    s += String.fromCharCode(65 + (v % 26));
    v = Math.floor(v / 26);
  }
  return s;
}

function* flatten(nodes) {
  for (const node of nodes) {
    yield node;
    yield* flatten(node.children);
  }
}

function countAll(node) {
  let n = 1;
  for (const child of node.children) n += countAll(child);
  return n;
}

function pathRoundRect(x, y, w, h, r) {
  const rad = Math.min(r, w / 2, h / 2);
  const k = rad * 0.5523;
  const p = [];
  p.push(`${num(x + rad)} ${num(y)} m`);
  p.push(`${num(x + w - rad)} ${num(y)} l`);
  p.push(`${num(x + w - rad + k)} ${num(y)} ${num(x + w)} ${num(y + rad - k)} ${num(x + w)} ${num(y + rad)} c`);
  p.push(`${num(x + w)} ${num(y + h - rad)} l`);
  p.push(`${num(x + w)} ${num(y + h - rad + k)} ${num(x + w - rad + k)} ${num(y + h)} ${num(x + w - rad)} ${num(y + h)} c`);
  p.push(`${num(x + rad)} ${num(y + h)} l`);
  p.push(`${num(x + rad - k)} ${num(y + h)} ${num(x)} ${num(y + h - rad + k)} ${num(x)} ${num(y + h - rad)} c`);
  p.push(`${num(x)} ${num(y + rad)} l`);
  p.push(`${num(x)} ${num(y + rad - k)} ${num(x + rad - k)} ${num(y)} ${num(x + rad)} ${num(y)} c`);
  p.push('h');
  return p.join('\n');
}

// ── image decoding ───────────────────────────────────────────────────────────

/** Returns { width, height, colorSpace, data, filter, ... } for PDF embedding. */
export function decodeImage(bytes) {
  if (bytes.length > 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) {
    return decodePng(bytes);
  }
  if (bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    return decodeJpeg(bytes);
  }
  if (bytes.length > 6 && bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46) {
    return decodeGif(bytes);
  }
  return null;
}

function decodeJpeg(bytes) {
  let p = 2;
  let width = 0;
  let height = 0;
  let components = 3;
  while (p < bytes.length - 1) {
    if (bytes[p] !== 0xff) {
      p++;
      continue;
    }
    const marker = bytes[p + 1];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      p += 2;
      continue;
    }
    const len = (bytes[p + 2] << 8) | bytes[p + 3];
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      height = (bytes[p + 5] << 8) | bytes[p + 6];
      width = (bytes[p + 7] << 8) | bytes[p + 8];
      components = bytes[p + 9];
      break;
    }
    p += 2 + len;
  }
  if (!width || !height) return null;
  const colorSpace = components === 1 ? 'DeviceGray' : components === 4 ? 'DeviceCMYK' : 'DeviceRGB';
  return { width, height, colorSpace, data: bytes, filter: 'DCTDecode' };
}

function decodeGif(bytes) {
  // GIF requires LZW decoding, which we do not implement; say so loudly.
  return null;
}

function decodePng(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let p = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 8;
  let colorType = 6;
  let interlace = 0;
  let palette = null;
  let trns = null;
  const idat = [];
  while (p + 8 <= bytes.length) {
    const len = view.getUint32(p);
    const type = String.fromCharCode(bytes[p + 4], bytes[p + 5], bytes[p + 6], bytes[p + 7]);
    const dataStart = p + 8;
    if (type === 'IHDR') {
      width = view.getUint32(dataStart);
      height = view.getUint32(dataStart + 4);
      bitDepth = bytes[dataStart + 8];
      colorType = bytes[dataStart + 9];
      interlace = bytes[dataStart + 12];
    } else if (type === 'PLTE') {
      palette = bytes.subarray(dataStart, dataStart + len);
    } else if (type === 'tRNS') {
      trns = bytes.subarray(dataStart, dataStart + len);
    } else if (type === 'IDAT') {
      idat.push(bytes.subarray(dataStart, dataStart + len));
    } else if (type === 'IEND') {
      break;
    }
    p = dataStart + len + 4;
  }
  if (!width || !height || interlace !== 0) return null;
  if (!idat.length) return null;

  const raw = inflate(Buffer.concat(idat));
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels) return null;
  const bitsPerPixel = channels * bitDepth;
  const bytesPerRow = Math.ceil((width * bitsPerPixel) / 8);
  const bpp = Math.max(1, Math.ceil(bitsPerPixel / 8));
  const stride = bytesPerRow + 1;
  if (raw.length < stride * height) return null;

  // Undo PNG scanline filters.
  const pixels = Buffer.alloc(bytesPerRow * height);
  let prev = Buffer.alloc(bytesPerRow);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * stride];
    const line = raw.subarray(y * stride + 1, y * stride + 1 + bytesPerRow);
    const out = pixels.subarray(y * bytesPerRow, (y + 1) * bytesPerRow);
    switch (filter) {
      case 0:
        line.copy(out);
        break;
      case 1:
        for (let i = 0; i < bytesPerRow; i++) {
          out[i] = (line[i] + (i >= bpp ? out[i - bpp] : 0)) & 0xff;
        }
        break;
      case 2:
        for (let i = 0; i < bytesPerRow; i++) out[i] = (line[i] + prev[i]) & 0xff;
        break;
      case 3:
        for (let i = 0; i < bytesPerRow; i++) {
          const left = i >= bpp ? out[i - bpp] : 0;
          out[i] = (line[i] + ((left + prev[i]) >> 1)) & 0xff;
        }
        break;
      case 4:
        for (let i = 0; i < bytesPerRow; i++) {
          const a = i >= bpp ? out[i - bpp] : 0;
          const b = prev[i];
          const c = i >= bpp ? prev[i - bpp] : 0;
          out[i] = (line[i] + paeth(a, b, c)) & 0xff;
        }
        break;
      default:
        return null;
    }
    prev = out;
  }

  // Split the decoded scanlines into 8-bit colour samples (+ optional alpha plane).
  // `colorChannels` + (alpha ? 1 : 0) must equal the PNG's channels per pixel.
  const expand = (colorChannels, alpha) => {
    const color = Buffer.alloc(width * height * colorChannels);
    const alphaPlane = alpha ? Buffer.alloc(width * height) : null;
    const maxVal = (1 << bitDepth) - 1;
    const readSample = (x, channel, rowOffset) => {
      if (bitDepth === 8) return pixels[rowOffset + x * channels + channel];
      if (bitDepth === 16) return pixels[rowOffset + (x * channels + channel) * 2];
      // Sub-byte depths are only legal for gray and palette.
      const bitPos = (x * channels + channel) * bitDepth;
      const byte = pixels[rowOffset + (bitPos >> 3)];
      const shift = 8 - bitDepth - (bitPos & 7);
      return (byte >> shift) & maxVal;
    };
    for (let y = 0; y < height; y++) {
      const rowOffset = y * bytesPerRow;
      for (let x = 0; x < width; x++) {
        const base = (y * width + x) * colorChannels;
        for (let c = 0; c < colorChannels; c++) color[base + c] = readSample(x, c, rowOffset);
        if (alphaPlane) alphaPlane[y * width + x] = readSample(x, colorChannels, rowOffset);
      }
    }
    return { color, alpha: alphaPlane };
  };

  if (colorType === 6) {
    const { color, alpha } = expand(3, true);
    return {
      width,
      height,
      colorSpace: 'DeviceRGB',
      data: deflateSync(color, { level: 9 }),
      filter: 'FlateDecode',
      smask: { width, height, data: alpha },
    };
  }
  if (colorType === 4) {
    const { color, alpha } = expand(1, true);
    return {
      width,
      height,
      colorSpace: 'DeviceGray',
      data: deflateSync(color, { level: 9 }),
      filter: 'FlateDecode',
      smask: { width, height, data: alpha },
    };
  }
  if (colorType === 2) {
    const { color } = expand(3, false);
    return { width, height, colorSpace: 'DeviceRGB', data: deflateSync(color, { level: 9 }), filter: 'FlateDecode' };
  }
  if (colorType === 3) {
    if (!palette) return null;
    const rgb = Buffer.alloc(width * height * 3);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = readIndexed(pixels, y, x, width, bitDepth);
        rgb[(y * width + x) * 3] = palette[idx * 3] ?? 0;
        rgb[(y * width + x) * 3 + 1] = palette[idx * 3 + 1] ?? 0;
        rgb[(y * width + x) * 3 + 2] = palette[idx * 3 + 2] ?? 0;
      }
    }
    let smask = null;
    if (trns && trns.length) {
      smask = { width, height, data: Buffer.alloc(width * height, 255) };
      for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
          const idx = readIndexed(pixels, y, x, width, bitDepth);
          smask.data[y * width + x] = trns[idx] ?? 255;
        }
      }
    }
    return {
      width,
      height,
      colorSpace: 'DeviceRGB',
      data: deflateSync(rgb, { level: 9 }),
      filter: 'FlateDecode',
      smask,
    };
  }
  if (colorType === 0) {
    const { color } = expand(1, false);
    return { width, height, colorSpace: 'DeviceGray', data: deflateSync(color, { level: 9 }), filter: 'FlateDecode' };
  }
  return null;
}

function readIndexed(pixels, y, x, width, bitDepth) {
  if (bitDepth === 8) return pixels[y * width + x];
  const bitPos = x * bitDepth;
  const byte = pixels[y * Math.ceil((width * bitDepth) / 8) + (bitPos >> 3)];
  const shift = 8 - bitDepth - (bitPos & 7);
  return (byte >> shift) & ((1 << bitDepth) - 1);
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  return pb <= pc ? b : c;
}

function inflate(data) {
  // Inflate with a bounded output; PNG data is untrusted input.
  try {
    return inflateSync(data, { maxOutputLength: 64 * 1024 * 1024 });
  } catch {
    return Buffer.alloc(0);
  }
}
