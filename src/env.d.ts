/// <reference types="astro/client" />

/** True during `astro dev`, or in a build run with SHOW_DRAFTS=true. Defined in astro.config.mjs. */
declare const __SHOW_DRAFTS__: boolean;
/** True where the terrain's review-only query switches work (`?daylight=…`): dev, SHOW_DRAFTS
 * review builds, or TERRAIN_REVIEW=true. Defined in astro.config.mjs. */
declare const __TERRAIN_REVIEW__: boolean;
