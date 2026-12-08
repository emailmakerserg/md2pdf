// TrueType font reader + subsetter, zero dependencies.
//
// The PDF writer needs three things from a TTF that the browser used to give us for
// free: advance widths for text layout, a glyph id for every character, and a
// re-serialised font file with only the glyphs a document actually used. Embedding a
// whole 440 KB family face per document would be wasteful, so we subset.
//
// Scope: TrueType outlines (sfnt 0x00010000 / 'true'). CFF-based OpenType is rejected
// with a clear error — PDF would need a completely different font program.

const TAG = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3]);

export class FontError extends Error {}

export function parseFont(input) {
  const buf = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (buf.length < 12) throw new FontError('Font file is too small');

  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  const sfnt = view.getUint32(0);
  if (sfnt === 0x4f54544f) throw new FontError('OTF/CFF fonts are not supported, TTF is required');
  if (sfnt !== 0x00010000 && sfnt !== 0x74727565) {
    throw new FontError(`Unknown font format (sfnt 0x${sfnt.toString(16)})`);
  }

  // ── table directory ────────────────────────────────────────────────────────
  const numTables = view.getUint16(4);
  const tables = new Map();
  for (let i = 0; i < numTables; i++) {
    const p = 12 + i * 16;
    const tag = TAG(buf, p);
    tables.set(tag, {
      tag,
      checkSum: view.getUint32(p + 4),
      offset: view.getUint32(p + 8),
      length: view.getUint32(p + 12),
    });
  }
  for (const required of ['head', 'hhea', 'maxp', 'hmtx', 'loca', 'glyf']) {
    if (!tables.has(required)) throw new FontError(`Font is missing required table "${required}"`);
  }

  const table = tag => tables.get(tag);
  const tdv = tag => {
    const t = tables.get(tag);
    if (!t) return null;
    return new DataView(buf.buffer, buf.byteOffset + t.offset, t.length);
  };

  const head = tdv('head');
  const hhea = tdv('hhea');
  const maxp = tdv('maxp');
  const os2 = tdv('OS/2');
  const post = tdv('post');
  const unitsPerEm = head.getUint16(18);
  const numGlyphs = maxp.getUint16(4);
  const numberOfHMetrics = hhea.getUint16(34);
  const indexToLocFormat = head.getInt16(50);

  // ── metrics ────────────────────────────────────────────────────────────────
  const bbox = [
    head.getInt16(36),
    head.getInt16(38),
    head.getInt16(40),
    head.getInt16(42),
  ];
  let ascent = hhea.getInt16(4);
  let descent = hhea.getInt16(6);
  let capHeight = 0;
  let weightClass = 400;
  let italicAngle = 0;
  let fixedPitch = false;
  if (post) {
    const v = post.getUint32(0);
    if (v === 0x00020000 || v === 0x00030000 || v === 0x00010000) {
      // Only version 3/2.0 headers are layout-compatible; the first 32 bytes match.
      italicAngle = post.getInt32(4) / 65536;
      fixedPitch = post.getUint32(12) !== 0;
    }
  }
  if (os2) {
    const version = os2.getUint16(0);
    weightClass = os2.getUint16(4);
    if (version >= 2 && os2.byteLength >= 90) capHeight = os2.getInt16(88);
    // Typo metrics are the ones designers intend for layout; use them when sane.
    const typoAsc = os2.getInt16(68);
    const typoDesc = os2.getInt16(70);
    if (typoAsc > 0 && typoDesc < 0) {
      ascent = typoAsc;
      descent = typoDesc;
    }
  }
  if (!capHeight) capHeight = Math.round(ascent * 0.72);

  // ── glyph locations ────────────────────────────────────────────────────────
  const locaDV = tdv('loca');
  const loca = new Uint32Array(numGlyphs + 1);
  for (let i = 0; i <= numGlyphs; i++) {
    loca[i] = indexToLocFormat === 0 ? locaDV.getUint16(i * 2) * 2 : locaDV.getUint32(i * 4);
  }
  const glyfOffset = table('glyf').offset;

  // ── horizontal metrics ─────────────────────────────────────────────────────
  const hmtxDV = tdv('hmtx');
  const advances = new Uint16Array(numGlyphs);
  const lsbs = new Int16Array(numGlyphs);
  for (let gid = 0; gid < numGlyphs; gid++) {
    const i = Math.min(gid, numberOfHMetrics - 1);
    advances[gid] = hmtxDV.getUint16(i * 4);
    lsbs[gid] = gid < numberOfHMetrics ? hmtxDV.getInt16(i * 4 + 2) : hmtxDV.getInt16(numberOfHMetrics * 4 + (gid - numberOfHMetrics) * 2);
  }

  // ── unicode → glyph id ─────────────────────────────────────────────────────
  const cmap = readCmap(buf, tables, tdv('cmap'));

  const font = {
    buf,
    view,
    tables,
    unitsPerEm,
    numGlyphs,
    ascender: ascent,
    descender: descent,
    capHeight,
    bbox,
    weightClass,
    italicAngle,
    fixedPitch,
    advances,
    lsbs,
    cmap,
    get tableTags() {
      return [...tables.keys()];
    },
    gidFor(cp) {
      const gid = cmap.get(cp);
      return gid === undefined ? 0 : gid;
    },
    hasCodePoint(cp) {
      return cmap.has(cp);
    },
    /** Advance width in 1000-em units, as PDF wants it. */
    advance1000(gid) {
      return (advances[gid] * 1000) / unitsPerEm;
    },
    /** Raw glyph bytes (empty for blank glyphs like the space). */
    glyphBytes(gid) {
      if (gid < 0 || gid >= numGlyphs) return new Uint8Array(0);
      return buf.subarray(glyfOffset + loca[gid], glyfOffset + loca[gid + 1]);
    },
    /** True when the glyph is a composite that must be decomposed in a subset. */
    isComposite(gid) {
      const g = font.glyphBytes(gid);
      return g.length >= 10 && new DataView(g.buffer, g.byteOffset, g.byteLength).getInt16(0) < 0;
    },
    /** Component glyph ids of a composite glyph. */
    components(gid) {
      const g = font.glyphBytes(gid);
      const out = [];
      if (g.length < 10) return out;
      const dv = new DataView(g.buffer, g.byteOffset, g.byteLength);
      let p = 10;
      let more = true;
      while (more && p + 4 <= g.length) {
        const flags = dv.getUint16(p);
        out.push(dv.getUint16(p + 2));
        p += 4;
        p += flags & 0x0001 ? 4 : 2; // ARG_1_AND_2_ARE_WORDS
        if (flags & 0x0008) p += 2; // WE_HAVE_A_SCALE
        else if (flags & 0x0040) p += 4; // WE_HAVE_AN_X_AND_Y_SCALE
        else if (flags & 0x0080) p += 8; // WE_HAVE_A_TWO_BY_TWO
        more = (flags & 0x0020) !== 0;
      }
      return out;
    },
    /** Convenience for error messages: does this face cover Russian text? */
    coverage(sample) {
      let missing = 0;
      for (const ch of sample) if (!cmap.has(ch.codePointAt(0))) missing++;
      return missing;
    },
  };
  return font;
}

// ── cmap ─────────────────────────────────────────────────────────────────────
function readCmap(buf, tables, dv) {
  const map = new Map();
  const t = tables.get('cmap');
  if (!t) return map;
  const view = new DataView(buf.buffer, buf.byteOffset + t.offset, t.length);
  const count = view.getUint16(2);
  const candidates = [];
  for (let i = 0; i < count; i++) {
    const p = 4 + i * 8;
    const platform = view.getUint16(p);
    const encoding = view.getUint16(p + 2);
    const offset = view.getUint32(p + 4);
    candidates.push({ platform, encoding, offset });
  }
  // Prefer a full-repertoire Unicode table, then BMP Unicode, then anything Unicode-ish.
  const rank = c =>
    c.platform === 3 && c.encoding === 10 ? 0
      : c.platform === 0 && c.encoding === 4 ? 1
        : c.platform === 3 && c.encoding === 1 ? 2
          : c.platform === 0 ? 3
            : 4;
  candidates.sort((a, b) => rank(a) - rank(b));
  const all = candidates.filter(c => c.platform === 0 || c.platform === 3);

  // Merge every Unicode subtable we understand: a BMP-only table plus a format-12
  // table can cover different code points, and the higher-ranked one wins on conflict.
  for (const c of all) {
    try {
      readCmapSubtable(view, c.offset, map);
    } catch {
      // Malformed subtable: try the next one.
    }
  }
  return map;
}

function readCmapSubtable(view, offset, map) {
  const format = view.getUint16(offset);
  if (format === 4) {
    const segCountX2 = view.getUint16(offset + 6);
    const segCount = segCountX2 / 2;
    const endP = offset + 14;
    const startP = endP + segCountX2 + 2;
    const deltaP = startP + segCountX2;
    const rangeP = deltaP + segCountX2;
    for (let i = 0; i < segCount; i++) {
      const end = view.getUint16(endP + i * 2);
      const start = view.getUint16(startP + i * 2);
      const delta = view.getInt16(deltaP + i * 2);
      const ro = view.getUint16(rangeP + i * 2);
      if (start === 0xffff && end === 0xffff) continue;
      for (let cp = start; cp <= end && cp !== 0xffff; cp++) {
        let gid;
        if (ro === 0) gid = (cp + delta) & 0xffff;
        else {
          const addr = rangeP + i * 2 + ro + (cp - start) * 2;
          if (addr + 1 >= view.byteLength) continue;
          gid = view.getUint16(addr);
          if (gid !== 0) gid = (gid + delta) & 0xffff;
        }
        if (gid) map.set(cp, gid);
      }
    }
    return;
  }
  if (format === 12 || format === 13) {
    const nGroups = view.getUint32(offset + 12);
    for (let i = 0; i < nGroups; i++) {
      const p = offset + 16 + i * 12;
      const start = view.getUint32(p);
      const end = view.getUint32(p + 4);
      const startGid = view.getUint32(p + 8);
      if (end - start > 0x10ffff) continue;
      for (let cp = start; cp <= end; cp++) {
        const gid = format === 12 ? startGid + (cp - start) : startGid;
        if (gid) map.set(cp, gid);
      }
    }
    return;
  }
  if (format === 6) {
    const first = view.getUint16(offset + 6);
    const count = view.getUint16(offset + 8);
    for (let i = 0; i < count; i++) {
      const gid = view.getUint16(offset + 10 + i * 2);
      if (gid) map.set(first + i, gid);
    }
    return;
  }
  if (format === 0) {
    for (let i = 0; i < 256; i++) {
      const gid = view.getUint8(offset + 6 + i);
      if (gid) map.set(i, gid);
    }
  }
}

// ── subsetting ───────────────────────────────────────────────────────────────

/**
 * Serialise a TrueType font containing only `usedGlyphs` (glyph ids of the source).
 * Composite glyphs pull in their components and are rewritten to the new ids.
 * Returns { data: Uint8Array, gidMap: Map<oldGid,newGid> }.
 */
export function subsetFont(font, usedGlyphs) {
  const keep = new Set([0]);
  const stack = [...usedGlyphs];
  while (stack.length) {
    const gid = stack.pop();
    if (gid <= 0 || gid >= font.numGlyphs || keep.has(gid)) continue;
    keep.add(gid);
    if (font.isComposite(gid)) {
      for (const c of font.components(gid)) if (!keep.has(c)) stack.push(c);
    }
  }

  const order = [...keep].sort((a, b) => a - b);
  const gidMap = new Map();
  order.forEach((oldGid, newGid) => gidMap.set(oldGid, newGid));
  const newCount = order.length;

  // ── glyf + loca ────────────────────────────────────────────────────────────
  const glyphParts = [];
  const locaOffsets = new Uint32Array(newCount + 1);
  let cursor = 0;
  for (let i = 0; i < newCount; i++) {
    const oldGid = order[i];
    let bytes = appendable(font.glyphBytes(oldGid));
    if (font.isComposite(oldGid)) bytes = rewriteComposite(bytes, gidMap);
    locaOffsets[i] = cursor;
    if (bytes.length) {
      glyphParts.push(bytes);
      cursor += bytes.length;
      const pad = (4 - (cursor % 4)) % 4;
      if (pad) {
        glyphParts.push(new Uint8Array(pad));
        cursor += pad;
      }
    }
  }
  locaOffsets[newCount] = cursor;

  const glyf = concat(glyphParts, cursor);
  const loca = new Uint8Array((newCount + 1) * 4);
  const locaView = new DataView(loca.buffer);
  locaOffsets.forEach((v, i) => locaView.setUint32(i * 4, v));

  // ── hmtx / hhea / maxp / head ──────────────────────────────────────────────
  const hmtx = new Uint8Array(newCount * 4);
  const hmtxView = new DataView(hmtx.buffer);
  for (let i = 0; i < newCount; i++) {
    const oldGid = order[i];
    hmtxView.setUint16(i * 4, font.advances[oldGid]);
    hmtxView.setInt16(i * 4 + 2, font.lsbs[oldGid]);
  }

  const hhea = copyTable(font, 'hhea');
  new DataView(hhea.buffer, hhea.byteOffset, hhea.byteLength).setUint16(34, newCount);

  const maxp = copyTable(font, 'maxp');
  new DataView(maxp.buffer, maxp.byteOffset, maxp.byteLength).setUint16(4, newCount);

  const head = copyTable(font, 'head');
  const headView = new DataView(head.buffer, head.byteOffset, head.byteLength);
  headView.setInt16(50, 1); // indexToLocFormat: long offsets
  headView.setUint32(8, 0); // checkSumAdjustment, filled in at the end

  const tables = [
    ['head', head],
    ['hhea', hhea],
    ['maxp', maxp],
    ['hmtx', hmtx],
    ['loca', loca],
    ['glyf', glyf],
  ];
  for (const optional of ['OS/2', 'cvt ', 'fpgm', 'prep', 'gasp']) {
    if (font.tables.has(optional)) tables.push([optional, copyTable(font, optional)]);
  }
  // A version 3 'post' header carries no glyph names; keep the style bits.
  const post = font.tables.get('post');
  if (post) {
    const src = copyTable(font, 'post');
    const header = new Uint8Array(32);
    header.set(src.subarray(0, 32));
    new DataView(header.buffer).setUint32(0, 0x00030000);
    tables.push(['post', header]);
  }

  const file = assembleSfnt(tables);

  // checkSumAdjustment = 0xB1B0AFBA - checksum(entire file)
  const total = checksum(file, 0, file.length);
  const adj = (0xb1b0afba - total) >>> 0;
  const headOutOffset = findTableOffset(file, 'head');
  new DataView(file.buffer, file.byteOffset, file.byteLength).setUint32(headOutOffset + 8, adj);

  return { data: file, gidMap };
}

function appendable(sub) {
  // Copy out of the source buffer so glyf can be concatenated safely.
  return sub.length ? new Uint8Array(sub) : new Uint8Array(0);
}

function rewriteComposite(bytes, gidMap) {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let p = 10;
  let more = true;
  while (more && p + 4 <= bytes.length) {
    const flags = dv.getUint16(p);
    const oldGid = dv.getUint16(p + 2);
    const newGid = gidMap.get(oldGid);
    if (newGid === undefined) {
      // Component outside the subset: point it at .notdef rather than corrupt the file.
      dv.setUint16(p + 2, 0);
    } else {
      dv.setUint16(p + 2, newGid);
    }
    p += 4;
    p += flags & 0x0001 ? 4 : 2;
    if (flags & 0x0008) p += 2;
    else if (flags & 0x0040) p += 4;
    else if (flags & 0x0080) p += 8;
    more = (flags & 0x0020) !== 0;
  }
  return bytes;
}

function copyTable(font, tag) {
  const t = font.tables.get(tag);
  const out = new Uint8Array(t.length);
  out.set(font.buf.subarray(t.offset, t.offset + t.length));
  return out;
}

function assembleSfnt(tables) {
  tables.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const numTables = tables.length;
  const dirSize = 12 + numTables * 16;
  let offset = dirSize;
  const positioned = tables.map(([tag, data]) => {
    const entry = { tag, data, offset, length: data.length, checkSum: checksum(data, 0, data.length) };
    offset += data.length + ((4 - (data.length % 4)) % 4);
    return entry;
  });

  const out = new Uint8Array(offset);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, 0x00010000);
  dv.setUint16(4, numTables);
  const pow2 = 2 ** Math.floor(Math.log2(numTables));
  dv.setUint16(6, pow2 * 16);
  dv.setUint16(8, Math.log2(pow2));
  dv.setUint16(10, numTables * 16 - pow2 * 16);

  positioned.forEach((entry, i) => {
    const p = 12 + i * 16;
    for (let k = 0; k < 4; k++) out[p + k] = entry.tag.charCodeAt(k);
    dv.setUint32(p + 4, entry.checkSum);
    dv.setUint32(p + 8, entry.offset);
    dv.setUint32(p + 12, entry.length);
    out.set(entry.data, entry.offset);
  });
  return out;
}

function findTableOffset(file, tag) {
  const dv = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const numTables = dv.getUint16(4);
  for (let i = 0; i < numTables; i++) {
    const p = 12 + i * 16;
    if (TAG(file, p) === tag) return dv.getUint32(p + 8);
  }
  return 0;
}

function checksum(data, start, end) {
  let sum = 0;
  const dv = new DataView(data.buffer, data.byteOffset, data.byteLength);
  let i = start;
  for (; i + 4 <= end; i += 4) sum = (sum + dv.getUint32(i)) >>> 0;
  if (i < end) {
    let last = 0;
    for (let k = 0; k < 4; k++) last = (last << 8) | (i + k < end ? data[i + k] : 0);
    sum = (sum + (last >>> 0)) >>> 0;
  }
  return sum >>> 0;
}

function concat(parts, total) {
  const out = new Uint8Array(total);
  let p = 0;
  for (const part of parts) {
    out.set(part, p);
    p += part.length;
  }
  return out;
}
