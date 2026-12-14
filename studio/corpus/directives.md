---
title: "Component sheet"
description: "Every Survey Studio structured component."
date: 2026-12-14
tags: ["corpus"]
draft: true
---

Plain figure:

:::figure
![Fog over Frenchman Bay at dawn](/media/fog-bay.jpg)

Fog over Frenchman Bay, *June 2026*.
:::

:::figure{layout=wide credit="Alan Jones"}
![Granite ledge with lichen](/media/ledge.jpg)

A wide figure with a credit.
:::

:::figure{layout=full}
![The whole of Somes Sound from the summit](/media/sound.jpg)
:::

:::compare
![The pipeline before the rewrite](/media/before.png "Before")
![The pipeline after the rewrite](/media/after.png "After")

Retry handling, before and after.
:::

:::gallery{columns=3}
![Cairn](/media/g1.jpg)
![Trail marker](/media/g2.jpg)
![Pitch pine](/media/g3.jpg)

Three things on the Beehive trail.
:::

:::inset{side=right size=half}
![A hand-drawn contour sketch](/media/sketch.jpg "Field sketch, 2025")

Prose that sits beside the image. On a phone the image stacks above it.

A second paragraph of the composition.
:::

:::pullquote{cite="Make Retries Safe" excerpt}
If the answer is uncertain, that's the thing to fix first.
:::

:::fieldnote[Update]{kind=update date=2026-12-14}
This section was revised after a reader pointed out an error.
:::

```ts title="retry.ts"
export const maxAttempts = 3;
```

Inline math $$e^{i\pi} + 1 = 0$$ and a display equation:

$$
\int_0^1 x^2 \, dx = \frac{1}{3}
$$

:::chart[On-call pages per month]{type=column x=month y=pages unit=pages}
| month | pages |
| --- | --- |
| Jan | 41 |
| Feb | 37 |
| Mar | 12 |
| Apr | 6 |

Pages dropped once retries became safe.
:::

::terrain[Mount Desert Island from the north]{study=mount-desert-island-01}

::project{id=rep-rat}

::article[Read: Make Retries Safe]{slug=make-retries-safe}
