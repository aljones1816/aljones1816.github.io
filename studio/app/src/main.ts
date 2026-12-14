/**
 * Survey Studio entry.
 *
 * API selection: `VITE_STUDIO_API=http|fake` at build time (production builds default to http,
 * the dev server to fake), overridable in dev with `?api=http` / `?api=fake` (remembered for the
 * tab). With http, the Vite dev server proxies /api to `wrangler dev` (see vite.config.ts).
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
import { HttpApi, randomId } from "./api/http.ts";
import type { StudioClient } from "./api/types.ts";
import { localStore } from "./lib/journal.ts";
import { applyPrefs } from "./lib/prefs.ts";
import { libraryView } from "./views/library.ts";
import { overviewView } from "./views/overview.ts";
import { editorView } from "./views/editor.ts";
import { scratchpadView, settingsView } from "./views/misc.ts";
import { mediaView } from "./views/media.ts";
import { statesView } from "./views/states.ts";
import type { Collection } from "./api/types.ts";

applyPrefs();

const params = new URLSearchParams(location.search);
function chooseApi(): "http" | "fake" {
  const configured = (import.meta.env.VITE_STUDIO_API as string | undefined) ?? (import.meta.env.PROD ? "http" : "fake");
  if (!import.meta.env.DEV) return configured === "fake" ? "fake" : "http";
  const asked = params.get("api");
  if (asked === "http" || asked === "fake") sessionStorage.setItem("studio:api", asked);
  const remembered = sessionStorage.getItem("studio:api");
  return remembered === "http" || remembered === "fake" ? remembered : configured === "http" ? "http" : "fake";
}

// One id per page load: identifies this tab to other tabs and to the server's autosave coalescing.
const tabId = randomId("tab_");
const store = await localStore();
let api: StudioClient;
if (chooseApi() === "http") {
  api = new HttpApi({ clientId: tabId });
} else {
  const fake = new FakeApi();
  // Dev-only switches for designing failure states: ?sim=offline|fail|conflict|publish-fail
  const sim = params.get("sim");
  if (sim === "offline") fake.sim.offline = true;
  if (sim === "fail") fake.sim.failNext = 99;
  if (sim === "conflict") fake.sim.conflictNext = true;
  if (sim === "publish-fail") fake.sim.publishFailAt = "commit";
  if (params.has("reset")) fake.reset();
  api = fake;
}

const app = new App(document.getElementById("app")!, api, store, tabId)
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

if (import.meta.env.DEV) (window as unknown as Record<string, unknown>).__studio = { api, app, store };
