<h1 align="center">md2pdf</h1>

<p align="center">
  Markdown → PDF converter &amp; HTTP service with <strong>zero dependencies</strong>: no <code>npm install</code>, no headless browser, no external services. Just Node.js 20+.
</p>

![md2pdf web UI](docs/ui.png)
<p align="center"><sub>Built-in web UI: drop a <code>.md</code> file or paste text, pick a page size, and preview or download the PDF</sub></p>

![Rendered A4 PDF sample](docs/example-a4.png)
<p align="center"><sub>Sample A4 output built from <code>examples/example.md</code> — tables, inline code, lists, blockquotes, and embedded TrueType font subsets</sub></p>

```bash
node bin/md2pdf.mjs "document.md"          # file.md → file.pdf
node bin/md2pdf.mjs                        # help
npm start                                  # HTTP service at http://127.0.0.1:8080
```

Instead of launching a headless browser to print HTML, `md2pdf` ships with its own
layout engine and PDF 1.7 generator. Conversion works anywhere Node.js 20+ runs — in a
minimal container, on a headless VPS, or in CI — with zero network calls.

## Features

- **GitHub-flavored Markdown:** headings, nested/ordered/task lists, tables with alignment
  and repeating headers across page breaks, fenced & indented code blocks, blockquotes,
  horizontal rules, links, images, `**bold**`, `*italic*`, `~~strikethrough~~`, inline
  `code`, and reference links.
- **Full Unicode & Cyrillic support:** PT Sans / PT Mono and Noto Sans Symbols TrueType
  fonts are bundled and subsetted per document — files stay compact while text remains
  searchable and copyable.
- **Document typography:** A4 / A5 / A3 / Letter / Legal, compact phone-column mode, and
  large-print A4 mode; repeating table headers on page breaks, multi-page code blocks, PDF
  outline bookmarks from headings, optional page numbers, and clickable link annotations.
- **Three usage modes:** CLI, HTTP service with built-in web UI, and ESM library
  (`import { createConverter }`).
- **Built-in observability:** per-request access logs, `GET /api/stats`, Prometheus
  `/metrics`, an optional public footer counter, and optional analytics.

## Installation

No installation step beyond Node.js 20+:

```bash
git clone <repository-url> md2pdf
cd md2pdf
node bin/md2pdf.mjs --version
```

`npm install` is not required — `package.json` has zero dependencies.

## CLI

```bash
node bin/md2pdf.mjs <file.md> [output.pdf] [options]
```

| Option | Description |
| --- | --- |
| `-o, --output <file>` | Output PDF path (defaults to next to the input file) |
| `--title <text>` | PDF document title |
| `--author <text>` | PDF document author |
| `--page <size>` | `A4` (default), `A5`, `A3`, `Letter`, `Legal`, `large` |
| `--large` | Full-width A4 with larger type (15.2 pt instead of 10.5 pt) |
| `--font-scale <n>` | Font scale multiplier on top of page size, `0.6`–`2.5` |
| `--margin <mm>` | Margins: a single number or `"18 15 18 15"` (top right bottom left) |
| `--page-numbers` | Render page numbers at the bottom |
| `--no-outline` | Disable heading bookmarks |
| `--open` | Open the generated PDF after conversion |
| `--stdin` | Read Markdown from stdin (`md2pdf --stdin < in.md > out.pdf`) |
| `--serve` | Start the HTTP service |

**Compact (phone) view** — narrow single-column page:

```bash
node bin/md2pdf.mjs article.md --compact                 # 390 × 844 px
node bin/md2pdf.mjs article.md --compact=360             # custom width, 300–500 px
node bin/md2pdf.mjs article.md --compact --height=4000   # tall single-column strip
```

**Large print** — full-width A4 with larger text for comfortable reading:

```bash
node bin/md2pdf.mjs article.md --large                   # A4 + 1.45× font scale
node bin/md2pdf.mjs article.md --large --font-scale=1.6
node bin/md2pdf.mjs article.md --page=A5 --font-scale=1.3
```

The same modes are available via the HTTP API (`pageSize: "large"` or `fontScale: 1.6`)
and in the web UI.

Exit codes: `0` success, `1` invalid arguments / I/O error, `2` conversion error.

## HTTP Service

```bash
npm start                                        # 127.0.0.1:8080
node bin/md2pdf.mjs --serve --port=8080 --host=0.0.0.0
```

Environment variables:

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` / `HOST` | `8080` / `127.0.0.1` | Bind address (`--port`/`--host` take precedence) |
| `MD2PDF_API_TOKEN` | — | When set, `POST /api/pdf` requires `Authorization: Bearer <token>` or `X-Api-Key` |
| `MD2PDF_FONT_DIR` | `assets/fonts` | Directory containing TrueType fonts (see Fonts) |
| `MD2PDF_LOG_FILE` | `./data/usage.jsonl` | JSONL statistics file (`off` disables disk persistence; totals restore on startup) |
| `MD2PDF_ACCESS_LOG` | `1` | `0` disables per-request stdout logging |
| `MD2PDF_STATS_TOKEN` | — | Token for `/api/stats` and `/metrics` (otherwise loopback-only) |
| `MD2PDF_COUNTER` | `1` | `0` hides the public counter in the web UI footer |
| `MD2PDF_METRIKA_ID` | — | Optional Yandex Metrika counter ID for the web UI |
| `MD2PDF_STATS_SALT` | random | Salt for hashing client IPs (set a fixed value for stable `visitor` IDs) |

Open `http://127.0.0.1:8080` for the built-in web UI: drag and drop a `.md` file or paste
Markdown, choose a page size, build, preview, and download the PDF. The page makes zero
third-party requests (strict `default-src 'none'` CSP).

### API

`POST /api/pdf` → `application/pdf`. Accepts two request formats:

**1. Raw Markdown** — shortest path for scripts and CI (options in query string):

```bash
curl -sS -X POST "http://127.0.0.1:8080/api/pdf?page=compact&numbers=1" \
  -H 'Content-Type: text/markdown; charset=utf-8' \
  --data-binary @document.md -o document.pdf
```

**2. JSON** — when you want structured metadata and options:

```bash
curl -sS http://127.0.0.1:8080/api/pdf \
  -H 'Content-Type: application/json' \
  -d '{"markdown":"# Hello\n\nBody text","filename":"hello","options":{"pageNumbers":true}}' \
  -o hello.pdf
```

A zero-dependency CLI client for the API is included at `examples/api-client.mjs`:

```bash
node examples/api-client.mjs document.md --compact --numbers --out=document.pdf
```

Query parameters (for raw Markdown requests):

| Parameter | Description |
| --- | --- |
| `page` | `A4` (default), `A5`, `A3`, `Letter`, `Legal`, `compact`, `large` |
| `font-scale` | Font scale `0.6`–`2.5` (`large` = A4 + `1.45`) |
| `width` / `height` | Compact page dimensions in px: `300`–`500` / `400`–`4000` |
| `numbers=1` | Enable page numbers |
| `outline=0` | Disable heading bookmarks |
| `title`, `author`, `filename` | PDF metadata and download filename |

JSON body fields:

| Field | Type | Description |
| --- | --- | --- |
| `markdown` | `string` (required) | Source Markdown text |
| `filename` | `string` | Filename for `Content-Disposition` |
| `options.pageSize` | `"A4" \| "A5" \| "A3" \| "Letter" \| "Legal" \| "compact" \| "large"` | Page size |
| `options.fontScale` | `number` (`0.6`–`2.5`) | Font scale multiplier |
| `options.mobileWidth` / `mobileHeight` | `number` | `300`–`500` / `400`–`4000` (for compact/mobile) |
| `options.title`, `author` | `string` | PDF metadata |
| `options.pageNumbers` | `boolean` | Enable page numbers |
| `options.outline` | `boolean` | Heading bookmarks (default `true`) |
| `options.margin` | `number \| {top,right,bottom,left}` | Margins in pt, `0`–`200` |

Status codes: `200` PDF, `400` invalid JSON or options, `401` missing/invalid token,
`413` body exceeds 2 MB, `429` rate limit or concurrency limit reached, `500` render error.

`GET /api/health` → `{"ok":true,"version":"1.0.0","fonts":[...],"limits":{...}}`.

**Deliberate limits:** 2 MB max payload (~900 pages; 1M chars renders in ~3 s), 2
concurrent renders, 30 requests/minute per IP. Rendering is synchronous and CPU-bound, so
under load the service returns `429` immediately rather than building an unbounded queue.

## Observability & Metrics

### 1. Access Log (always on by default)

One line per request to stdout (`docker logs`, `journalctl -u md2pdf`):

```
2026-11-21T17:11:28.948Z POST /api/pdf 200 4p 80ms 87.9KB v=f967f8f41c48
2026-11-21T17:11:29.063Z GET  / 200 1ms 11.6KB v=f967f8f41c48
```

`4p` = pages in PDF, `80ms` = render time, `v=` = salted hash of the client IP (raw IPs
are never stored). Disable with `MD2PDF_ACCESS_LOG=0`.

Totals persist across restarts in `./data/usage.jsonl` (`MD2PDF_LOG_FILE=off` to disable).
Public aggregate totals are exposed at `GET /api/counter` and displayed in the page footer
(disable with `MD2PDF_COUNTER=0`).

### 2. Operator Summary: `GET /api/stats`

```bash
curl -sS http://127.0.0.1:8080/api/stats -H "Authorization: Bearer $MD2PDF_STATS_TOKEN"
```

### 3. Prometheus: `GET /metrics`

Plain-text Prometheus exposition format with zero dependencies:

```
md2pdf_requests_total 6
md2pdf_pdfs_total 2
md2pdf_pages_total 8
md2pdf_bytes_total 193177
md2pdf_render_seconds_sum 0.153
md2pdf_render_seconds_count 2
md2pdf_unique_visitors 1
md2pdf_uptime_seconds 11
```

## Library Usage

```js
import fs from 'node:fs'
import { createConverter } from './src/convert.mjs'

const converter = createConverter()          // fonts are loaded once
const pdf = converter.convert('# Report\n\nBody text', {
  pageSize: 'A4',
  pageNumbers: true,
  title: 'Report',
})
fs.writeFileSync('report.pdf', pdf)
```

## Architecture

```
Markdown ──► src/markdown.mjs ──► AST ──► src/layout.mjs ──► pages + draw ops
                                            │
                                            ├── src/fonts.mjs   (font book & fallbacks)
                                            ├── src/ttf.mjs     (TTF metrics & subsetting)
                                            └── src/pdf.mjs     (PDF 1.7 writer)
```

| Module | Responsibility |
| --- | --- |
| `src/markdown.mjs` | Zero-dependency GFM → document AST parser (block and inline nodes) |
| `src/layout.mjs` | Line wrapping, tables, lists, blockquotes, pagination, bookmarks |
| `src/ttf.mjs` | TrueType reader (`cmap`, `hmtx`, `glyf`) and per-document glyph subsetting |
| `src/pdf.mjs` | PDF 1.7 serializer: objects, xref, Type0/Identity-H, ToUnicode, JPEG/PNG, links |
| `src/fonts.mjs` | Style mapping and symbol fallback selection |
| `src/convert.mjs` | Public facade: Markdown → `Buffer` |
| `src/server.mjs` | HTTP server: limits, auth, rate limiting, endpoints |
| `src/stats.mjs` | Counters, JSONL persistence, `/api/stats`, and Prometheus `/metrics` |
| `src/ui.mjs` | Self-contained HTML web UI |

## Fonts

`assets/fonts` bundles PT Sans, PT Mono, and Noto Sans Symbols under the SIL Open Font
License 1.1 (`assets/fonts/OFL.txt`). Only the glyphs used in each document are embedded
in the resulting PDF (`src/ttf.mjs`), keeping a 16-page PDF around ~190 KB.

To use custom TrueType fonts, point `MD2PDF_FONT_DIR` at a directory containing
`PT-Sans-Regular.ttf`, `PT-Sans-Bold.ttf`, `PT-Sans-Italic.ttf`,
`PT-Sans-BoldItalic.ttf`, and `PT-Mono-Regular.ttf`.

## Limitations

- **No hyphenation** — lines are left-aligned (like GitHub).
- **No remote images:** `data:` URLs and local files (CLI only) are supported; `http(s)://`
  URLs are intentionally blocked to prevent SSRF.
- **PNG and JPEG only** — SVG/GIF/WebP fall back to alt text.
- **Raw HTML blocks** are flattened to text and never executed.
- **No custom headers/footers** beyond page numbers.

## Tests

```bash
npm test        # node --test: 92 tests
```

Covers the Markdown parser (38), layout/pagination/compact/large modes (19), PDF structure
— xref, font subsetting, ToUnicode, images (6), HTTP service (15), and stats/metrics (14).

## Deployment

See [docs/DEPLOY.md](docs/DEPLOY.md) for a complete VPS deployment guide (systemd,
nginx/Caddy, TLS, updates, and backups).

Docker (`node:22-alpine`, zero external deps):

```bash
docker build -t md2pdf .
docker run -d --name md2pdf -p 8080:8080 -e HOST=0.0.0.0 \
  -e MD2PDF_STATS_TOKEN=secret -v md2pdf-data:/data md2pdf
```

## License

Code: MIT (`LICENSE`). Bundled fonts: SIL Open Font License 1.1 (`assets/fonts/OFL.txt`).
The fonts (PT Sans, PT Mono, Noto Sans, Noto Sans Symbols, Noto Sans Symbols 2) are
redistributed with this project and embedded, in subset form, into the PDFs it produces.
The license allows embedding and redistribution; the fonts may not be sold on their own.
