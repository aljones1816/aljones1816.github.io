/**
 * Site-wide settings that are not page copy: name, navigation, contact links.
 * Page copy lives in src/content/pages/*.md.
 */
export const site = {
  name: "Alan Jones",
  url: "https://alanjones.dev",
  /** Default meta description. */
  description:
    "The personal site of Alan Jones: a data engineer, former earth scientist and habitual maker of things, based in Maine.",
  locale: "en",
  /** Footer sign-off. */
  signoff: "Made with intention in Maine.",
  ogImage: "/og.png",
  repo: "https://github.com/aljones1816/aljones1816.github.io",
} as const;

export const nav = [
  { label: "Projects", href: "/projects" },
  { label: "Notes", href: "/notes" },
  { label: "Now", href: "/now" },
  { label: "About", href: "/about" },
] as const;

export const contact = {
  email: "me@alanjones.dev",
  github: "https://github.com/aljones1816",
  linkedin: "https://www.linkedin.com/in/almjones/",
} as const;
