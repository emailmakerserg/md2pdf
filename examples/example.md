# md2pdf Showcase

This document demonstrates everything the converter supports. Run:

```bash
node bin/md2pdf.mjs examples/example.md examples/example.pdf --page-numbers
```

## Text and Inline Formatting

A regular paragraph. It includes **bold**, *italic*, ***bold italic***, `monospace`,
and ~~strikethrough~~ text. Links such as [example.com](https://example.com) become
clickable annotations in the PDF. Typography is supported out of the box: "quotes",
em-dashes —, ellipsis…, non-breaking spaces, № 7, arrows →, math symbols ≤ ≥ ± × ÷ ≈ ∞,
and checkboxes ☐ ☑ ✓.

### Lists

- first item;
- second item, long enough to test line wrapping inside a list and left alignment of the
  bullet marker;
  - nested item;
    - even deeper;
- third item.

1. numbered list;
2. second item;
3. third item.

- [x] completed task;
- [ ] pending task.

### Table

| Category | Outcome | Lead Time | Processes |
|:---|:---|:---:|-------:|
| Decisions | selection and revision | 1–2 days | 6 |
| Agreements | fulfilled commitment | 1 day | 4 |
| Clients & vendors | order or decline | 2–3 days | 5 |

### Blockquote

> A good document answers the question instead of showing off.
>
> — practical observation

### Code

```js
import { createConverter } from './src/convert.mjs'

const converter = createConverter()
const pdf = converter.convert('# Report\n\nBody text', { pageNumbers: true })
```

```
Block without a language: spaces and indentation are preserved.
    4-space indent
```

### Image

![Bar chart](diagram.png)

---

## Long Text for Pagination Testing

A paragraph spanning multiple lines to verify line height and left-aligned text layout.
The default line height is 1.55× font size, body text is 10.5 pt, and margins are 18 mm
top/bottom and 15 mm left/right. This produces clean, readable pages comparable to
browser print output.

A second paragraph ensures inter-paragraph spacing is visible. Real documents rarely
consist of a single sentence, and word wrapping can only be verified on text that spans
multiple lines.

A third paragraph with a long unbreakable token:
thisverylongunbreakablewordwithoutspacesverifiescharacterlevelwrapping-and-token-splitting.

### Conclusion

If this document built cleanly, the parser, layout engine, font subsetting, tables, code
blocks, images, PDF bookmarks, and page numbers are all working properly.
