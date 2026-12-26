/**
 * Cut paper: the art direction per study. A study with an entry here (and a layers.bin) is drawn
 * as thin sheets seen from straight above instead of the terraced blocks (../terraced/).
 */
import type { Placement } from "../terraced/types.ts";

export interface CutSpec {
  /** Sheets of paper, sea level to the summit. */
  layers: number;
  /** Thickness of a sheet in grid units: how far its shadow falls. Stylised, not to scale. */
  step: number;
  /** Height of the whole stack in grid units for the broad light on the mountains, taller than
   * life so slopes and ridges show at this size. */
  relief: number;
  /** Day colours, lowest to highest; the sheets are spaced evenly along them (OKLab). */
  ramp: string[];
  /** The water off the plate is the open sea: the mountains' shadows fall across it. Not for an
   * inland study, where the water beyond the outline is a lake the plate does not draw. */
  sea?: boolean;
}

export const CUT: Record<string, CutSpec> = {
  // Sand at the shore, moss on the flanks, spruce on the domes. The top stops short of black so
  // the summits' own sheets stay apart.
  "mount-desert-island-01": {
    layers: 13,
    step: 0.6,
    relief: 34,
    ramp: ["#EADFBF", "#D3D2A2", "#AFBF8B", "#86A779", "#5C8C6E", "#3A7164", "#215752"],
    sea: true,
  },
  // The same coast, lower and softer: it never climbs to Mount Desert's spruce.
  "casco-bay-01": {
    layers: 10,
    step: 0.6,
    relief: 14,
    ramp: ["#EADFBF", "#D3D2A2", "#AFBF8B", "#86A779", "#5C8C6E", "#3A7164"],
    sea: true,
  },
  // Dry gold, chaparral, and plum on the crest.
  "santa-ynez-crest-01": {
    layers: 14,
    step: 0.6,
    relief: 50,
    ramp: ["#EADFBD", "#E3CB95", "#D6AE70", "#C48D56", "#AC6E4C", "#8D5549", "#6B4350"],
    sea: true,
  },
  // Dune sand to coastal sage.
  "point-arguello-01": {
    layers: 13,
    step: 0.6,
    relief: 38,
    ramp: ["#EDE2C6", "#DDD19F", "#C3BB82", "#A0A271", "#7A8869", "#596E66", "#40555E"],
    sea: true,
  },
  // Limestone and dry grass up to juniper.
  "lake-travis-01": {
    layers: 12,
    step: 0.6,
    relief: 30,
    ramp: ["#F0E5CD", "#E2CF9F", "#C9B679", "#A5A067", "#7D885B", "#5A7054", "#3F584E"],
  },
  // Canyon rock.
  "colorado-river-01": {
    layers: 12,
    step: 0.6,
    relief: 32,
    ramp: ["#F1E2C9", "#E8C7A0", "#D9A47B", "#C3805F", "#A5614F", "#824A4A", "#5E3A46"],
  },
};

/** Drawn as cut paper: art-directed here, and the pipeline has written its layers.bin. */
export const isCut = (id: string, m: { layers?: unknown; assets: { layers?: string } }): boolean => id in CUT && !!m.layers && !!m.assets.layers;

/** After dark, every study: slate blue to deep navy, lowest to highest. */
export const NIGHT_RAMP = ["#8CA9C1", "#5E82A3", "#3C5F86", "#264669", "#17304F"];

/** Ground the resting plate needs: its frame swept over the drift, plus a margin. */
export function cutView(frame: Placement, drift: readonly [number, number], grid: { cols: number; rows: number }, margin = 8): Placement {
  const x0 = Math.max(0, Math.floor(frame.x + Math.min(0, drift[0]) - margin));
  const y0 = Math.max(0, Math.floor(frame.y + Math.min(0, drift[1]) - margin));
  const x1 = Math.min(grid.cols, Math.ceil(frame.x + frame.w + Math.max(0, drift[0]) + margin));
  const y1 = Math.min(grid.rows, Math.ceil(frame.y + frame.h + Math.max(0, drift[1]) + margin));
  return { x: x0, y: y0, w: x1 - x0, h: y1 - y0 };
}
