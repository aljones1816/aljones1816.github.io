/**
 * Survey Studio entry. Phase B: visual foundation on a local fake API.
 * Fonts are the public site's own @fontsource files (same faces, same subsets).
 */
import "@site-modules/@fontsource-variable/newsreader/wght.css";
import "@site-modules/@fontsource-variable/newsreader/wght-italic.css";
import "@site-modules/@fontsource-variable/bricolage-grotesque/index.css";
import "@site-modules/@fontsource/ibm-plex-mono/400.css";
import "@site-modules/@fontsource/ibm-plex-mono/500.css";
import "./styles/index.css";

import { App } from "./app.ts";
import { FakeApi } from "./api/fake.ts";
import { applyPrefs } from "./lib/prefs.ts";
import { libraryView } from "./views/library.ts";
import { overviewView } from "./views/overview.ts";
import { editorView } from "./views/editor.ts";
import { mediaView, scratchpadView, settingsView } from "./views/misc.ts";
import { statesView } from "./views/states.ts";
import type { Collection } from "./api/types.ts";

applyPrefs();
const api = new FakeApi();

// Dev-only switches for designing failure states: ?sim=offline|fail|conflict|publish-fail
const sim = new URLSearchParams(location.search).get("sim");
if (sim === "offline") api.sim.offline = true;
if (sim === "fail") api.sim.failNext = 99;
if (sim === "conflict") api.sim.conflictNext = true;
if (sim === "publish-fail") api.sim.publishFailAt = "commit";
if (new URLSearchParams(location.search).has("reset")) api.reset();

const app = new App(document.getElementById("app")!, api)
  .on("overview", overviewView)
  .on("library", libraryView)
  .on("library-status", libraryView)
  .on("collection", libraryView)
  .on("scratchpad", scratchpadView)
  .on("media", mediaView)
  .on("settings", settingsView)
  .on("states", statesView)
  .on("editor", editorView)
  .on("editor-mode", editorView)
  .on("new", async (m, ctx) => {
    const doc = await ctx.api.createDocument(m.params.collection as Collection);
    queueMicrotask(() => void ctx.router.navigate(`/doc/${doc.id}`, { replace: true }));
    return { el: document.createElement("div"), title: "New" };
  });

void app.start();

if (import.meta.env.DEV) (window as unknown as Record<string, unknown>).__studio = { api, app };
