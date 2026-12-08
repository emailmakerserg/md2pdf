/**
 * markdown.mjs — dependency-free Markdown (GFM-leaning) → document AST.
 *
 * The AST contract lives in docs/SPEC-MARKDOWN.md. The public entry point is
 * `parseMarkdown(src, options)`; it never throws and always returns a Document
 * of the shape `{ blocks: Block[] }`.
 *
 * Design:
 *   - Block parsing runs in one pass over an array of lines. Containers
 *     (blockquotes, list items) collect and de-indent their own lines and then
 *     recurse into the same block parser.
 *   - Inline parsing is a separate scanner + recursive emphasis resolver.
 *   - Reference definitions are collected in a pre-pass and blanked out of the
 *     line stream before block parsing.
 */

/* ------------------------------------------------------------------------- */
/* Regular expressions                                                        */
/* ------------------------------------------------------------------------- */

const ATX_RE = /^( {0,3})(#{1,6})(?:[ \t]+(.*))?$/;
const FENCE_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const SETEXT_RE = /^ {0,3}(=+|-+)[ \t]*$/;
const BQ_RE = /^( {0,3})>([ \t]?)(.*)$/;
const LIST_RE = /^( {0,3})([-+*]|\d{1,9}[.)])([ \t]+|$)(.*)$/;
const TASK_RE = /^\[([ xX])\](?:[ \t]+|$)/;
const DELIM_CELL_RE = /^:?-+:?$/;
const REF_DEF_RE =
  /^ {0,3}\[((?:[^\\\[\]]|\\.){1,999})\]:[ \t]*(?:<([^<>]*)>|(\S+))[ \t]*(?:(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|\(((?:[^()\\]|\\.)*)\)))?[ \t]*$/;
const REF_TITLE_LINE_RE = /^ {1,3}(?:"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|\(((?:[^()\\]|\\.)*)\))[ \t]*$/;

// Inline HTML / autolink pieces. All of them are used with the sticky flag so
// they never copy or rescan the (potentially huge) remainder of the document.
const AUTOLINK_RE = /<([a-zA-Z][a-zA-Z0-9+.-]{1,31}:[^ <>]*)>/y;
const AUTOMAIL_RE = /<([^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)>/y;
const HTML_TAG_RE = /<\/?[a-zA-Z][a-zA-Z0-9-]*[^<>]{0,1000}>/y;
const HTML_COMMENT_RE = /<!--[\s\S]{0,4000}?-->/y;
const ENTITY_RE = /&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([a-zA-Z][a-zA-Z0-9]{1,31}));/y;
const URL_REST_RE = /[^\s<]+/y;
const BLANK_RE = /^[ \t]*$/;

const PUNCT_RE = /[\p{P}\p{S}]/u;

const HTML_BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'base', 'basefont', 'blockquote', 'body',
  'caption', 'center', 'col', 'colgroup', 'dd', 'details', 'dialog', 'dir',
  'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure', 'footer', 'form',
  'frame', 'frameset', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'head', 'header',
  'hr', 'html', 'iframe', 'legend', 'li', 'link', 'main', 'menu', 'menuitem',
  'nav', 'noframes', 'ol', 'optgroup', 'option', 'p', 'param', 'pre',
  'script', 'section', 'source', 'style', 'summary', 'table', 'tbody', 'td',
  'tfoot', 'th', 'thead', 'title', 'tr', 'track', 'ul',
]);

/* ------------------------------------------------------------------------- */
/* Public entry point                                                         */
/* ------------------------------------------------------------------------- */

/**
 * Parse Markdown into the document AST.
 *
 * @param {string} src Markdown source.
 * @param {{gfm?: boolean, stripHtml?: boolean}} [options]
 * @returns {{blocks: Array<object>}}
 */
export function parseMarkdown(src, options = {}) {
  const opts = {
    gfm: options?.gfm !== false,
    stripHtml: options?.stripHtml !== false,
  };
  try {
    const text = normalizeSource(src);
    const lines = text.split('\n').map(expandLeadingTabs);
    const { lines: cleanLines, refs } = collectReferences(lines);
    const ctx = { opts, refs, hasRefs: Object.keys(refs).length > 0 };
    const blocks = parseBlocks(cleanLines, ctx);
    return { blocks };
  } catch {
    // Degrade gracefully: one paragraph with the raw text. Never throws.
    return {
      blocks: [
        {
          type: 'paragraph',
          inlines: [{ t: 'text', v: rawText(src) }],
        },
      ],
    };
  }
}

/* ------------------------------------------------------------------------- */
/* Source normalisation                                                       */
/* ------------------------------------------------------------------------- */

function rawText(src) {
  if (typeof src === 'string') return src;
  if (src === null || src === undefined) return '';
  try {
    return String(src);
  } catch {
    return '';
  }
}

function normalizeSource(src) {
  let s = rawText(src);
  if (s.charCodeAt(0) === 0xfeff) s = s.slice(1); // strip BOM
  return s.replace(/\r\n?/g, '\n');
}

/** Expand tabs only in the leading whitespace run (4-column tab stops). */
function expandLeadingTabs(line) {
  if (line.indexOf('\t') === -1) return line;
  let out = '';
  let col = 0;
  let k = 0;
  while (k < line.length) {
    const c = line[k];
    if (c === ' ') {
      out += ' ';
      col++;
    } else if (c === '\t') {
      const width = 4 - (col % 4);
      out += ' '.repeat(width);
      col += width;
    } else {
      break;
    }
    k++;
  }
  return k === 0 ? line : out + line.slice(k);
}

/* ------------------------------------------------------------------------- */
/* Reference definitions (pre-pass)                                           */
/* ------------------------------------------------------------------------- */

function normalizeLabel(label) {
  return label.replace(/[ \t\n]+/g, ' ').trim().toLowerCase();
}

function unescapeText(s) {
  return s.replace(/\\([!-/:-@[-`{-~])/g, '$1');
}

/**
 * Collect `[label]: url "title"` definitions, blank out their lines so the
 * block parser never sees them, and return the label map.
 */
function collectReferences(lines) {
  const refs = Object.create(null);
  const out = lines.slice();
  const n = out.length;
  let fence = null; // track fenced code so definitions inside code survive

  for (let i = 0; i < n; i++) {
    const line = out[i];

    const fm = FENCE_RE.exec(line);
    if (fence) {
      const cm = FENCE_CLOSE_RE.exec(line);
      if (cm && cm[1][0] === fence.ch && cm[1].length >= fence.len) fence = null;
      continue;
    }
    if (fm && !(fm[2][0] === '`' && fm[3].indexOf('`') !== -1)) {
      fence = { ch: fm[2][0], len: fm[2].length };
      continue;
    }

    if (line.length < 4 || line.length > 2000 || line.indexOf(']:') === -1) continue;
    const m = REF_DEF_RE.exec(line);
    if (!m) continue;
    const label = normalizeLabel(m[1]);
    if (!label) continue;

    const href = unescapeText(m[2] !== undefined ? m[2] : m[3] ?? '');
    let title;
    if (m[4] !== undefined) title = unescapeText(m[4]);
    else if (m[5] !== undefined) title = unescapeText(m[5]);
    else if (m[6] !== undefined) title = unescapeText(m[6]);

    let consumed = 1;
    if (title === undefined && i + 1 < n) {
      const tm = REF_TITLE_LINE_RE.exec(out[i + 1]);
      if (tm) {
        title = unescapeText(tm[1] ?? tm[2] ?? tm[3] ?? '');
        consumed = 2;
      }
    }

    if (!(label in refs)) {
      const def = { href };
      if (title !== undefined) def.title = title;
      refs[label] = def;
    }
    for (let k = 0; k < consumed; k++) out[i + k] = '';
    i += consumed - 1;
  }

  return { lines: out, refs };
}

/* ------------------------------------------------------------------------- */
/* Line helpers                                                               */
/* ------------------------------------------------------------------------- */

function isBlank(line) {
  return line.length === 0 || BLANK_RE.test(line);
}

function indentOf(line) {
  let k = 0;
  while (k < line.length && line[k] === ' ') k++;
  return k;
}

function stripIndent(line, count) {
  let k = 0;
  while (k < count && k < line.length && line[k] === ' ') k++;
  return line.slice(k);
}

function isThematicBreak(line) {
  const indent = indentOf(line);
  if (indent > 3) return false;
  let ch = '';
  let count = 0;
  for (let k = indent; k < line.length; k++) {
    const c = line[k];
    if (c === ' ' || c === '\t') continue;
    if (c !== '*' && c !== '-' && c !== '_') return false;
    if (ch === '') ch = c;
    else if (c !== ch) return false;
    count++;
  }
  return count >= 3;
}

function isBlockquoteLine(line) {
  return BQ_RE.test(line);
}

function isOrderedMarker(marker) {
  return marker.charCodeAt(0) >= 48 && marker.charCodeAt(0) <= 57;
}

function sameMarkerType(marker, ordered, bullet) {
  if (isOrderedMarker(marker) !== ordered) return false;
  return ordered ? marker[marker.length - 1] === bullet : marker === bullet;
}

function isHtmlBlockStart(line) {
  const indent = indentOf(line);
  if (indent > 3) return false;
  const s = line.slice(indent);
  if (s.charCodeAt(0) !== 60 /* < */) return false;
  if (s.startsWith('<!--') || s.startsWith('<![CDATA[') || s.startsWith('<?') || s.startsWith('<!')) {
    return true;
  }
  let k = 1;
  if (s[k] === '/') k++;
  const start = k;
  while (k < s.length) {
    const c = s.charCodeAt(k);
    if ((c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57)) k++;
    else break;
  }
  if (k === start) return false;
  const name = s.slice(start, k).toLowerCase();
  if (!HTML_BLOCK_TAGS.has(name)) return false;
  const next = s[k];
  return next === undefined || next === '>' || next === '/' || next === ' ' || next === '\t';
}

/** Would `line` start a new block (and therefore interrupt a paragraph)? */
function startsNewBlock(line, nextLine, ctx) {
  if (isBlank(line)) return true;
  if (ATX_RE.test(line)) return true;
  const fm = FENCE_RE.exec(line);
  if (fm && !(fm[2][0] === '`' && fm[3].indexOf('`') !== -1)) return true;
  if (isThematicBreak(line)) return true;
  if (isBlockquoteLine(line)) return true;
  if (LIST_RE.test(line)) return true;
  if (isHtmlBlockStart(line)) return true;
  if (ctx.opts.gfm && nextLine !== undefined && isTableStart(line, nextLine)) return true;
  return false;
}

/* ------------------------------------------------------------------------- */
/* Tables                                                                     */
/* ------------------------------------------------------------------------- */

/** Split a table row on unescaped pipes; the escapes are kept for inline. */
function splitRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '';
  for (let k = 0; k < s.length; k++) {
    const c = s[k];
    if (c === '\\' && k + 1 < s.length) {
      cur += c + s[k + 1];
      k++;
      continue;
    }
    if (c === '|') {
      cells.push(cur);
      cur = '';
      continue;
    }
    cur += c;
  }
  cells.push(cur);
  return cells;
}

function isTableStart(line, nextLine) {
  if (nextLine === undefined) return false;
  if (line.indexOf('|') === -1 || nextLine.indexOf('|') === -1) return false;
  if (indentOf(line) > 3 || indentOf(nextLine) > 3) return false;
  const head = splitRow(line);
  const delim = splitRow(nextLine);
  if (head.length < 1 || head.length !== delim.length) return false;
  for (const cell of delim) {
    if (!DELIM_CELL_RE.test(cell.trim())) return false;
  }
  return true;
}

function normalizeCells(cells, count) {
  const out = new Array(count);
  for (let k = 0; k < count; k++) out[k] = (cells[k] ?? '').trim();
  return out;
}

function parseAlignCell(cell) {
  const s = cell.trim();
  const left = s.startsWith(':');
  const right = s.endsWith(':');
  if (left && right) return 'center';
  if (left) return 'left';
  if (right) return 'right';
  return null;
}

function parseTable(lines, start, blocks, ctx) {
  const headerCells = splitRow(lines[start]);
  const alignCells = splitRow(lines[start + 1]);
  const columns = alignCells.length;
  const align = alignCells.map(parseAlignCell);
  const header = normalizeCells(headerCells, columns).map((c) => parseInline(c, ctx));

  const rows = [];
  let i = start + 2;
  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) break;
    if (line.indexOf('|') === -1) break;
    if (ATX_RE.test(line) || FENCE_RE.test(line) || isThematicBreak(line)) break;
    if (isBlockquoteLine(line) || LIST_RE.test(line)) break;
    const cells = normalizeCells(splitRow(line), columns);
    rows.push(cells.map((c) => parseInline(c, ctx)));
    i++;
  }

  blocks.push({ type: 'table', align, header, rows });
  return i;
}

/* ------------------------------------------------------------------------- */
/* Block parser                                                               */
/* ------------------------------------------------------------------------- */

function parseBlocks(lines, ctx) {
  const blocks = [];
  const n = lines.length;
  let i = 0;

  while (i < n) {
    const line = lines[i];
    if (isBlank(line)) {
      i++;
      continue;
    }

    // ATX heading.
    let m = ATX_RE.exec(line);
    if (m) {
      blocks.push(makeHeading(m[3] ?? '', m[2].length, ctx));
      i++;
      continue;
    }

    // Fenced code (info strings of backtick fences may not contain backticks).
    m = FENCE_RE.exec(line);
    if (m && !(m[2][0] === '`' && m[3].indexOf('`') !== -1)) {
      const res = parseFence(lines, i, m);
      blocks.push(res.block);
      i = res.next;
      continue;
    }

    // Thematic break. (`---` after a paragraph line is a setext underline and
    // is handled inside parseParagraph, which always runs before this.)
    if (isThematicBreak(line)) {
      blocks.push({ type: 'hr' });
      i++;
      continue;
    }

    if (isBlockquoteLine(line)) {
      i = parseBlockquote(lines, i, blocks, ctx);
      continue;
    }

    if (LIST_RE.test(line)) {
      i = parseList(lines, i, blocks, ctx);
      continue;
    }

    if (isHtmlBlockStart(line)) {
      i = parseHtmlBlock(lines, i, blocks, ctx);
      continue;
    }

    if (indentOf(line) >= 4) {
      i = parseIndentedCode(lines, i, blocks);
      continue;
    }

    if (ctx.opts.gfm && isTableStart(line, lines[i + 1])) {
      i = parseTable(lines, i, blocks, ctx);
      continue;
    }

    i = parseParagraph(lines, i, blocks, ctx);
  }

  return blocks;
}

function makeHeading(content, level, ctx) {
  let raw = content;
  // Drop an optional closing sequence of #'s (preceded by whitespace).
  raw = raw.replace(/[ \t]+#+[ \t]*$/, '');
  raw = raw.trim();
  const inlines = parseInline(raw, ctx);
  // A stripped trailing tag (`<a id="x"></a>`) leaves a stray space behind.
  const last = inlines[inlines.length - 1];
  if (last && last.t === 'text') {
    last.v = last.v.replace(/[ \t]+$/, '');
    if (!last.v) inlines.pop();
  }
  const block = { type: 'heading', level, inlines };
  if (raw.indexOf('<a') !== -1) {
    const idMatch = /<a\s[^>]*\b(?:id|name)\s*=\s*("([^"]*)"|'([^']*)'|([^\s>"']+))/i.exec(raw);
    if (idMatch) {
      const id = idMatch[2] ?? idMatch[3] ?? idMatch[4];
      if (id) block.id = id;
    }
  }
  return block;
}

function parseFence(lines, start, m) {
  const indent = m[1].length;
  const fence = m[2];
  const fenceChar = fence[0];
  const fenceLen = fence.length;
  const info = m[3].trim();
  const lang = info ? info.split(/[ \t]+/)[0] : '';

  const body = [];
  let i = start + 1;
  while (i < lines.length) {
    const line = lines[i];
    const cm = FENCE_CLOSE_RE.exec(line);
    if (cm && cm[1][0] === fenceChar && cm[1].length >= fenceLen) {
      i++;
      break;
    }
    body.push(stripIndent(line, indent));
    i++;
  }

  let text = body.join('\n');
  if (text.endsWith('\n')) text = text.slice(0, -1);
  const block = { type: 'code', text };
  if (lang) block.lang = lang;
  return { block, next: i };
}

function parseIndentedCode(lines, start, blocks) {
  const body = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) {
      body.push('');
      i++;
      continue;
    }
    if (indentOf(line) < 4) break;
    body.push(line.slice(4));
    i++;
  }
  while (body.length > 0 && body[body.length - 1] === '') body.pop();
  blocks.push({ type: 'code', text: body.join('\n') });
  return i;
}

function parseBlockquote(lines, start, blocks, ctx) {
  const inner = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    const m = BQ_RE.exec(line);
    if (m) {
      inner.push(m[3]);
      i++;
      continue;
    }
    if (isBlank(line)) {
      // A blank line only belongs to the quote when the quote resumes after it.
      let j = i + 1;
      while (j < lines.length && isBlank(lines[j])) j++;
      if (j < lines.length && BQ_RE.test(lines[j])) {
        for (let k = i; k < j; k++) inner.push('');
        i = j;
        continue;
      }
      break;
    }
    // Lazy continuation: plain text lines continue the quote's paragraph.
    if (startsNewBlock(line, lines[i + 1], ctx)) break;
    inner.push(line.slice(Math.min(3, indentOf(line))));
    i++;
  }
  blocks.push({ type: 'blockquote', blocks: parseBlocks(inner, ctx) });
  return i;
}

function parseList(lines, start, blocks, ctx) {
  const first = LIST_RE.exec(lines[start]);
  const ordered = isOrderedMarker(first[2]);
  const bullet = ordered ? first[2][first[2].length - 1] : first[2];
  const startNumber = ordered ? parseInt(first[2], 10) || 1 : 1;
  const listIndent = first[1].length;

  const items = [];
  let loose = false;
  let i = start;

  while (i < lines.length) {
    const lm = LIST_RE.exec(lines[i]);
    if (!lm) break;
    if (lm[1].length > listIndent) break;
    if (!sameMarkerType(lm[2], ordered, bullet)) break;

    // Content column of the item (CommonMark: 1-4 spaces after the marker).
    const markerWidth = lm[2].length;
    const spaces = lm[3].length;
    let contentIndent;
    let firstContent;
    if (spaces === 0) {
      contentIndent = lm[1].length + markerWidth + 1;
      firstContent = '';
    } else if (spaces <= 4) {
      contentIndent = lm[1].length + markerWidth + spaces;
      firstContent = lm[4];
    } else {
      contentIndent = lm[1].length + markerWidth + 1;
      firstContent = ' '.repeat(spaces - 1) + lm[4];
    }

    const itemLines = firstContent === '' ? [] : [firstContent];
    let sawBlank = false;
    let internalBlank = false;
    i++;

    while (i < lines.length) {
      const line = lines[i];
      if (isBlank(line)) {
        itemLines.push('');
        sawBlank = true;
        i++;
        continue;
      }
      const indent = indentOf(line);
      if (LIST_RE.test(line) && indent <= listIndent) break; // sibling item
      if (indent >= contentIndent) {
        if (sawBlank) internalBlank = true;
        itemLines.push(line.slice(contentIndent));
        sawBlank = false;
        i++;
        continue;
      }
      if (sawBlank) break; // after a blank line content must be indented
      if (startsNewBlock(line, lines[i + 1], ctx)) break;
      itemLines.push(line.slice(Math.min(3, indent))); // lazy continuation
      i++;
    }

    let trailingBlank = false;
    while (itemLines.length > 0 && isBlank(itemLines[itemLines.length - 1])) {
      itemLines.pop();
      trailingBlank = true;
    }
    if (internalBlank) loose = true;

    // GFM task list: `- [ ] text` / `- [x] text`.
    let taskMark = '';
    if (ctx.opts.gfm && itemLines.length > 0) {
      const tm = TASK_RE.exec(itemLines[0]);
      if (tm) {
        taskMark = tm[1] === ' ' ? '\u2610' : '\u2611';
        itemLines[0] = itemLines[0].slice(tm[0].length);
      }
    }

    let itemBlocks = parseBlocks(itemLines, ctx);
    if (
      itemBlocks.length === 1 &&
      itemBlocks[0].type === 'paragraph' &&
      itemBlocks[0].inlines.length === 0
    ) {
      itemBlocks = [];
    }
    if (taskMark && itemBlocks.length > 0 && itemBlocks[0].type === 'paragraph') {
      // Kept as a separate leading text node on purpose (see the spec).
      itemBlocks[0].inlines.unshift({ t: 'text', v: taskMark + ' ' });
    }
    items.push({ blocks: itemBlocks });

    if (trailingBlank) {
      const next = lines[i];
      if (next !== undefined && LIST_RE.test(next) && indentOf(next) <= listIndent) loose = true;
    }
  }

  blocks.push({ type: 'list', ordered, start: startNumber, tight: !loose, items });
  return i;
}

function parseHtmlBlock(lines, start, blocks, ctx) {
  const raw = [];
  let i = start;
  while (i < lines.length && !isBlank(lines[i])) {
    raw.push(lines[i]);
    i++;
  }
  const stripped = raw
    .join('\n')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();
  if (stripped) {
    pushParagraph(blocks, parseInline(stripped, ctx));
  }
  return i;
}

function parseParagraph(lines, start, blocks, ctx) {
  const buf = [];
  let i = start;

  while (i < lines.length) {
    const line = lines[i];
    if (isBlank(line)) break;

    if (buf.length > 0) {
      // Setext underline wins over a thematic break (checked before `---`).
      const sm = SETEXT_RE.exec(line);
      if (sm) {
        const level = sm[1][0] === '=' ? 1 : 2;
        blocks.push(makeHeading(buf.join('\n'), level, ctx));
        return i + 1;
      }
      if (startsNewBlock(line, lines[i + 1], ctx)) break;
    }
    buf.push(line.slice(Math.min(3, indentOf(line))));
    i++;
  }

  const content = buf.join('\n').replace(/[ \t]+$/, '');
  pushParagraph(blocks, parseInline(content, ctx));
  return i;
}

/** Emit a paragraph, or hoist a lone image to a block-level image. */
function pushParagraph(blocks, inlines) {
  if (inlines.length === 1 && inlines[0].t === 'image') {
    const img = inlines[0];
    const block = { type: 'image', src: img.src, alt: img.alt };
    if (img.title !== undefined) block.title = img.title;
    blocks.push(block);
    return;
  }
  blocks.push({ type: 'paragraph', inlines });
}

/* ------------------------------------------------------------------------- */
/* Inline scanner                                                             */
/* ------------------------------------------------------------------------- */

function isSpaceChar(ch) {
  return (
    ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f' || ch === '\u00a0'
  );
}

function isPunctChar(ch) {
  return PUNCT_RE.test(ch);
}

/**
 * Compute CommonMark left/right flanking rules for a delimiter run.
 * `before`/`after` are the characters adjacent to the run ('' at boundaries).
 */
function classifyDelim(ch, before, after) {
  const beforeWs = before === '' || isSpaceChar(before);
  const afterWs = after === '' || isSpaceChar(after);
  const beforePunct = before !== '' && !beforeWs && isPunctChar(before);
  const afterPunct = after !== '' && !afterWs && isPunctChar(after);
  const leftFlanking = !afterWs && (!afterPunct || beforeWs || beforePunct);
  const rightFlanking = !beforeWs && (!beforePunct || afterWs || afterPunct);
  if (ch === '_') {
    return {
      canOpen: leftFlanking && (!rightFlanking || beforePunct),
      canClose: rightFlanking && (!leftFlanking || afterPunct),
    };
  }
  return { canOpen: leftFlanking, canClose: rightFlanking };
}

/**
 * Index every backtick run by its length, once per inline text. This keeps
 * unterminated code spans linear instead of rescanning the tail of the text.
 * @returns {Map<number, number[]>}
 */
function indexBacktickRuns(text) {
  const map = new Map();
  const n = text.length;
  let k = 0;
  while (k < n) {
    const idx = text.indexOf('`', k);
    if (idx === -1) break;
    let run = 1;
    while (text[idx + run] === '`') run++;
    let list = map.get(run);
    if (!list) map.set(run, (list = []));
    list.push(idx);
    k = idx + run;
  }
  return map;
}

/** Index of the first backtick run of exactly `len` starting at/after `from`. */
function findBacktickClose(runs, from, len) {
  const list = runs.get(len);
  if (!list) return -1;
  let lo = 0;
  let hi = list.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (list[mid] < from) lo = mid + 1;
    else hi = mid;
  }
  return lo < list.length ? list[lo] : -1;
}

/**
 * One-pass map of `[` → matching `]`. Doing this up front keeps link parsing
 * linear even for pathological input such as thousands of unmatched brackets.
 */
function computeBracketMap(text, runs) {
  const map = new Map();
  const stack = [];
  let k = 0;
  const n = text.length;
  while (k < n) {
    const c = text[k];
    if (c === '\\') {
      k += 2;
      continue;
    }
    if (c === '`') {
      let run = 1;
      while (text[k + run] === '`') run++;
      const close = findBacktickClose(runs, k + run, run);
      if (close !== -1) {
        k = close + run;
        continue;
      }
      k += run;
      continue;
    }
    if (c === '[') stack.push(k);
    else if (c === ']' && stack.length > 0) map.set(stack.pop(), k);
    k++;
  }
  return map;
}

/**
 * Parse `(dest "title")` starting at the `(`. Returns null when malformed.
 */
function parseInlineDest(text, openParen) {
  let k = openParen + 1;
  const n = text.length;
  const skipWs = () => {
    while (k < n && (text[k] === ' ' || text[k] === '\t' || text[k] === '\n')) k++;
  };
  skipWs();
  if (k >= n) return null;

  let dest = '';
  if (text[k] === '<') {
    k++;
    while (k < n && text[k] !== '>') {
      if (text[k] === '\n') return null;
      if (text[k] === '\\' && k + 1 < n) {
        dest += text[k + 1];
        k += 2;
        continue;
      }
      dest += text[k];
      k++;
    }
    if (k >= n) return null;
    k++; // consume '>'
  } else {
    let depth = 0;
    const start = k;
    while (k < n) {
      const c = text[k];
      if (c === '\\' && k + 1 < n) {
        k += 2;
        continue;
      }
      if (c === '(') depth++;
      else if (c === ')') {
        if (depth === 0) break;
        depth--;
      } else if (c === ' ' || c === '\t' || c === '\n') break;
      k++;
    }
    dest = text.slice(start, k);
  }

  skipWs();
  let title;
  const q = text[k];
  if (q === '"' || q === "'" || (q === '(' && dest !== '')) {
    const closeCh = q === '(' ? ')' : q;
    let j = k + 1;
    let buf = '';
    while (j < n && text[j] !== closeCh) {
      if (text[j] === '\\' && j + 1 < n) {
        buf += text[j + 1];
        j += 2;
        continue;
      }
      buf += text[j];
      j++;
    }
    if (j >= n) return null;
    title = buf;
    k = j + 1;
    skipWs();
  }

  if (text[k] !== ')') return null;
  return { dest: unescapeText(dest), title, end: k + 1 };
}

/** Flatten inline nodes to their plain text (used for alt text / labels). */
function flattenText(nodes) {
  let out = '';
  for (const node of nodes) {
    switch (node.t) {
      case 'text':
      case 'code':
        out += node.v;
        break;
      case 'image':
        out += node.alt;
        break;
      case 'br':
        out += ' ';
        break;
      default:
        if (node.c) out += flattenText(node.c);
    }
  }
  return out;
}

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0',
  copy: '\u00a9', reg: '\u00ae', trade: '\u2122', deg: '\u00b0',
  plusmn: '\u00b1', sup2: '\u00b2', sup3: '\u00b3', micro: '\u00b5',
  para: '\u00b6', sect: '\u00a7', middot: '\u00b7', bull: '\u2022',
  hellip: '\u2026', mdash: '\u2014', ndash: '\u2013', lsquo: '\u2018',
  rsquo: '\u2019', ldquo: '\u201c', rdquo: '\u201d', laquo: '\u00ab',
  raquo: '\u00bb', times: '\u00d7', divide: '\u00f7', frac12: '\u00bd',
  frac14: '\u00bc', frac34: '\u00be', euro: '\u20ac', pound: '\u00a3',
  yen: '\u00a5', cent: '\u00a2', larr: '\u2190', rarr: '\u2192',
  uarr: '\u2191', darr: '\u2193', harr: '\u2194', ne: '\u2260',
  le: '\u2264', ge: '\u2265', asymp: '\u2248', infin: '\u221e',
  alpha: '\u03b1', beta: '\u03b2', gamma: '\u03b3', delta: '\u03b4',
  lambda: '\u03bb', mu: '\u03bc', pi: '\u03c0', sigma: '\u03c3',
  omega: '\u03c9', Delta: '\u0394', Omega: '\u03a9',
};

function decodeEntity(m) {
  if (m[1] !== undefined) {
    const code = parseInt(m[1], 10);
    return isValidCodePoint(code) ? String.fromCodePoint(code) : null;
  }
  if (m[2] !== undefined) {
    const code = parseInt(m[2], 16);
    return isValidCodePoint(code) ? String.fromCodePoint(code) : null;
  }
  const named = NAMED_ENTITIES[m[3]];
  return named === undefined ? null : named;
}

function isValidCodePoint(code) {
  return Number.isFinite(code) && code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff);
}

/** Trim trailing punctuation that GFM excludes from a bare autolink. */
function trimUrlTail(url) {
  let s = url;
  for (;;) {
    const last = s[s.length - 1];
    if (last === undefined) break;
    if ('.,;:!?\'"'.indexOf(last) !== -1) {
      s = s.slice(0, -1);
      continue;
    }
    if (last === ')' && (s.match(/\(/g)?.length ?? 0) < (s.match(/\)/g)?.length ?? 0)) {
      s = s.slice(0, -1);
      continue;
    }
    if (last === ']' && (s.match(/\[/g)?.length ?? 0) < (s.match(/\]/g)?.length ?? 0)) {
      s = s.slice(0, -1);
      continue;
    }
    break;
  }
  return s;
}

/**
 * Scan inline text into a flat list of atomic nodes and delimiter runs.
 */
function scanInline(text, ctx, depth = 0) {
  const items = [];
  const n = text.length;
  let i = 0;
  let buf = '';
  const runs = indexBacktickRuns(text);
  let bracketMap = null;
  const brackets = () => (bracketMap ?? (bracketMap = computeBracketMap(text, runs)));
  const allowLinks = depth < 24;

  const flush = () => {
    if (buf) {
      items.push({ kind: 'text', v: buf });
      buf = '';
    }
  };
  const pushNode = (node) => {
    flush();
    items.push({ kind: 'node', node });
  };

  while (i < n) {
    const c = text[i];

    // Backslash escapes and backslash hard breaks.
    if (c === '\\') {
      const next = text[i + 1];
      if (next === '\n') {
        pushNode({ t: 'br' });
        i += 2;
        continue;
      }
      if (next !== undefined && isPunctChar(next)) {
        buf += next;
        i += 2;
        continue;
      }
      buf += '\\';
      i++;
      continue;
    }

    // Newlines: two trailing spaces or a backslash (handled above) = hard break.
    if (c === '\n') {
      if (/ {2,}$/.test(buf)) {
        buf = buf.replace(/ +$/, '');
        pushNode({ t: 'br' });
      } else {
        buf = buf.replace(/[ \t]+$/, '') + '\n';
      }
      i++;
      while (i < n && (text[i] === ' ' || text[i] === '\t')) i++;
      continue;
    }

    // Code spans.
    if (c === '`') {
      let run = 1;
      while (text[i + run] === '`') run++;
      const close = findBacktickClose(runs, i + run, run);
      if (close === -1) {
        buf += '`'.repeat(run);
        i += run;
        continue;
      }
      let raw = text.slice(i + run, close).replace(/\n/g, ' ');
      if (raw.length >= 2 && raw[0] === ' ' && raw[raw.length - 1] === ' ' && raw.trim() !== '') {
        raw = raw.slice(1, -1);
      }
      pushNode({ t: 'code', v: raw });
      i = close + run;
      continue;
    }

    // Images and links.
    if (c === '!' && text[i + 1] === '[' && allowLinks) {
      const parsed = parseLinkOrImage(text, i, ctx, true, brackets(), depth);
      if (parsed) {
        pushNode(parsed.node);
        i = parsed.end;
        continue;
      }
      buf += '!';
      i++;
      continue;
    }
    if (c === '[' && allowLinks) {
      const parsed = parseLinkOrImage(text, i, ctx, false, brackets(), depth);
      if (parsed) {
        pushNode(parsed.node);
        i = parsed.end;
        continue;
      }
      buf += '[';
      i++;
      continue;
    }

    // Autolinks and raw HTML.
    if (c === '<') {
      AUTOLINK_RE.lastIndex = i;
      let m = AUTOLINK_RE.exec(text);
      if (m) {
        const href = m[1];
        pushNode({ t: 'link', href, c: [{ t: 'text', v: href }] });
        i += m[0].length;
        continue;
      }
      AUTOMAIL_RE.lastIndex = i;
      m = AUTOMAIL_RE.exec(text);
      if (m) {
        const addr = m[1];
        pushNode({ t: 'link', href: 'mailto:' + addr, c: [{ t: 'text', v: addr }] });
        i += m[0].length;
        continue;
      }
      HTML_COMMENT_RE.lastIndex = i;
      m = HTML_COMMENT_RE.exec(text);
      if (m) {
        if (!ctx.opts.stripHtml) buf += m[0];
        i += m[0].length;
        continue;
      }
      HTML_TAG_RE.lastIndex = i;
      m = HTML_TAG_RE.exec(text);
      if (m) {
        if (/^<br\s*\/?>$/i.test(m[0])) pushNode({ t: 'br' });
        else if (!ctx.opts.stripHtml) buf += m[0];
        i += m[0].length;
        continue;
      }
      buf += '<';
      i++;
      continue;
    }

    // Entities.
    if (c === '&') {
      ENTITY_RE.lastIndex = i;
      const m = ENTITY_RE.exec(text);
      if (m) {
        const decoded = decodeEntity(m);
        if (decoded !== null) {
          buf += decoded;
          i += m[0].length;
          continue;
        }
      }
      buf += '&';
      i++;
      continue;
    }

    // Emphasis / strong / strikethrough delimiter runs.
    if (c === '*' || c === '_' || (c === '~' && ctx.opts.gfm)) {
      let run = 1;
      while (text[i + run] === c) run++;
      const before = i > 0 ? text[i - 1] : '';
      const after = text[i + run] ?? '';
      const { canOpen, canClose } = classifyDelim(c, before, after);
      if (c === '~' && run !== 2) {
        buf += c.repeat(run);
        i += run;
        continue;
      }
      flush();
      items.push({ kind: 'delim', ch: c, count: run, orig: run, canOpen, canClose });
      i += run;
      continue;
    }

    // Bare autolinks (GFM extensions).
    if (ctx.opts.gfm && (c === 'h' || c === 'H' || c === 'f' || c === 'F' || c === 'w' || c === 'W')) {
      const prev = i > 0 ? text[i - 1] : '';
      const boundary = prev === '' || !/[\p{L}\p{N}_.-]/u.test(prev);
      let prefix = '';
      if (text.startsWith('https://', i)) prefix = 'https://';
      else if (text.startsWith('http://', i)) prefix = 'http://';
      else if (text.startsWith('ftp://', i)) prefix = 'ftp://';
      else if (text.startsWith('WWW.', i) || text.startsWith('www.', i)) prefix = 'www.';
      if (prefix && boundary) {
        URL_REST_RE.lastIndex = i;
        const m = URL_REST_RE.exec(text);
        if (m) {
          const trimmed = trimUrlTail(m[0]);
          if (trimmed.length > prefix.length) {
            const href = prefix === 'www.' ? 'http://' + trimmed : trimmed;
            pushNode({ t: 'link', href, c: [{ t: 'text', v: trimmed }] });
            i += trimmed.length;
            continue;
          }
        }
      }
    }

    buf += c;
    i++;
  }

  flush();
  return items;
}

/**
 * Try to read `[label](dest "title")`, `[label][ref]`, `[label][]`, `[label]`
 * (shortcut reference) or the image equivalent at `start`.
 */
function parseLinkOrImage(text, start, ctx, isImage, brackets, depth) {
  const open = isImage ? start + 1 : start; // index of '['
  const close = brackets.get(open);
  if (close === undefined) return null;

  const innerRaw = text.slice(open + 1, close);
  let end = close + 1;
  let href = null;
  let title;

  if (text[end] === '(') {
    const parsed = parseInlineDest(text, end);
    if (parsed) {
      href = parsed.dest;
      title = parsed.title;
      end = parsed.end;
    }
  }

  if (href === null && text[end] === '[') {
    const close2 = brackets.get(end);
    if (close2 !== undefined) {
      let label = text.slice(end + 1, close2);
      if (label.trim() === '') label = innerRaw;
      const ref = ctx.refs[normalizeLabel(label)];
      if (ref) {
        href = ref.href;
        title = ref.title;
        end = close2 + 1;
      }
    }
  }

  if (href === null && ctx.hasRefs) {
    // Shortcut reference: `[label]` where `label` is defined.
    if (innerRaw.length <= 999 && innerRaw[0] !== '^') {
      const ref = ctx.refs[normalizeLabel(innerRaw)];
      if (ref) {
        href = ref.href;
        title = ref.title;
      }
    }
  }

  if (href === null) return null;

  if (isImage) {
    // Alt text is a plain string on image nodes.
    const alt = flattenText(parseInline(innerRaw, ctx, depth + 1));
    const node = { t: 'image', src: href, alt };
    if (title !== undefined) node.title = title;
    return { node, end };
  }

  const node = { t: 'link', href, c: parseInline(innerRaw, ctx, depth + 1) };
  if (title !== undefined) node.title = title;
  return { node, end };
}

/* ------------------------------------------------------------------------- */
/* Emphasis resolution                                                        */
/* ------------------------------------------------------------------------- */

/** CommonMark "rule of three" guard against ambiguous intraword matches. */
function ruleOfThree(open, close) {
  if (!open.canClose && !close.canOpen) return false;
  if ((open.orig + close.orig) % 3 !== 0) return false;
  return open.orig % 3 !== 0 || close.orig % 3 !== 0;
}

/**
 * Resolve delimiter runs into emphasis pairs. Returns match records; the
 * remaining `count` on each delimiter is the literal text that stays behind.
 */
function matchEmphasis(items) {
  const pairs = [];
  const stack = []; // indices of unmatched opener candidates
  let seq = 0;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.kind !== 'delim') continue;

    if (item.canClose) {
      while (item.count > 0) {
        let found = -1;
        for (let k = stack.length - 1; k >= 0; k--) {
          const open = items[stack[k]];
          if (open.ch !== item.ch || !open.canOpen || open.count === 0) continue;
          if (ruleOfThree(open, item)) continue;
          found = k;
          break;
        }
        if (found === -1) break;
        const open = items[stack[found]];
        const use = open.count >= 2 && item.count >= 2 ? 2 : 1;
        open.count -= use;
        item.count -= use;
        let kind = use === 2 ? 'strong' : 'em';
        if (item.ch === '~') kind = 'strike';
        pairs.push({ open: stack[found], close: i, kind, seq: seq++ });
        // Anything opened after this opener now sits inside the new node.
        stack.length = open.count === 0 ? found : found + 1;
      }
    }

    if (item.canOpen && item.count > 0) stack.push(i);
  }

  return pairs;
}

/** Build the inline node tree from the flat item list plus emphasis pairs. */
function buildInlineTree(items, pairs) {
  const root = [];
  if (pairs.length === 0) {
    for (const item of items) {
      if (item.kind === 'node') root.push(item.node);
      else if (item.kind === 'text') {
        if (item.v) root.push({ t: 'text', v: item.v });
      } else if (item.count > 0) {
        root.push({ t: 'text', v: item.ch.repeat(item.count) });
      }
    }
    return mergeText(root);
  }

  const byOpen = new Map();
  const byClose = new Map();
  for (const pair of pairs) {
    let openList = byOpen.get(pair.open);
    if (!openList) byOpen.set(pair.open, (openList = []));
    openList.push(pair);
    let closeList = byClose.get(pair.close);
    if (!closeList) byClose.set(pair.close, (closeList = []));
    closeList.push(pair);
  }
  // Outer wrappers are pushed first: further closes, and later-created pairs.
  for (const list of byOpen.values()) list.sort((a, b) => b.close - a.close || b.seq - a.seq);
  for (const list of byClose.values()) list.sort((a, b) => a.seq - b.seq);

  const stack = [{ kind: null, children: root }];
  const current = () => stack[stack.length - 1].children;

  for (let i = 0; i < items.length; i++) {
    const closes = byClose.get(i);
    if (closes) {
      for (let k = 0; k < closes.length; k++) {
        if (stack.length === 1) break; // defensive against malformed pair sets
        const frame = stack.pop();
        current().push({ t: frame.kind, c: frame.children });
      }
    }

    const item = items[i];
    if (item.kind === 'node') {
      current().push(item.node);
    } else if (item.kind === 'text') {
      if (item.v) current().push({ t: 'text', v: item.v });
    } else {
      if (item.count > 0) current().push({ t: 'text', v: item.ch.repeat(item.count) });
      const opens = byOpen.get(i);
      if (opens) {
        for (let k = 0; k < opens.length; k++) {
          stack.push({ kind: opens[k].kind, children: [] });
        }
      }
    }
  }

  // Unbalanced leftovers (should not happen) are flushed into the root.
  while (stack.length > 1) {
    const frame = stack.pop();
    current().push({ t: frame.kind, c: frame.children });
  }
  return mergeText(root);
}

/** Merge adjacent text nodes and drop empty ones, recursively. */
function mergeText(nodes) {
  const out = [];
  for (const node of nodes) {
    if (node.t !== 'text' && node.c) node.c = mergeText(node.c);
    if (node.t === 'text') {
      if (!node.v) continue;
      const prev = out[out.length - 1];
      if (prev && prev.t === 'text') {
        prev.v += node.v;
        continue;
      }
    }
    out.push(node);
  }
  return out;
}

/* ------------------------------------------------------------------------- */
/* Inline entry point                                                         */
/* ------------------------------------------------------------------------- */

function parseInline(text, ctx, depth = 0) {
  if (!text) return [];
  const items = scanInline(text, ctx, depth);
  if (items.length === 0) return [];
  const pairs = matchEmphasis(items);
  return buildInlineTree(items, pairs);
}
