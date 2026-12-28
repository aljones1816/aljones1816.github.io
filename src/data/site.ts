/**
 * Site-wide settings that are not page copy: name, navigation, contact links.
 * Page copy lives in src/content/pages/*.md.
 */
export const site = {
  name: "Alan Jones",
  url: "https://alanjones.dev",
  /** Default meta description. */
  description:
    "Alan Jones is a software engineer in Maine who builds programs to store and move huge amounts of data.",
  locale: "en",
  /** Footer sign-off. */
  signoff: "Made in Maine.",
  ogImage: "/og.png",
  repo: "https://github.com/aljones1816/aljones1816.github.io",
} as const;

/**
 * Main navigation. An entry with `collection` is left out while that collection has nothing
 * published (the page itself stays; SPEC §24).
 */
export const nav: readonly { label: string; href: string; collection?: "notes" }[] = [
  { label: "Projects", href: "/projects" },
  { label: "Workbench", href: "/workbench" },
  { label: "Notes", href: "/notes", collection: "notes" },
  { label: "Now", href: "/now" },
  { label: "About", href: "/about" },
];

export const contact = {
  email: "me@alanjones.dev",
  github: "https://github.com/aljones1816",
  linkedin: "https://www.linkedin.com/in/almjones/",
} as const;
