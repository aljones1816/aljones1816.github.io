import rss from "@astrojs/rss";
import type { APIRoute } from "astro";
import { getNotes } from "../lib/content";
import { site } from "../data/site";

// getNotes() excludes drafts in production builds.
export const GET: APIRoute = async (context) => {
  const notes = await getNotes();
  return rss({
    title: `${site.name} — Notes`,
    description: "Writing by Alan Jones.",
    // The channel <link> is the Notes index; item links are absolute paths, so they still
    // resolve against the site root.
    site: new URL("/notes/", context.site ?? site.url).href,
    xmlns: { atom: "http://www.w3.org/2005/Atom" },
    items: notes.map((note) => ({
      title: note.data.title,
      description: note.data.description,
      pubDate: note.data.date,
      link: `/notes/${note.id}/`,
      categories: note.data.tags,
    })),
    customData: `<language>en</language><atom:link href="${new URL("/rss.xml", context.site ?? site.url).href}" rel="self" type="application/rss+xml"/>`,
  });
};
