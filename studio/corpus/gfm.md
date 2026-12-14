---
title: "GFM feature sheet"
description: "Every GitHub Flavored Markdown construct the format supports."
date: 2026-12-14
tags: ["corpus", "gfm"]
draft: true
---

# Heading one

## Heading two with `code` and *emphasis*

### Heading three

#### Heading four

Setext heading
--------------

A paragraph with **strong**, *emphasis*, ***both***, ~~strikethrough~~, `inline code`,
a [link](https://example.com "Example"), a [reference link][ref], an autolink
<https://alanjones.dev>, and a bare URL www.example.com/path plus https://example.org.

[ref]: https://example.com/ref "Reference"

- [ ] an open task
- [x] a finished task
- a plain item

1. First
2. Second
   - nested bullet
   - another
3. Third

> A blockquote with *emphasis*.
>
> Second paragraph.

| Left | Centre | Right |
| :--- | :----: | ----: |
| a    |   b    |     c |
| `x`  | **y**  | [z](/z) |

```python
def retry(job, attempts=3):
    return job.run()
```

---

Footnote reference[^note] and another[^2].

[^note]: The footnote text, with *emphasis*.

[^2]: A second footnote.
