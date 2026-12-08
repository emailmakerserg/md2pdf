// Layout: Document AST → paginated PDF.
//
// Deliberately close to GitHub's rendered Markdown, because that is what the previous
// Edge-based tool printed: 10.5 pt body text, ruled headings, bordered tables with a
// repeating header, tinted code blocks, block quotes with a left rule, A4 with 18/15 mm
// margins and 1.55 line spacing. Page geometry is in PostScript points (1/72 in);
// CSS-ish spacing is expressed in em of the base size.
//
// Every block becomes a list of flow items measured up front. Splittable content
// (paragraph lines, code lines, table rows) is emitted as separate items so a page break
// never cuts a line in half; code blocks are the one item that the pager splits itself.

import { PdfDoc } from './pdf.mjs'
import { faceKey } from './fonts.mjs'

// ── geometry ────────────────────────────────────────────────────────────────
const MM = 72 / 25.4;
const PX = 0.75; // CSS pixel at 96 dpi

export const PAGE_SIZES = {
  A4: { width: 210 * MM, height: 297 * MM, margin: { top: 18 * MM, right: 15 * MM, bottom: 18 * MM, left: 15 * MM } },
  A3: { width: 297 * MM, height: 420 * MM, margin: { top: 20 * MM, right: 18 * MM, bottom: 20 * MM, left: 18 * MM } },
  A5: { width: 148 * MM, height: 210 * MM, margin: { top: 14 * MM, right: 12 * MM, bottom: 14 * MM, left: 12 * MM } },
  Letter: { width: 8.5 * 72, height: 11 * 72, margin: { top: 54, right: 50, bottom: 54, left: 50 } },
  Legal: { width: 8.5 * 72, height: 14 * 72, margin: { top: 54, right: 50, bottom: 54, left: 50 } },
};

/** A phone-shaped page: what the old `--mobile` flag produced. */
export function mobilePage(widthPx = 390, heightPx = 844) {
  return {
    width: widthPx * PX,
    height: heightPx * PX,
    margin: { top: 14 * PX, right: 14 * PX, bottom: 14 * PX, left: 14 * PX },
    scale: PX,
  };
}

const BASE_THEME = {
  color: '#1f2328',
  muted: '#59636e',
  link: '#0969da',
  rule: '#d1d9e0',
  tableRule: '#c7cdd4',
  codeBg: '#f6f8fa',
  codeInlineBg: '#f0f2f4',
  thBg: '#eef1f4',
  zebra: '#f8fafb',
  baseSize: 10.5,
  codeSize: 8.2,
  inlineCodeSize: 8.8,
  tableSize: 9,
  lineHeight: 1.55,
  headings: {
    1: { size: 19, rule: true, before: 0, after: 0.3, lineHeight: 1.3 },
    2: { size: 14.5, rule: true, before: 1.4, after: 0.25, lineHeight: 1.3 },
    3: { size: 12, rule: false, before: 1.2, after: 0.4, lineHeight: 1.3 },
    4: { size: 10.5, rule: false, before: 1, after: 0.3, lineHeight: 1.3 },
    5: { size: 10.5, rule: false, before: 1, after: 0.3, lineHeight: 1.3 },
    6: { size: 9.5, rule: false, before: 1, after: 0.3, lineHeight: 1.3, muted: true },
  },
};

/**
 * @param {object} ast  Document from src/markdown.mjs
 * @param {object} options
 *   fonts        FontBook (src/fonts.mjs) — required
 *   pageSize     'A4' | 'A3' | 'A5' | 'Letter' | 'Legal' | 'mobile' | {width,height,margin}
 *   margin       per-side override in points
 *   title, author, subject, keywords
 *   pageNumbers  boolean, default false
 *   outline      boolean, default true (PDF bookmarks from headings)
 *   imageResolver(src) → { bytes, mime } | null   (sync)
 * @returns {PdfDoc}
 */
export function renderDocument(ast, options = {}) {
  return new Renderer(options).render(ast);
}

class Renderer {
  constructor(options) {
    this.options = options;
    this.fonts = options.fonts;
    if (!this.fonts) throw new Error('renderDocument: FontBook not provided (options.fonts)');

    const size = resolvePageSize(options);
    this.pageWidth = size.width;
    this.pageHeight = size.height;
    // Typographic scale: 1 for A4, 0.75 for the phone page, 1.45 for "large print",
    // and anything the caller asks for via options.fontScale.
    const fontScale = Number(options.fontScale);
    this.scale = (size.scale ?? 1) * (Number.isFinite(fontScale) && fontScale > 0 ? fontScale : 1);
    this.theme = {
      ...BASE_THEME,
      baseSize: BASE_THEME.baseSize * this.scale,
      codeSize: BASE_THEME.codeSize * this.scale,
      inlineCodeSize: BASE_THEME.inlineCodeSize * this.scale,
      tableSize: BASE_THEME.tableSize * this.scale,
      ...options.theme,
    };
    this.margin = {
      top: options.margin?.top ?? size.margin.top,
      right: options.margin?.right ?? size.margin.right,
      bottom: options.margin?.bottom ?? size.margin.bottom,
      left: options.margin?.left ?? size.margin.left,
    };
    this.innerWidth = this.pageWidth - this.margin.left - this.margin.right;
    this.contentTop = this.margin.top;
    this.pageNumbers = options.pageNumbers ?? false;
    this.contentBottom = this.pageHeight - this.margin.bottom - (this.pageNumbers ? 14 : 0);
    this.wantOutline = options.outline ?? true;
    this.imageResolver = options.imageResolver || (() => null);

    this.pdf = new PdfDoc({
      title: options.title || 'Document',
      author: options.author || '',
      subject: options.subject || '',
      keywords: options.keywords || '',
      creator: 'md2pdf',
      fonts: this.fonts,
    });
    this.page = null;
    this.y = 0;
    this.pageIndex = -1;
    this.items = [];
  }

  render(ast) {
    this.items = this.blocks(ast?.blocks ?? [], {
      width: this.innerWidth,
      indent: this.margin.left,
      quoteDepth: 0,
      style: { size: this.theme.baseSize, color: this.theme.color, lineHeight: this.theme.lineHeight },
    });
    this.paginate(this.items);
    if (this.pageNumbers) this.drawPageNumbers();
    return this.pdf;
  }

  // ── pages ─────────────────────────────────────────────────────────────────
  newPage() {
    this.page = this.pdf.addPage(this.pageWidth, this.pageHeight);
    this.pageIndex++;
    this.y = this.contentTop;
    return this.page;
  }

  // ── block → flow items ────────────────────────────────────────────────────
  blocks(blocks, ctx) {
    const out = [];
    for (const block of blocks ?? []) out.push(...this.block(block, ctx));
    return out;
  }

  block(block, ctx) {
    switch (block.type) {
      case 'heading': return this.headingItems(block, ctx);
      case 'paragraph': return this.paragraphItems(block.inlines, ctx, 0.55);
      case 'code': return this.codeItems(block, ctx);
      case 'blockquote': return this.blockquoteItems(block, ctx);
      case 'list': return this.listItems(block, ctx);
      case 'table': return this.tableItems(block, ctx);
      case 'hr': return [this.hrItem(ctx)];
      case 'image': return this.imageItems(block, ctx);
      default:
        return Array.isArray(block.inlines) ? this.paragraphItems(block.inlines, ctx, 0.55) : [];
    }
  }

  paragraphItems(inlines, ctx, spacing) {
    const lines = this.layoutLines(inlines, ctx.width, ctx.style, ctx);
    if (!lines.length) return [];
    const em = this.theme.baseSize;
    return lines.map((line, index) => ({
      kind: 'line',
      line,
      x: ctx.indent,
      height: line.height,
      before: index === 0 ? spacing * em : 0,
      after: index === lines.length - 1 ? spacing * em : 0,
      draw: page => this.drawLine(page, line, ctx.indent, this.y),
    }));
  }

  headingItems(block, ctx) {
    const theme = this.theme;
    const spec = theme.headings[block.level] ?? theme.headings[4];
    const size = spec.size * this.scale;
    const style = {
      size,
      bold: true,
      color: spec.muted ? theme.muted : theme.color,
      lineHeight: spec.lineHeight,
    };
    const lines = this.layoutLines(block.inlines, ctx.width, style, ctx);
    const rule = spec.rule;
    const em = theme.baseSize;
    const items = lines.map((line, index) => {
      const last = index === lines.length - 1;
      return {
        kind: 'heading',
        line,
        x: ctx.indent,
        height: line.height + (last && rule ? 6 : 0),
        before: index === 0 ? block.level === 1 ? 0 : spec.before * em : 0,
        after: last ? spec.after * em : 0,
        keepWithNext: true,
        draw: page => {
          this.drawLine(page, line, ctx.indent, this.y);
          if (last && rule) {
            const y = this.y + line.height + 3;
            this.pdf.line(page, ctx.indent, y, ctx.indent + ctx.width, y, { color: theme.rule, width: 0.75 });
          }
        },
      };
    });
    if (items.length) {
      items[0].bookmark = { title: plainText(block.inlines), level: block.level };
    }
    return items;
  }

  codeItems(block, ctx) {
    const theme = this.theme;
    const size = theme.codeSize;
    const style = { size, mono: true, color: theme.color, lineHeight: 1.45 };
    const padX = size * 1.15;
    const padY = size * 0.9;
    const lineHeight = Math.round(size * 1.45 * 100) / 100;
    const text = (block.text ?? '').replace(/\t/g, '    ');
    const lines = [];
    for (const raw of text.split('\n')) {
      lines.push(...this.wrapMono(raw, ctx.width - padX * 2, style, lineHeight));
    }
    if (!lines.length) lines.push({ chars: [], width: 0, height: lineHeight });
    const height = lines.length * lineHeight + padY * 2;
    const drawSegment = (page, from, to, top) => {
      const h = (to - from) * lineHeight + padY * 2;
      this.pdf.rect(page, ctx.indent, top, ctx.width, h, {
        fill: theme.codeBg,
        stroke: theme.rule,
        lineWidth: 0.75,
        radius: 4,
      });
      for (let i = from; i < to; i++) {
        const baseline = top + padY + (i - from) * lineHeight + lineHeight * 0.72;
        this.drawChars(page, lines[i].chars, ctx.indent + padX, baseline, size, theme.color);
      }
      return h;
    };
    return [{
      kind: 'code',
      x: ctx.indent,
      width: ctx.width,
      height,
      padY,
      lineHeight,
      lines,
      before: 0.8 * theme.baseSize,
      after: 0.8 * theme.baseSize,
      draw: (page, from, to) => drawSegment(page, from ?? 0, to ?? lines.length, this.y),
      drawSegment,
    }];
  }

  blockquoteItems(block, ctx) {
    const theme = this.theme;
    const bar = 2.5;
    const gutter = theme.baseSize * 1.1;
    const childCtx = {
      ...ctx,
      width: ctx.width - gutter - bar,
      indent: ctx.indent + gutter + bar,
      style: { ...ctx.style, color: theme.muted },
    };
    const children = this.blocks(block.blocks, childCtx);
    if (!children.length) return [];
    const barX = ctx.indent + bar / 2;
    for (const item of children) {
      const baseDraw = item.draw;
      item.draw = (page, from, to) => {
        const h = to !== undefined ? (to - from) * (item.lineHeight ?? 0) + (item.padY ?? 0) * 2 : item.height;
        this.pdf.rect(page, barX, this.y, bar, h, { fill: theme.rule });
        return baseDraw(page, from, to);
      };
    }
    children[0].before = Math.max(children[0].before, 0.7 * theme.baseSize);
    children[children.length - 1].after = Math.max(children[children.length - 1].after, 0.7 * theme.baseSize);
    return children;
  }

  listItems(block, ctx) {
    const theme = this.theme;
    const base = ctx.style.size;
    const markerGap = base * 1.7;
    const out = [];
    const start = block.ordered ? (block.start ?? 1) : 1;
    block.items.forEach((item, index) => {
      const childCtx = { ...ctx, width: ctx.width - markerGap, indent: ctx.indent + markerGap, style: { ...ctx.style } };
      const children = this.blocks(item.blocks, childCtx);
      if (!children.length) return;
      const markerStyle = { size: base, color: theme.muted, bold: block.ordered, lineHeight: 1 };
      const markerText = block.ordered ? `${start + index}.` : '•';
      const first = children[0];
      const firstDraw = first.draw;
      const line = first.line;
      const markerX = ctx.indent + markerGap - base * 0.45;
      first.draw = (page, ...rest) => {
        const baseline = this.y + (line ? line.ascent : first.height * 0.75);
        this.drawRuns(page, [{ text: markerText, style: markerStyle }], markerX, baseline, { align: 'right' });
        return firstDraw(page, ...rest);
      };
      children[0].before = index === 0 ? (block.tight ? 0.35 : 0.5) * base : (block.tight ? 0.18 : 0.3) * base;
      children[children.length - 1].after =
        index === block.items.length - 1 ? 0.45 * base : (block.tight ? 0.18 : 0.3) * base;
      out.push(...children);
    });
    return out;
  }

  tableItems(block, ctx) {
    const theme = this.theme;
    const size = theme.tableSize;
    // Cell padding tracks the type scale, otherwise a large-print table looks cramped.
    const padX = 6 * this.scale;
    const padY = 3.5 * this.scale;
    const cellStyle = { size, color: theme.color, lineHeight: 1.4 };
    const headerStyle = { size, color: theme.color, bold: true, lineHeight: 1.4 };
    const columns = Math.max(block.header?.length ?? 0, ...(block.rows ?? []).map(r => r.length));
    if (!columns) return [];
    const rows = [block.header ?? [], ...(block.rows ?? [])].map(row => {
      const normalized = [];
      for (let i = 0; i < columns; i++) normalized.push(row[i] ?? []);
      return normalized;
    });

    const widths = this.tableColumnWidths(rows, ctx.width, padX * 2, cellStyle, headerStyle);
    const tableWidth = widths.reduce((a, b) => a + b, 0);
    const align = block.align ?? [];
    const tableId = `t${Math.random().toString(36).slice(2, 9)}`;

    const makeRow = (cells, isHeader, zebra) => {
      const laidOut = cells.map((cell, i) => {
        const lines = this.layoutLines(cell, widths[i] - padX * 2, isHeader ? headerStyle : cellStyle, {
          ...ctx,
          width: widths[i] - padX * 2,
        });
        const contentHeight = lines.reduce((sum, line) => sum + line.height, 0);
        return { lines, contentHeight, width: widths[i] };
      });
      const height = Math.max(...laidOut.map(c => c.contentHeight), size * 1.4) + padY * 2;
      return {
        kind: 'tablerow',
        tableId,
        isHeader,
        before: 0,
        after: 0,
        height,
        draw: page => {
          const top = this.y;
          let x = ctx.indent;
          if (isHeader) this.pdf.rect(page, ctx.indent, top, tableWidth, height, { fill: theme.thBg });
          else if (zebra) this.pdf.rect(page, ctx.indent, top, tableWidth, height, { fill: theme.zebra });
          laidOut.forEach((cell, i) => {
            let lineTop = top + padY;
            for (const line of cell.lines) {
              const a = align[i];
              const dx = a === 'center'
                ? x + (cell.width - line.width) / 2
                : a === 'right'
                  ? x + cell.width - padX - line.width
                  : x + padX;
              this.drawLine(page, line, dx, lineTop);
              lineTop += line.height;
            }
            this.pdf.line(page, x + cell.width, top, x + cell.width, top + height, { color: theme.tableRule, width: 0.75 });
            this.pdf.line(page, x, top + height, x + cell.width, top + height, { color: theme.tableRule, width: 0.75 });
            if (i === 0) this.pdf.line(page, x, top, x, top + height, { color: theme.tableRule, width: 0.75 });
            if (isHeader) this.pdf.line(page, x, top, x + cell.width, top, { color: theme.tableRule, width: 0.75 });
            x += cell.width;
          });
        },
      };
    };

    const out = [];
    const header = makeRow(rows[0], true, false);
    header.before = 0.8 * theme.baseSize;
    header.keepWithNext = true;
    header.isTableHeader = true;
    out.push(header);
    for (let i = 1; i < rows.length; i++) {
      const row = makeRow(rows[i], false, i % 2 === 0);
      if (i === rows.length - 1) row.after = 0.8 * theme.baseSize;
      out.push(row);
    }
    if (rows.length === 1) header.after = 0.8 * theme.baseSize;
    return out;
  }

  tableColumnWidths(rows, available, padding, cellStyle, headerStyle) {
    const cols = rows[0].length;
    const minWidths = new Array(cols).fill(0);
    const maxWidths = new Array(cols).fill(0);
    rows.forEach((row, rowIndex) => {
      row.forEach((cell, i) => {
        const style = rowIndex === 0 ? headerStyle : cellStyle;
        maxWidths[i] = Math.max(maxWidths[i], this.measureNatural(cell, style) + padding);
        minWidths[i] = Math.max(minWidths[i], this.measureMin(cell, style) + padding);
      });
    });
    for (let i = 0; i < cols; i++) {
      // A hair of slack on the minimum width: a column sized to exactly the widest word
      // otherwise wraps that word mid-character because of rounding in the glyph advances.
      minWidths[i] = Math.min(Math.max(minWidths[i] + 1, 2 * padding + 10), available);
      maxWidths[i] = Math.max(maxWidths[i], minWidths[i]);
    }
    const sumMax = maxWidths.reduce((a, b) => a + b, 0);
    const sumMin = minWidths.reduce((a, b) => a + b, 0);
    if (sumMax <= available) {
      // GitHub renders a table at 100% width. Compress the slack distribution so a single
      // long sentence does not starve the narrow columns.
      const extra = available - sumMax;
      const weights = maxWidths.map(w => Math.pow(w, 0.8));
      const sumW = weights.reduce((a, b) => a + b, 0) || 1;
      return maxWidths.map((w, i) => w + (extra * weights[i]) / sumW);
    }
    if (sumMin >= available) {
      const factor = available / sumMin;
      return minWidths.map(w => w * factor);
    }
    const extra = available - sumMin;
    const slack = maxWidths.map((w, i) => w - minWidths[i]);
    const weights = slack.map(s => Math.pow(s, 0.7));
    const sumW = weights.reduce((a, b) => a + b, 0) || 1;
    return minWidths.map((w, i) => w + (extra * weights[i]) / sumW);
  }

  hrItem(ctx) {
    const em = this.theme.baseSize;
    return {
      kind: 'hr',
      height: 0.75,
      before: 1.4 * em,
      after: 1.4 * em,
      draw: page => {
        const y = this.y + 0.5;
        this.pdf.line(page, ctx.indent, y, ctx.indent + ctx.width, y, { color: this.theme.rule, width: 0.75 });
      },
    };
  }

  imageItems(block, ctx) {
    const theme = this.theme;
    const resolved = this.resolveImage(block.src);
    if (!resolved) {
      return this.paragraphItems(
        [{ t: 'text', v: `[image: ${block.alt || block.src}]` }],
        ctx,
        0.55,
      );
    }
    const natural = { width: resolved.width * PX, height: resolved.height * PX };
    const scale = Math.min(1, ctx.width / natural.width);
    const w = natural.width * scale;
    const h = natural.height * scale;
    return [{
      kind: 'image',
      height: h,
      before: 0.8 * theme.baseSize,
      after: 0.8 * theme.baseSize,
      draw: page => this.pdf.image(page, resolved.entry, ctx.indent + (ctx.width - w) / 2, this.y, w, h),
    }];
  }

  resolveImage(src) {
    if (!src || typeof src !== 'string') return null;
    if (src.startsWith('data:')) {
      const m = /^data:([^;,]*)(;base64)?,(.*)$/s.exec(src);
      if (!m) return null;
      const mime = m[1] || 'image/png';
      const bytes = m[2] ? Buffer.from(m[3], 'base64') : Buffer.from(decodeURIComponent(m[3]), 'latin1');
      return this.addImage(bytes, mime);
    }
    const loaded = this.imageResolver(src);
    return loaded ? this.addImage(loaded.bytes, loaded.mime) : null;
  }

  addImage(bytes, mime) {
    if (!bytes?.length) return null;
    const entry = this.pdf.registerImage(bytes, mime);
    if (entry.failed || !entry.info) return null;
    return { entry, width: entry.info.width, height: entry.info.height };
  }

  // ── inline layout ─────────────────────────────────────────────────────────

  /** Flatten inline nodes into styled atoms: words, spaces, code chips, images, breaks. */
  atoms(inlines, style) {
    const out = [];
    const addText = (text, st) => {
      const parts = text.split(/([ \t\n]+)/);
      for (const part of parts) {
        if (!part) continue;
        if (/^[ \t\n]+$/.test(part)) out.push({ type: 'space', width: measureSpace(part, st, this.fonts) });
        else out.push({ type: 'word', text: part, style: st });
      }
    };
    const walk = (nodes, current) => {
      for (const node of nodes || []) {
        switch (node.t) {
          case 'text': addText(node.v.replace(/\s+/g, ' '), current); break;
          case 'strong': walk(node.c, { ...current, bold: true }); break;
          case 'em': walk(node.c, { ...current, italic: true }); break;
          case 'strike': walk(node.c, { ...current, strike: true }); break;
          case 'code':
            out.push({ type: 'code', text: node.v, style: { ...current, mono: true, size: this.theme.inlineCodeSize } });
            break;
          case 'link':
            walk(node.c, { ...current, href: node.href, color: this.theme.link });
            break;
          case 'image': {
            const resolved = this.resolveImage(node.src);
            out.push({ type: 'image', alt: node.alt || '', resolved, style: current });
            break;
          }
          case 'br': out.push({ type: 'br' }); break;
          default:
            if (node.v) addText(String(node.v), current);
            else if (node.c) walk(node.c, current);
        }
      }
    };
    walk(inlines, style);
    return out;
  }

  /** Split one word into runs, one per font face (fallback switches mid-word). */
  shapeWord(text, style) {
    const preferred = faceKey(style);
    const runs = [];
    let run = null;
    for (const ch of text) {
      const cp = ch.codePointAt(0);
      const hit = this.fonts.glyph(cp, preferred);
      if (!hit) continue;
      this.fonts.touch(hit.face, hit.gid, cp);
      if (!run || run.face.key !== hit.face.key) {
        run = { face: hit.face, chars: [], width: 0 };
        runs.push(run);
      }
      // Glyph ids are face-specific: every char carries the face it was resolved in.
      run.chars.push({ cp, gid: hit.gid, face: hit.face });
      run.width += this.fonts.advance(hit.face, hit.gid, style.size);
    }
    return runs;
  }

  layoutLines(inlines, width, style, ctx) {
    const atoms = this.atoms(inlines, style);
    const baseSize = style.size;
    const factor = style.lineHeight ?? this.theme.lineHeight;
    const lines = [];
    let line = { items: [], width: 0, trailing: 0 };
    let placed = 0;

    const push = () => {
      const trimmed = Math.max(0, line.width - line.trailing);
      lines.push(finishLine({ ...line, width: trimmed }, baseSize, factor, this.fonts));
      line = { items: [], width: 0, trailing: 0 };
      placed = 0;
    };

    const placeWord = (runs, totalWidth, meta) => {
      const startX = line.width;
      // The item's size must be the size its runs were measured at: inline code is
      // smaller than body text, and drawing it at the paragraph size overflows the space
      // it reserved (and lands on top of the next word).
      const size = meta.size ?? style.size;
      for (const run of runs) {
        line.items.push({
          chars: run.chars,
          face: run.face,
          width: run.width,
          x: line.width,
          size,
          color: meta.color ?? this.theme.color,
          href: meta.href,
          code: meta.code,
          strike: meta.strike,
        });
        line.width += run.width;
      }
      return startX;
    };

    for (const atom of atoms) {
      if (atom.type === 'br') {
        push();
        continue;
      }
      if (atom.type === 'space') {
        if (placed > 0) {
          line.width += atom.width;
          line.trailing += atom.width;
        }
        continue;
      }
      if (atom.type === 'image') {
        if (!atom.resolved) {
          if (atom.alt) {
            const runs = this.shapeWord(atom.alt, { ...atom.style, italic: true });
            const total = runs.reduce((s, r) => s + r.width, 0);
            if (line.width + total > width && placed > 0) push();
            line.items.push({ chars: runs.flatMap(r => r.chars.map(c => ({ ...c, face: r.face }))), width: total, x: line.width, size: atom.style.size, color: this.theme.muted });
            line.width += total;
            placed++;
          }
          continue;
        }
        const h = Math.min(atom.resolved.height * PX, baseSize * 1.55);
        const w = (atom.resolved.width * PX) * (h / (atom.resolved.height * PX));
        if (line.width + w > width && placed > 0) push();
        line.items.push({ image: atom.resolved.entry, width: w, height: h, x: line.width });
        line.width += w;
        line.maxImageHeight = Math.max(line.maxImageHeight ?? 0, h);
        placed++;
        continue;
      }

      let runs;
      let atomWidth;
      if (atom.type === 'code') {
        runs = this.shapeWord(atom.text, atom.style);
        const textWidth = runs.reduce((s, r) => s + r.width, 0);
        atomWidth = textWidth + atom.style.size * 0.7;
        if (line.width + atomWidth > width && placed > 0) push();
        placeWord(runs, textWidth, { code: true, color: atom.style.color, size: atom.style.size });
        line.width += atom.style.size * 0.7;
      } else {
        runs = this.shapeWord(atom.text, atom.style);
        atomWidth = runs.reduce((s, r) => s + r.width, 0);
        if (line.width + atomWidth > width && placed > 0) push();
        if (atomWidth > width) {
          // A single token longer than the line: break it between characters.
          let piece = [];
          let pieceWidth = 0;
          for (const run of runs) {
            for (const ch of run.chars) {
              const w = this.fonts.advance(run.face, ch.gid, style.size);
              if (pieceWidth + w > width && piece.length) {
                line.items.push({ chars: piece, width: pieceWidth, x: line.width, size: style.size, color: atom.style.color ?? this.theme.color, href: atom.style.href, strike: atom.style.strike });
                line.width += pieceWidth;
                push();
                piece = [];
                pieceWidth = 0;
              }
              piece.push({ ...ch, face: run.face });
              pieceWidth += w;
            }
          }
          if (piece.length) {
            line.items.push({ chars: piece, width: pieceWidth, x: line.width, size: style.size, color: atom.style.color ?? this.theme.color, href: atom.style.href, strike: atom.style.strike });
            line.width += pieceWidth;
          }
        } else {
          placeWord(runs, atomWidth, { color: atom.style.color, href: atom.style.href, strike: atom.style.strike });
        }
      }
      placed++;
    }
    if (line.items.length) push();
    return lines;
  }

  /** Wrap one line of code: at spaces when possible, between characters otherwise. */
  wrapMono(text, width, style, lineHeight) {
    const runs = this.shapeWord(text, style);
    const chars = [];
    for (const run of runs) {
      for (const ch of run.chars) {
        chars.push({ ...ch, face: run.face, w: this.fonts.advance(run.face, ch.gid, style.size) });
      }
    }
    if (!chars.length) return [{ chars: [], width: 0, height: lineHeight }];
    const lines = [];
    let current = [];
    let currentWidth = 0;
    const emit = () => {
      lines.push({
        chars: current.map(c => ({ cp: c.cp, gid: c.gid, face: c.face })),
        width: currentWidth,
        height: lineHeight,
      });
      current = [];
      currentWidth = 0;
    };
    for (const ch of chars) {
      if (currentWidth + ch.w > width && current.length) {
        let breakAt = current.length;
        for (let k = current.length - 1; k >= 0; k--) {
          if (current[k].cp === 32) {
            breakAt = k + 1;
            break;
          }
        }
        const rest = current.slice(breakAt);
        current = current.slice(0, breakAt);
        currentWidth = current.reduce((s, c) => s + c.w, 0);
        emit();
        for (const c of rest) {
          current.push(c);
          currentWidth += c.w;
        }
      }
      current.push(ch);
      currentWidth += ch.w;
    }
    if (current.length) emit();
    return lines;
  }

  measureNatural(inlines, style) {
    let total = 0;
    for (const atom of this.atoms(inlines, style)) {
      if (atom.type === 'space') total += atom.width;
      else if (atom.type === 'word') total += this.shapeWord(atom.text, atom.style).reduce((s, r) => s + r.width, 0);
      else if (atom.type === 'code') {
        total += this.shapeWord(atom.text, atom.style).reduce((s, r) => s + r.width, 0) + atom.style.size * 0.7;
      } else if (atom.type === 'image' && atom.resolved) {
        total += atom.resolved.width * PX * 0.5;
      }
    }
    return total;
  }

  measureMin(inlines, style) {
    let widest = 0;
    for (const atom of this.atoms(inlines, style)) {
      if (atom.type === 'word') {
        widest = Math.max(widest, this.shapeWord(atom.text, atom.style).reduce((s, r) => s + r.width, 0));
      } else if (atom.type === 'code') {
        widest = Math.max(
          widest,
          this.shapeWord(atom.text, atom.style).reduce((s, r) => s + r.width, 0) + atom.style.size * 0.7,
        );
      } else if (atom.type === 'image' && atom.resolved) {
        widest = Math.max(widest, Math.min(atom.resolved.width * PX, this.theme.baseSize * 8));
      }
    }
    return widest;
  }

  // ── drawing ───────────────────────────────────────────────────────────────
  drawLine(page, line, x, top) {
    const baseline = top + line.ascent;
    for (const item of line.items) {
      if (item.image) {
        this.pdf.image(page, item.image, x + item.x, baseline - item.height, item.width, item.height);
        continue;
      }
      const pad = item.code ? item.size * 0.35 : 0;
      const itemX = x + item.x + pad;
      if (item.code) {
        const h = item.size * 1.5;
        this.pdf.rect(page, x + item.x, top + (line.height - h) / 2, item.width + pad * 2, h, {
          fill: this.theme.codeInlineBg,
          radius: 3,
        });
      }
      this.drawChars(page, item.chars, itemX, baseline, item.size, item.color);
      if (item.strike) {
        const y = baseline - item.size * 0.28;
        this.pdf.line(page, itemX, y, itemX + item.width, y, { color: item.color, width: 0.6 });
      }
      if (item.href) {
        this.pdf.link(page, x + item.x, top + 1, item.width + pad * 2, line.height - 2, item.href);
      }
    }
  }

  drawChars(page, chars, x, baseline, size, color) {
    if (!chars?.length) return 0;
    let run = null;
    let cursor = x;
    const flush = () => {
      if (!run) return;
      this.pdf.text(page, run.x, baseline, run.chars, { face: run.face, size, color });
      run = null;
    };
    for (const ch of chars) {
      const face = ch.face;
      if (!face) continue;
      if (!run || run.face.key !== face.key) {
        flush();
        run = { face, x: cursor, chars: [] };
      }
      run.chars.push({ gid: ch.gid, cp: ch.cp });
      cursor += this.fonts.advance(face, ch.gid, size);
    }
    flush();
    return cursor - x;
  }

  drawRuns(page, runs, x, baseline, { align = 'left' } = {}) {
    let cursor = x;
    const measure = () =>
      runs.reduce(
        (sum, r) => sum + this.shapeWord(r.text, r.style).reduce((s, run) => s + run.width, 0),
        0,
      );
    if (align === 'right') cursor -= measure();
    for (const r of runs) {
      for (const run of this.shapeWord(r.text, r.style)) {
        this.pdf.text(page, cursor, baseline, run.chars, {
          face: run.face,
          size: r.style.size,
          color: r.style.color ?? this.theme.color,
        });
        cursor += run.width;
      }
    }
  }

  // ── pagination ────────────────────────────────────────────────────────────
  paginate(items) {
    this.newPage();
    let prev = null;
    let tableHeader = null;

    for (let index = 0; index < items.length; index++) {
      const item = items[index];
      if (item.isTableHeader) tableHeader = item;
      else if (item.kind !== 'tablerow') tableHeader = null;

      const gap = prev ? Math.max(prev.after || 0, item.before || 0) : 0;
      let fits = gap + item.height <= this.contentBottom - this.y;

      if (fits && item.keepWithNext && index + 1 < items.length) {
        const next = items[index + 1];
        const need = Math.max(next.height, this.theme.baseSize * this.theme.lineHeight * 2);
        if (gap + item.height + need > this.contentBottom - this.y && this.y > this.contentTop) fits = false;
      }

      if (!fits && this.y > this.contentTop) {
        this.newPage();
        prev = null;
        if (tableHeader && item.kind === 'tablerow' && !item.isHeader) {
          tableHeader.draw(this.page);
          this.y += tableHeader.height;
          prev = tableHeader;
        }
      }

      if (item.kind === 'code') {
        const space = prev ? Math.max(prev.after || 0, item.before || 0) : 0;
        const room = this.contentBottom - this.y - space;
        if (item.height > room) {
          let from = 0;
          this.y += space;
          while (from < item.lines.length) {
            const available = this.contentBottom - this.y;
            let canFit = Math.max(1, Math.floor((available - item.padY * 2) / item.lineHeight));
            canFit = Math.min(canFit, item.lines.length - from);
            // Keep the pad from orphaning: if the last chunk is a single line, pull one back.
            this.y += item.draw(this.page, from, from + canFit);
            from += canFit;
            if (from < item.lines.length) this.newPage();
          }
          prev = item;
          continue;
        }
      }

      this.y += gap;
      item.draw(this.page);
      this.y += item.height;
      if (item.bookmark && this.wantOutline) {
        this.pdf.bookmark(item.bookmark.title, item.bookmark.level, this.pageIndex, this.y - item.height);
      }
      prev = item;
    }
  }

  drawPageNumbers() {
    const total = this.pdf.pages.length;
    const size = 8 * this.scale;
    this.pdf.pages.forEach((page, index) => {
      const text = `${index + 1} / ${total}`;
      const runs = this.shapeWord(text, { size });
      const width = runs.reduce((s, r) => s + r.width, 0);
      let x = (this.pageWidth - width) / 2;
      const baseline = this.pageHeight - this.margin.bottom * 0.5;
      for (const run of runs) {
        this.pdf.text(page, x, baseline, run.chars, { face: run.face, size, color: this.theme.muted });
        x += run.width;
      }
    });
  }
}

// ── helpers ─────────────────────────────────────────────────────────────────

/** Font size multiplier for the "large print" preset: A4 geometry, bigger type. */
export const LARGE_SCALE = 1.45;

function resolvePageSize(options) {
  const requested = options.pageSize ?? 'A4';
  if (typeof requested === 'object' && requested) {
    return {
      width: requested.width,
      height: requested.height,
      margin: requested.margin ?? PAGE_SIZES.A4.margin,
      scale: requested.scale,
    };
  }
  if (requested === 'mobile' || requested === 'compact') {
    return mobilePage(options.mobileWidth ?? 390, options.mobileHeight ?? 844);
  }
  // "large" is A4 that is comfortable to read: same sheet, larger type, no narrow column.
  if (requested === 'large') {
    return { ...PAGE_SIZES.A4, scale: LARGE_SCALE };
  }
  const named = PAGE_SIZES[requested];
  if (!named) throw new Error(`Unknown page size: ${requested}`);
  return named;
}

function measureSpace(text, style, fonts) {
  // A space is measured in the face the surrounding text resolves to.
  const hit = fonts.glyph(0x20, faceKey(style));
  return hit ? fonts.advance(hit.face, hit.gid, style.size) * text.length : style.size * 0.3 * text.length;
}

function finishLine(line, baseSize, factor, fonts) {
  let ascent = 0;
  let descent = 0;
  let imageHeight = 0;
  for (const item of line.items) {
    if (item.image) {
      imageHeight = Math.max(imageHeight, item.height);
      continue;
    }
    const face = item.face ?? item.chars?.find(c => c.face)?.face;
    if (!face) continue;
    ascent = Math.max(ascent, (face.font.ascender * item.size) / face.font.unitsPerEm);
    descent = Math.max(descent, (-face.font.descender * item.size) / face.font.unitsPerEm);
  }
  const content = ascent + descent;
  const height = Math.max(baseSize * factor, content, imageHeight);
  const leading = (height - content) / 2;
  return {
    items: line.items,
    width: line.width,
    height,
    ascent: leading + ascent,
    descent: leading + descent,
  };
}

function plainText(inlines) {
  let out = '';
  const walk = nodes => {
    for (const node of nodes || []) {
      if (node.t === 'text') out += node.v;
      else if (node.t === 'code') out += node.v;
      else if (node.t === 'br') out += ' ';
      else if (node.c) walk(node.c);
    }
  };
  walk(inlines);
  return out.trim();
}
