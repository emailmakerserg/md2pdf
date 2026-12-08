// Font set for the renderer: the faces a document is typeset with.
//
// Defaults are PT Sans (four faces) + PT Mono, both under the SIL Open Font License,
// vendored in assets/fonts so a deployment needs nothing but Node. Symbols that PT Sans
// lacks (arrows, checkboxes, maths) fall back to Noto Sans Symbols. Point MD2PDF_FONT_DIR
// at another directory with the same file names to re-theme a deployment.

import { readFileSync, existsSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { FontBook } from './pdf.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_FONT_DIR = path.resolve(HERE, '..', 'assets', 'fonts');

/** Every face we know how to load, in the order the fallback ladder tries them. */
const FACES = [
  { key: 'sans', file: 'PT-Sans-Regular.ttf', label: 'PTSans', priority: 10 },
  { key: 'sans-bold', file: 'PT-Sans-Bold.ttf', label: 'PTSans-Bold', priority: 11 },
  { key: 'sans-italic', file: 'PT-Sans-Italic.ttf', label: 'PTSans-Italic', priority: 12 },
  { key: 'sans-bolditalic', file: 'PT-Sans-BoldItalic.ttf', label: 'PTSans-BoldItalic', priority: 13 },
  { key: 'mono', file: 'PT-Mono-Regular.ttf', label: 'PTMono', priority: 20 },
  { key: 'symbols', file: 'NotoSansSymbols-Regular.ttf', label: 'NotoSansSymbols', priority: 60 },
  { key: 'symbols2', file: 'NotoSansSymbols2-Regular.ttf', label: 'NotoSansSymbols2', priority: 61 },
  { key: 'text-alt', file: 'NotoSans-Regular.ttf', label: 'NotoSans', priority: 62 },
];

/**
 * Build a FontBook from a directory of TTFs. Faces whose file is absent are skipped,
 * so a stripped-down deployment (sans + mono only) still works.
 */
export function loadFontBook({ dir = process.env.MD2PDF_FONT_DIR || DEFAULT_FONT_DIR } = {}) {
  const book = new FontBook();
  const available = new Set(
    existsSync(dir) ? readdirSync(dir).filter(f => f.toLowerCase().endsWith('.ttf')) : [],
  );
  for (const face of FACES) {
    if (!available.has(face.file)) continue;
    const data = readFileSync(path.join(dir, face.file));
    const style = face.key.startsWith('mono')
      ? { weight: face.key.endsWith('bold') ? 700 : 400, italic: false, mono: true }
      : { weight: face.key.includes('bold') ? 700 : 400, italic: face.key.includes('italic'), mono: false };
    book.register(face.key, data, { label: face.label, style, priority: face.priority });
  }
  if (!book.has('sans')) {
    throw new Error(`No fonts found in ${dir}. At least PT-Sans-Regular.ttf is required.`);
  }
  return book;
}

/** Map a requested text style onto a registered face key. */
export function faceKey({ bold = false, italic = false, mono = false } = {}) {
  if (mono) return 'mono';
  if (bold && italic) return 'sans-bolditalic';
  if (bold) return 'sans-bold';
  if (italic) return 'sans-italic';
  return 'sans';
}

/** Human-readable description of the font set, for /api/health and the CLI. */
export function describeFontBook(book) {
  return [...book.faces.values()].map(f => ({
    key: f.key,
    label: f.label,
    glyphs: f.font.numGlyphs,
    weight: f.style.weight,
    italic: f.style.italic,
  }));
}
