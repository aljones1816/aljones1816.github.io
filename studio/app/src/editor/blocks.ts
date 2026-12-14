/**
 * Insertable blocks. Component titles and descriptions come from the renderer's registry
 * (COMPONENTS in @survey-studio/render), so the menu, validator and renderer agree. Templates
 * are Markdown and go through our own converter, exactly like opening a file.
 */
import { COMPONENT_MAP } from "@survey-studio/render";
import type { SlashItem } from "./slash.ts";

const reg = (name: string, fallback: string) => COMPONENT_MAP.get(name)?.description.replace(/`/g, "") ?? fallback;

export const BLOCKS: SlashItem[] = [
  // Text
  { id: "h2", group: "Text", icon: "heading", title: "Heading", description: "A section heading", markdown: "## ", keywords: "h2 title section" },
  { id: "h3", group: "Text", icon: "heading", title: "Subheading", description: "A smaller heading within a section", markdown: "### ", keywords: "h3" },
  { id: "list", group: "Text", icon: "list", title: "List", description: "A bulleted list", markdown: "- ", keywords: "bullet ul" },
  { id: "quote", group: "Text", icon: "quote", title: "Quotation", description: "A Markdown blockquote", markdown: "> ", keywords: "blockquote" },
  { id: "hr", group: "Text", icon: "divider", title: "Divider", description: "A short rule between passages", markdown: "---", keywords: "rule hr break" },
  // Images
  { id: "figure", group: "Images", icon: "image", title: "Image with caption", description: reg("figure", "One image with a caption"), markdown: ":::figure\n![]()\n\nCaption.\n:::", keywords: "photo picture img" },
  { id: "figure-wide", group: "Images", icon: "wide", title: "Wide image", description: "Breaks out of the text column on large screens", markdown: ":::figure{layout=wide}\n![]()\n\nCaption.\n:::", keywords: "full bleed photo" },
  { id: "compare", group: "Images", icon: "compare", title: "Comparison", description: reg("compare", "Two images side by side"), markdown: ':::compare\n![](<> "Before")\n![](<> "After")\n\nCaption.\n:::', keywords: "before after side" },
  { id: "gallery", group: "Images", icon: "gallery", title: "Gallery", description: reg("gallery", "A grid of photographs"), markdown: ":::gallery\n![]()\n![]()\n![]()\n:::", keywords: "grid photos" },
  { id: "inset", group: "Images", icon: "inset", title: "Image and prose", description: reg("inset", "An image beside a passage"), markdown: ":::inset{side=left}\n![]()\n\nProse beside the image.\n:::", keywords: "float beside" },
  // Editorial
  { id: "pullquote", group: "Editorial", icon: "quote", title: "Pull quote", description: reg("pullquote", "A display quotation"), markdown: ":::pullquote\n\n:::", keywords: "quote callout" },
  { id: "fieldnote", group: "Editorial", icon: "fieldnote", title: "Field note", description: reg("fieldnote", "A marginal annotation"), markdown: ":::fieldnote\n\n:::", keywords: "aside update correction note" },
  // Data and code
  { id: "code", group: "Data and code", icon: "code", title: "Code", description: "Code block with an optional filename", markdown: '```ts title="file.ts"\n\n```', keywords: "snippet pre" },
  { id: "math", group: "Data and code", icon: "math", title: "Equation", description: "Display mathematics, typeset with KaTeX", markdown: "$$\n\n$$", keywords: "latex tex formula" },
  { id: "chart", group: "Data and code", icon: "chart", title: "Chart", description: reg("chart", "A chart from a table"), markdown: ":::chart[Title]{type=column x=label y=value}\n| label | value |\n| --- | --- |\n| A | 1 |\n| B | 2 |\n:::", keywords: "graph bar line data" },
  { id: "table", group: "Data and code", icon: "table", title: "Table", description: "A Markdown table", markdown: "| Column | Column |\n| --- | --- |\n|  |  |", keywords: "grid" },
  // References
  { id: "terrain", group: "References", icon: "terrain", title: "Terrain study", description: reg("terrain", "Embed a contour study"), markdown: "::terrain{study=mount-desert-island-01}", keywords: "map contour living" },
  { id: "project", group: "References", icon: "project", title: "Project reference", description: reg("project", "Card linking a project"), markdown: "::project{id=rep-rat}", keywords: "card link" },
  { id: "article", group: "References", icon: "article", title: "Article reference", description: reg("article", "Card linking a note"), markdown: "::article{slug=make-retries-safe}", keywords: "card link note" },
];

export const BLOCK_LABELS: Record<string, { title: string; icon: string }> = {
  figure: { title: "Figure", icon: "image" },
  compare: { title: "Comparison", icon: "compare" },
  gallery: { title: "Gallery", icon: "gallery" },
  inset: { title: "Image and prose", icon: "inset" },
  pullquote: { title: "Pull quote", icon: "quote" },
  fieldnote: { title: "Field note", icon: "fieldnote" },
  chart: { title: "Chart", icon: "chart" },
  terrain: { title: "Terrain study", icon: "terrain" },
  project: { title: "Project reference", icon: "project" },
  article: { title: "Article reference", icon: "article" },
};
