/**
 * The pictures set into each project's write-up (SPEC §24): where the text talks about
 * something you can look at, the page shows it. The text itself comes from the studio; these
 * are tied to it by a few of its words (`after`: the figure follows the paragraph containing
 * them, whatever the letter case or quote style). If the paragraph is rewritten and the words
 * go, the figure moves to the end of the page until `after` is updated.
 *
 * Captions say what is in the picture, plainly. Do not caption a picture with a claim it does
 * not show, and check captions against the pictures after a new capture (scripts/shots.cjs).
 */
import type { ShotName } from "./shots";

interface Base {
  /** Words from the paragraph this figure belongs with. */
  after: string;
  caption: string;
  /**
   * "wide": from the text column to the right edge of the page. "measure": as wide as the text.
   * "narrow": about two thirds of the text.
   */
  layout: "wide" | "measure" | "narrow";
}

export type ProjectFigure =
  | (Base & { kind: "shot"; shot: ShotName })
  | (Base & { kind: "pair"; shots: [ShotName, ShotName]; labels: [string, string] })
  | (Base & { kind: "diagram"; diagram: "collection" });

export const projectFigures: Record<string, ProjectFigure[]> = {
  "around-here": [
    {
      kind: "shot",
      shot: "around-here-search",
      after: "things to do with an infant",
      caption: "A search for “things to do with an infant”.",
      layout: "wide",
    },
    {
      kind: "pair",
      shots: ["around-here-map-far", "around-here-map-near"],
      labels: ["Further out", "Closer in"],
      after: "watch them spread out",
      caption: "One pin stands for twelve events in Portland and South Portland. Closer in, it comes apart.",
      layout: "measure",
    },
    {
      kind: "diagram",
      diagram: "collection",
      after: "robots.txt",
      caption: "What happens to an organizer’s calendar.",
      layout: "measure",
    },
    {
      kind: "shot",
      shot: "around-here-organizers",
      after: "robots.txt",
      caption: "The organizers whose calendars it reads are listed on the site, with the number of events from each.",
      layout: "narrow",
    },
  ],
};
