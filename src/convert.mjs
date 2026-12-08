// Public conversion API: Markdown in, PDF bytes out.
//
// Font parsing is the expensive part of a cold start, so a converter instance keeps the
// FontBook and is meant to be reused for the lifetime of a process.

import { readFileSync, existsSync } from 'node:fs'
import path from 'node:path'
import { parseMarkdown } from './markdown.mjs'
import { renderDocument } from './layout.mjs'
import { loadFontBook, describeFontBook } from './fonts.mjs'

const IMAGE_MIME = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.gif', 'image/gif'],
]);

/** A resolver that only reads images inside `baseDir` and refuses anything else. */
function localImageResolver(baseDir) {
  return src => {
    if (!src || /^[a-z]+:/i.test(src)) return null;
    let decoded;
    try {
      decoded = decodeURIComponent(src.replace(/[?#].*$/, ''));
    } catch {
      return null;
    }
    if (!decoded || decoded.startsWith('/') || /^[A-Za-z]:/.test(decoded)) return null;
    const full = path.resolve(baseDir, decoded);
    const rel = path.relative(baseDir, full);
    if (rel.startsWith('..') || path.isAbsolute(rel)) return null;
    if (!existsSync(full)) return null;
    const mime = IMAGE_MIME.get(path.extname(full).toLowerCase());
    if (!mime) return null;
    try {
      return { bytes: readFileSync(full), mime };
    } catch {
      return null;
    }
  };
}

/**
 * @param {object} [options]
 *   fontDir   directory with the TTF files (default: bundled assets/fonts)
 *   fontBook  reuse an already-loaded FontBook
 */
export function createConverter(options = {}) {
  const fonts = options.fontBook ?? loadFontBook({ dir: options.fontDir });
  return {
    fonts,

    /**
     * @param {string} markdown
     * @param {object} [opts]
     *   pageSize   'A4' | 'A3' | 'A5' | 'Letter' | 'Legal' | 'mobile' | {width,height,margin}
     *   mobileWidth, mobileHeight  page size in CSS px when pageSize === 'mobile'
     *   title, author, subject, keywords
     *   pageNumbers  draw "N / M" in the footer
     *   outline      build PDF bookmarks from headings (default true)
     *   margin       {top,right,bottom,left} in points
     *   theme        colour/size overrides
     *   baseDir      directory used to resolve relative image paths (CLI only)
     *   allowLocalImages  when true, relative image paths are read from disk
     * @returns {Buffer}
     */
    convert(markdown, opts = {}) {
      return this.convertWithInfo(markdown, opts).pdf;
    },

    /**
     * Same as convert(), plus the page count — the server reports pages rendered.
     * @returns {{pdf: Buffer, pages: number}}
     */
    convertWithInfo(markdown, opts = {}) {
      if (typeof markdown !== 'string') throw new TypeError('convert: markdown must be a string');
      const ast = parseMarkdown(markdown, { gfm: true });
      const imageResolver = opts.allowLocalImages && opts.baseDir
        ? localImageResolver(opts.baseDir)
        : () => null;
      const pdf = renderDocument(ast, {
        fonts,
        pageSize: opts.pageSize ?? 'A4',
        fontScale: opts.fontScale,
        mobileWidth: opts.mobileWidth,
        mobileHeight: opts.mobileHeight,
        margin: opts.margin,
        title: opts.title,
        author: opts.author,
        subject: opts.subject,
        keywords: opts.keywords,
        pageNumbers: opts.pageNumbers ?? false,
        outline: opts.outline ?? true,
        theme: opts.theme,
        imageResolver: opts.imageResolver ?? imageResolver,
      });
      return { pdf: Buffer.from(pdf.output()), pages: pdf.pages.length };
    },

    /** Parsed document, for tooling and tests. */
    parse(markdown) {
      return parseMarkdown(markdown, { gfm: true });
    },

    describe() {
      return {
        fonts: describeFontBook(fonts),
        version: options.version ?? null,
      };
    },
  };
}
