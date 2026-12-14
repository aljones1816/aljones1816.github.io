---
title: "Typography specimen"
description: "Dev-only reference showing how Markdown features render in notes. Not an article; never published."
date: 2026-12-14
tags: ["specimen"]
draft: true
---

This page exists only in `astro dev` and SHOW_DRAFTS builds, to check how each Markdown feature looks in a note. It is a reference, not writing.

## Footnotes and inline code

A sentence with a footnote.[^1] Inline code looks like `retry_policy.max_attempts`.

[^1]: Footnotes collect at the end of the note.

## Pull quote

> A blockquote is set as a pull quote: larger, italic, with an oxide rule.

## Code

```ts
// A comment
export function greet(name: string): string {
  return `Hello, ${name}`;
}
```

## Table

| Column | Another | Number |
|---|---|---|
| Alpha | Text | 12 |
| Beta | More text | 340 |

## Lists

- One item
- Another item

1. First
2. Second

---

The end.
