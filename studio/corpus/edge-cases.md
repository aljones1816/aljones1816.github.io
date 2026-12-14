---
title: "Edge cases"
description: "Constructs that commonly break round trips."
date: 2026-12-14
tags: ["corpus"]
draft: true
---

Nested lists:

- level one
  - level two
    - level three
      1. ordered inside
      2. still ordered
  - back to two
- one again

1) parenthesis delimiter
2) second

* star bullets
* stay star bullets

Loose list:

- first

- second

Hard breaks with two spaces  
and with a backslash\
in one paragraph.

Escaped characters: \*not emphasis\*, \_not\_, \# not a heading, 1\. not a list,
\[not a link\], a literal backslash \\ and a pipe \| in text. Time 12:30, ratio 3:2,
note:important, price $5 and $10, snake_case_name, 2 * 3 * 4.

Entities: &copy; &mdash; &#x2014; &amp; &lt;tag&gt;.

Inline <kbd>Ctrl</kbd> + <kbd>S</kbd> HTML and <abbr title="Survey Studio">SS</abbr>.

<div class="note">
Raw HTML block.
</div>

<!-- an author comment -->

<iframe src="https://example.com/embed"></iframe>

:::unknown-widget{foo=bar}
Content inside an unknown container directive is preserved.
:::

::mystery-embed[label]{id=42}

Footnote with a long body.[^long]

[^long]: First paragraph of the footnote.

    Second paragraph, indented.

Final paragraph with trailing *emphasis*.
