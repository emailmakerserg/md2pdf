#!/usr/bin/env node
// md2pdf — Markdown → PDF without a browser, without npm dependencies.
//
//   md2pdf <file.md> [output.pdf] [--open]
//   md2pdf <file.md> --mobile [--width=390] [--height=844]
//   md2pdf --stdin < in.md > out.pdf
//   md2pdf --serve [--port=8080] [--host=0.0.0.0]
//
// Exit codes: 0 ok, 1 usage/IO error, 2 conversion error.

import { readFileSync, writeFileSync, existsSync, statSync } from 'node:fs'
import { spawn } from 'node:child_process'
import path from 'node:path'
import { createConverter } from '../src/convert.mjs'
import { PAGE_SIZES } from '../src/layout.mjs'
import { startServer } from '../src/server.mjs'

const HELP = `md2pdf — convert Markdown to PDF

Usage:
  md2pdf <file.md> [output.pdf] [options]

Options:
  -o, --output <file>   where to save the PDF (defaults to next to the input file)
      --title <text>    PDF title (defaults to the filename)
      --author <text>   document author
      --page <size>     A4 | A3 | A5 | Letter | Legal | large (A4 with large print)
      --large           full-width A4 with larger font size for comfortable reading
      --font-scale <n>  font scale on top of page size, 0.6–2.5 (--large = 1.45)
      --margin <mm>     margins, a single number or "18 15 18 15" (top right bottom left)
      --page-numbers    show page numbers at the bottom
      --no-outline      do not generate heading bookmarks
      --open            open the generated PDF when done
      --stdin           read Markdown from standard input
      --serve           start the HTTP service instead of converting

Compact / mobile view (narrow single-column page):
  --mobile, --compact  390 px
  --compact=360        custom width, 300–500 px
  --width=390 --height=844

Examples:
  md2pdf "proposal.md"
  md2pdf report.md report.pdf --page-numbers --open
  md2pdf --serve --port=8080
`;

function parseArgs(argv) {
  const args = { positional: [], flags: new Set(), values: new Map() };
  const takesValue = new Set(['output', 'o', 'title', 'author', 'page', 'margin', 'port', 'host', 'width', 'height', 'theme']);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--') && arg !== '-o') {
      args.positional.push(arg);
      continue;
    }
    if (arg === '-o') {
      args.values.set('output', argv[++i]);
      continue;
    }
    const eq = arg.indexOf('=');
    const name = (eq === -1 ? arg.slice(2) : arg.slice(2, eq));
    if (eq !== -1) {
      args.values.set(name, arg.slice(eq + 1));
      args.flags.add(name);
    } else if (takesValue.has(name)) {
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        args.values.set(name, next);
        i++;
      } else {
        args.flags.add(name);
      }
    } else {
      args.flags.add(name);
    }
  }
  return args;
}

function openFile(file) {
  const cmd = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const cmdArgs = process.platform === 'win32' ? ['/c', 'start', '', file] : [file];
  try {
    spawn(cmd, cmdArgs, { detached: true, stdio: 'ignore', windowsHide: true }).unref();
  } catch {
    // Opening the result is a convenience; failing to do so is not an error.
  }
}

function marginFrom(value) {
  if (!value) return undefined;
  const parts = String(value).split(/[\s,]+/).filter(Boolean).map(Number).filter(n => Number.isFinite(n));
  if (!parts.length) return undefined;
  const mm = n => (n * 72) / 25.4;
  if (parts.length === 1) return { top: mm(parts[0]), right: mm(parts[0]), bottom: mm(parts[0]), left: mm(parts[0]) };
  if (parts.length === 2) return { top: mm(parts[0]), bottom: mm(parts[0]), left: mm(parts[1]), right: mm(parts[1]) };
  if (parts.length === 4) return { top: mm(parts[0]), right: mm(parts[1]), bottom: mm(parts[2]), left: mm(parts[3]) };
  return undefined;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.flags.has('help') || args.flags.has('h')) {
    process.stdout.write(HELP);
    return 0;
  }
  if (args.flags.has('version') || args.flags.has('v')) {
    // Tolerate a BOM: some editors and Windows tooling add one to package.json.
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8').replace(/^\uFEFF/, '');
    const pkg = JSON.parse(raw);
    process.stdout.write(`md2pdf ${pkg.version}\n`);
    return 0;
  }

  if (args.flags.has('serve')) {
    const port = Number(args.values.get('port') ?? process.env.PORT ?? 8080);
    const host = args.values.get('host') ?? process.env.HOST ?? '127.0.0.1';
    const server = await startServer({ port, host });
    // Keep the process alive until asked to stop; the server alone holds the loop open,
    // but resolving here would let main() exit the process.
    await new Promise(resolve => {
      const stop = () => resolve();
      process.once('SIGINT', stop);
      process.once('SIGTERM', stop);
    });
    await new Promise(resolve => server.close(resolve));
    return 0;
  }

  const mobile = args.flags.has('mobile') || args.flags.has('compact');
  const width = args.values.get('width') ?? args.values.get('mobile') ?? args.values.get('compact');
  const height = args.values.get('height');
  const fromStdin = args.flags.has('stdin');
  const input = fromStdin ? null : args.positional[0];
  const output = args.values.get('output') ?? (fromStdin ? null : args.positional[1]);

  if (!input && !fromStdin) {
    process.stderr.write(HELP);
    return 1;
  }

  let markdown;
  let baseDir;
  if (fromStdin) {
    markdown = readFileSync(0, 'utf8');
  } else {
    const inputPath = path.resolve(input);
    if (!existsSync(inputPath) || !statSync(inputPath).isFile()) {
      process.stderr.write(`File not found: ${input}\n`);
      return 1;
    }
    markdown = readFileSync(inputPath, 'utf8');
    baseDir = path.dirname(inputPath);
  }

  let pageSize = args.values.get('page') ?? 'A4';
  if (mobile) pageSize = 'mobile';
  if (args.flags.has('large')) pageSize = 'large';
  const known = pageSize === 'mobile' || pageSize === 'compact' || pageSize === 'large' || PAGE_SIZES[pageSize];
  if (!known) {
    process.stderr.write(`Unknown page size: ${pageSize}\n`);
    return 1;
  }

  const fontScale = args.values.get('font-scale') ?? args.values.get('fontScale');
  if (fontScale !== undefined) {
    const scale = Number(fontScale);
    if (!Number.isFinite(scale) || scale < 0.6 || scale > 2.5) {
      process.stderr.write('--font-scale: number between 0.6 and 2.5\n');
      return 1;
    }
  }

  const converter = createConverter({});
  const title = args.values.get('title') ?? (input ? path.basename(input, path.extname(input)) : 'Document');
  let pdf;
  try {
    pdf = converter.convert(markdown, {
      pageSize,
      fontScale: fontScale === undefined ? undefined : Number(fontScale),
      mobileWidth: width && mobile ? Number(width) : undefined,
      mobileHeight: height ? Number(height) : undefined,
      title,
      author: args.values.get('author'),
      margin: marginFrom(args.values.get('margin')),
      pageNumbers: args.flags.has('page-numbers'),
      outline: !args.flags.has('no-outline'),
      allowLocalImages: true,
      baseDir,
    });
  } catch (error) {
    process.stderr.write(`Conversion error: ${error.message}\n`);
    if (process.env.MD2PDF_DEBUG) process.stderr.write(`${error.stack}\n`);
    return 2;
  }

  if (fromStdin && !output && !args.flags.has('open')) {
    process.stdout.write(pdf);
    return 0;
  }

  const outPath = path.resolve(output ?? (input ? input.replace(/\.(md|markdown|txt)$/i, '') + '.pdf' : 'out.pdf'));
  writeFileSync(outPath, pdf);
  const size = (pdf.length / 1024).toFixed(1);
  process.stderr.write(`Done: ${outPath} (${size} KB)\n`);
  if (args.flags.has('open')) openFile(outPath);
  return 0;
}

main().then(
  code => process.exit(code),
  error => {
    process.stderr.write(`Unexpected error: ${error?.stack ?? error}\n`);
    process.exit(2);
  },
);
