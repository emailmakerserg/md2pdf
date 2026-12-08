# Markdown → Document AST: contract

`src/markdown.mjs` turns Markdown (GitHub Flavored, CommonMark-leaning) into the plain
document AST below. `src/layout.mjs` consumes that AST. Nothing else may depend on the
parser's internals.

```js
export function parseMarkdown(src, options = {}) -> Document
```

* `src` — string, Markdown source.
* `options.gfm` — boolean, default `true` (tables, strikethrough, task lists, autolinks).
* `options.stripHtml` — boolean, default `true`. When true, raw HTML tags are dropped but
  their text content is kept. `<br>` / `<br/>` always becomes a hard break.
* The function must never throw on malformed input. On nonsense input it returns
  whatever blocks it managed to build.

## Document

```js
{ blocks: Block[] }
```

## Block

| `type`      | shape |
|-------------|-------|
| `heading`   | `{ type, level: 1..6, inlines: Inline[], id?: string }` |
| `paragraph` | `{ type, inlines: Inline[] }` |
| `code`      | `{ type, text: string, lang?: string }` — final newline trimmed |
| `blockquote`| `{ type, blocks: Block[] }` |
| `list`      | `{ type, ordered: boolean, start: number, tight: boolean, items: ListItem[] }` |
| `table`     | `{ type, align: Align[], header: Inline[][], rows: Inline[][][] }` |
| `hr`        | `{ type }` |
| `image`     | `{ type, src, alt, title? }` — a paragraph containing only one image |

`ListItem = { blocks: Block[] }`. `Align = 'left' | 'center' | 'right' | null`.

Rules that matter to the renderer:

* `tight` lists render items without paragraph spacing; `tight` is true unless any item
  contains a blank line between blocks (loose list).
* `list.start` is the first ordinal for ordered lists (default 1).
* Tables: `header` and each row have the same column count; short rows are padded with
  `[]` cells, extra cells are dropped. `align` comes from the delimiter row and has one
  entry per column (`null` when the column has no alignment marker).
* A task list item is a `paragraph` whose first inline is either
  `{ t:'text', v:'☐ ' }` or `{ t:'text', v:'☑ ' }` followed by the item text.
* `heading.id` — optional slug, only when the source is an explicit `<a id>`; otherwise
  omit. The renderer never needs it.

## Inline

| `t`         | shape |
|-------------|-------|
| `text`      | `{ t:'text', v: string }` — may contain `\n` for soft breaks |
| `strong`    | `{ t:'strong', c: Inline[] }` |
| `em`        | `{ t:'em', c: Inline[] }` |
| `code`      | `{ t:'code', v: string }` |
| `strike`    | `{ t:'strike', c: Inline[] }` |
| `link`      | `{ t:'link', href: string, c: Inline[] }` |
| `image`     | `{ t:'image', src: string, alt: string, title?: string }` |
| `br`        | `{ t:'br' }` — hard break |

A soft line break inside a paragraph stays a `\n` inside a `text` node; the renderer
turns it into a space. Consecutive text nodes are merged by the parser.

## Fidelity requirements

The parser must handle:

* ATX (`#`) and setext (`===`, `---`) headings, up to 6 levels.
* Fenced code blocks with ```` ``` ```` or `~~~`, info string kept as `lang`, fences
  longer than the content, and unclosed fences (rest of document is code).
* Indented code blocks (4 spaces) outside lists.
* Blockquotes, including `>` continuation and nested `>>`.
* Ordered (`1.`, `1)`) and unordered (`-`, `*`, `+`) lists, nested by 2–4 spaces,
  multi-paragraph items, code blocks inside items, start numbers.
* GFM tables with optional leading/trailing pipes, escaped pipes inside cells,
  alignment row, inline formatting inside cells.
* Inline: `**bold**`, `__bold__`, `*em*`, `_em_`, `***both***`, `~~strike~~`,
  `` `code` `` with multi-backtick spans and whitespace trimming, escapes (`\*`),
  links `[text](url "title")`, reference links `[text][ref]` + `[ref]: url`,
  images `![alt](src)`, autolinks `<https://…>` and bare URLs, HTML entities
  (`&amp;` `&#1055;` `&nbsp;`).
* Hard breaks: two trailing spaces or a backslash before the newline → `br`.
* Horizontal rules `---`, `***`, `___`.
* Emphasis must not match inside words for `_` (`snake_case_name` stays literal) and
  must respect delimiter runs (`**a *b* c**`).

## Testing

`test/markdown.test.mjs` must cover each row above plus adversarial input:
unclosed emphasis, a lone `|`, 200-level nested lists, `---` immediately after a
paragraph line (setext vs rule), CRLF line endings, and a 1 MB document (must parse
without pathological slowdown).
