import { getCollection, getEntry, type CollectionEntry } from "astro:content";
import { nav } from "../data/site";

/** Drafts are visible in `astro dev` and SHOW_DRAFTS=true builds only. */
export const showDrafts: boolean = __SHOW_DRAFTS__;

const visible = (draft: boolean) => showDrafts || !draft;

export async function getNotes(): Promise<CollectionEntry<"notes">[]> {
  const notes = await getCollection("notes", ({ data }) => visible(data.draft));
  return notes.sort((a, b) => b.data.date.valueOf() - a.data.date.valueOf());
}

export async function getProjects(): Promise<CollectionEntry<"projects">[]> {
  const projects = await getCollection("projects", ({ data }) => visible(!data.published));
  return projects.sort((a, b) => a.data.order - b.data.order || a.data.title.localeCompare(b.data.title));
}

export async function getWorkbench(): Promise<CollectionEntry<"workbench">[]> {
  const items = await getCollection("workbench", ({ data }) => visible(data.draft));
  return items.sort((a, b) => b.data.date.valueOf() - a.data.date.valueOf());
}

export async function getPage(id: string): Promise<CollectionEntry<"pages">> {
  const page = await getEntry("pages", id);
  if (!page) throw new Error(`Missing page content: src/content/pages/${id}.md`);
  return page;
}

/** The main navigation, without the sections that have nothing published yet. */
export async function getNav() {
  const hasNotes = (await getNotes()).length > 0;
  return nav.filter((item) => item.collection !== "notes" || hasNotes);
}

export function visibleItems<T extends { draft: boolean }>(items: T[] | undefined): T[] {
  return (items ?? []).filter((item) => visible(item.draft));
}

/** Rough reading time at ~230 words a minute. */
export function readingTime(entry: CollectionEntry<"notes">): string {
  if (entry.data.readingTime) return entry.data.readingTime;
  const words = (entry.body ?? "").split(/\s+/).filter(Boolean).length;
  return `${Math.max(1, Math.round(words / 230))} min`;
}

const dateFmt = new Intl.DateTimeFormat("en-GB", {
  day: "2-digit",
  month: "short",
  year: "numeric",
  timeZone: "UTC",
});

/** "01 Jun 2026" */
export function formatDate(date: Date): string {
  return dateFmt.format(date);
}

/** "2026-06-01" for <time datetime>. */
export function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}
