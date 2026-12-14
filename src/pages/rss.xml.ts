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
    site: context.site ?? site.url,
    items: notes.map((note) => ({
      title: note.data.title,
      description: note.data.description,
      pubDate: note.data.date,
      link: `/notes/${note.id}/`,
      categories: note.data.tags,
    })),
    customData: "<language>en</language>",
  });
};
