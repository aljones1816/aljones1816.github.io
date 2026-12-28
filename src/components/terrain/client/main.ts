/**
 * Living Terrain controller: the only terrain code on the initial page.
 *
 * Owns the study selector, crossfades, the pause control and the scheduling of the ambient
 * drift. Everything heavier is imported on demand:
 *   ./live     contours.json + elevation.bin → the plate lit by the real sun or moon (worker),
 *              its two-minute light clock, the sky caption, and the drift (at once, so the
 *              first plate seen is already lit; no drift for reduced motion, no elevation
 *              download for Save-Data)
 *   ./explore  survey point, pan/zoom, elevation   (on Explore)
 *   ./relief   layered relief                      (on Relief, from inside ./explore)
 *   ./slider   the sun slider in the sky line     (once the live plate is up)
 */
import type { Layer } from "./layer";
import type { StudyData } from "./types";
import type { Explorer } from "./explore";
import type { SunSlider } from "./slider";

const KEY_STUDY = "terrain-study";
const KEY_PAUSED = "terrain-paused";
/** The layer's placeholder is held back until its lit plate is ready (./live.ts WAITING). */
const WAITING = "terrain__layer--waiting";
/** How long a new study waits for its lit plate before showing the placeholder instead. */
const LIGHT_WAIT_MS = 2500;
const pad = (n: number) => String(n).padStart(2, "0");

const fig = document.querySelector<HTMLElement>("[data-terrain]");
if (fig) init(fig);

function init(fig: HTMLElement) {
  const q = <T extends Element = HTMLElement>(k: string) => fig.querySelector(`[data-t="${k}"]`) as T;
  let S: StudyData[];
  try {
    S = JSON.parse(fig.querySelector("[data-terrain-data]")!.textContent!);
  } catch {
    return;
  }
  let idx = Number(fig.dataset.index) || 0;

  const plate = q("plate");
  const art = q("art");
  const liveRegion = q("live");
  const pauseBtn = q<HTMLButtonElement>("pause");
  const exploreBtn = q<HTMLButtonElement>("explore");
  const reduce = matchMedia("(prefers-reduced-motion: reduce)");
  const conn = (navigator as Navigator & { connection?: { saveData?: boolean } }).connection;
  const motionAllowed = () => !reduce.matches && !conn?.saveData;

  const firstEl = q("layer");
  let layer: Layer = {
    el: firstEl,
    stage: q("stage"),
    marker: q("marker"),
    study: S[idx],
    img: firstEl.querySelector("img.terrain__static"),
    live: null,
    anim: null,
  };
  // A clean copy of the layer markup (keeps Astro's scoped-style attributes) for new studies.
  const template = firstEl.cloneNode(true) as HTMLElement;
  template.querySelectorAll(".terrain__static, noscript").forEach((n) => n.remove());

  let userPaused = sessionStorage_get(KEY_PAUSED) === "1";
  let onScreen = true;
  let explorer: Explorer | null = null;
  let switchToken = 0;
  let held = false; // the sun slider is in use
  let slider: Promise<SunSlider> | null = null;

  // ── Live rendering & ambient drift ────────────────────────────────────
  const live = () => import("./live");

  function ensureLive(l: Layer): Promise<boolean> {
    l.livePromise ??= live()
      .then((m) => m.attachLive(l))
      .then(() => true)
      .catch(() => false) // contours.json failed: the static artwork simply stays
      .then((ok) => {
        l.el.classList.remove(WAITING);
        return ok;
      });
    return l.livePromise;
  }

  /** Light the plate for the real sky over the place, keep it current, then drift. */
  async function startLight(l: Layer) {
    let m: typeof import("./live");
    try {
      m = await live();
    } catch {
      return;
    }
    if (l !== layer) return;
    m.showSky(fig, l.study);
    if (!(await ensureLive(l)) || l !== layer) return;
    l.stopClock ??= m.startClock(l, fig);
    startAmbient(l);
    if (!conn?.saveData) {
      slider ??= import("./slider").then((s) =>
        s.createSunSlider({ fig, reduce, hold: (on) => ((held = on), syncPlay()) }),
      );
      slider.then((c) => l === layer && c.setLayer(l)).catch(() => {});
    }
  }

  async function startAmbient(l: Layer) {
    if (!l.study.drift.some(Boolean)) return; // cut paper: only the light moves
    if (!motionAllowed() || explorer?.active || !(await ensureLive(l))) return;
    if (l !== layer || l.anim || explorer?.active) return;
    l.anim = (await live()).startDrift(l);
    syncPlay();
  }

  function stopAmbient(l: Layer) {
    l.anim?.cancel();
    l.anim = null;
  }

  function syncPlay() {
    const run = !userPaused && !held && onScreen && !document.hidden && !explorer?.active;
    const a = layer.anim;
    if (!a) return;
    if (run && a.playState !== "running") a.play();
    else if (!run && a.playState === "running") a.pause();
  }


  new IntersectionObserver((entries) => {
    onScreen = entries[entries.length - 1].isIntersecting;
    syncPlay();
  }).observe(plate);
  document.addEventListener("visibilitychange", syncPlay);
  reduce.addEventListener("change", () => {
    if (reduce.matches) stopAmbient(layer);
    else startAmbient(layer);
  });

  // ── Pause ─────────────────────────────────────────────────────────────
  function renderPause() {
    pauseBtn.setAttribute("aria-pressed", String(userPaused));
    pauseBtn.setAttribute("aria-label", userPaused ? "Resume terrain motion" : "Pause terrain motion");
    pauseBtn.title = userPaused ? "Resume motion" : "Pause motion";
  }
  pauseBtn.addEventListener("click", () => {
    userPaused = !userPaused;
    sessionStorage_set(KEY_PAUSED, userPaused ? "1" : "0");
    renderPause();
    syncPlay();
  });
  renderPause();

  // ── Study selector ────────────────────────────────────────────────────
  function announce(msg: string) {
    liveRegion.textContent = "";
    // A fresh text node makes repeated identical messages announce again.
    requestAnimationFrame(() => (liveRegion.textContent = msg));
  }

  // The study picker: small pictures of every study, anywhere on the page (the homepage sets
  // them beside the figure). Plain links to /?study=<id> without this script; with it they
  // change the study in place.
  const picks = [...document.querySelectorAll<HTMLAnchorElement>("a[data-study-pick]")];
  function markPick(s: StudyData) {
    for (const a of picks) {
      if (a.dataset.studyPick === s.id) a.setAttribute("aria-current", "true");
      else a.removeAttribute("aria-current");
    }
  }

  function applyText(s: StudyData) {
    markPick(s);
    q("fig").textContent = s.fig;
    q("caption").textContent = s.caption;
    pauseBtn.hidden = !s.drift.some(Boolean);
    q("count").textContent = pad(s.n);
    if (!explorer?.active) art.setAttribute("aria-label", s.label);
  }

  function createLayer(s: StudyData): Layer {
    const el = template.cloneNode(true) as HTMLElement;
    const stage = el.querySelector<HTMLElement>('[data-t="stage"]')!;
    const marker = el.querySelector<HTMLElement>('[data-t="marker"]')!;
    stage.style.setProperty("--vw", String(s.view.w));
    stage.style.setProperty("--vh", String(s.view.h));
    marker.style.setProperty("--mx", `${s.mk[0]}%`);
    marker.style.setProperty("--my", `${s.mk[1]}%`);
    marker.querySelector('[data-t="spot"]')!.textContent = s.spot;
    const img = new Image();
    img.className = "terrain__static";
    img.alt = "";
    img.src = s.assets.art;
    stage.prepend(img);
    return { el, stage, marker, study: s, img, live: null, anim: null };
  }

  function whenLoaded(img: HTMLImageElement): Promise<void> {
    const done = img.decode ? img.decode() : new Promise<void>((r, j) => ((img.onload = () => r()), (img.onerror = j)));
    const timeout = new Promise<void>((r) => setTimeout(r, 2500));
    return Promise.race([done.catch(() => img.remove()), timeout]);
  }

  async function switchTo(j: number) {
    j = (j + S.length) % S.length;
    if (j === idx) return;
    idx = j;
    const token = ++switchToken;
    slider?.then((c) => c.setLayer(null));
    const s = S[j];
    sessionStorage_set(KEY_STUDY, s.id);
    fig.dataset.index = String(j);
    applyText(s);
    live()
      .then((m) => m.showSky(fig, s))
      .catch(() => {});
    announce(`Study ${pad(s.n)} of ${pad(S.length)}: ${s.caption}`);

    const next = createLayer(s);
    next.el.style.opacity = "0";
    next.el.classList.add(WAITING);
    art.append(next.el);
    // Fade in the lit plate; the placeholder only if lighting is slow or fails.
    // A placeholder of another preset's drawing (see the pre-paint script) waits longer.
    const wait = fig.hasAttribute("data-terrain-hold") ? 10_000 : LIGHT_WAIT_MS;
    const lit = await Promise.race([ensureLive(next), new Promise<false>((r) => setTimeout(() => r(false), wait))]);
    if (!lit) {
      next.el.classList.remove(WAITING);
      await whenLoaded(next.img!);
    }
    if (explorer?.active) await ensureLive(next);
    if (token !== switchToken) {
      next.el.remove();
      return;
    }
    const old = layer;
    layer = next;
    old.anim?.pause();
    old.stopClock?.();
    // Drop anything older still fading out from rapid clicks.
    art.querySelectorAll<HTMLElement>('[data-t="layer"]').forEach((n) => {
      if (n !== old.el && n !== next.el) n.remove();
    });
    next.el.getBoundingClientRect(); // commit opacity 0 before transitioning
    next.el.style.opacity = "1";
    old.el.style.opacity = "0";
    setTimeout(() => old.el.remove(), reduce.matches ? 0 : 800);

    if (explorer?.active) {
      explorer.setLayer(next);
      live()
        .then((m) => (next.stopClock ??= m.startClock(next, fig)))
        .catch(() => {});
    } else startLight(next);
  }

  const prefetch = (j: number) => {
    const s = S[(j + S.length) % S.length];
    if (s !== layer.study) new Image().src = s.assets.art;
  };
  const prev = q<HTMLButtonElement>("prev");
  const next = q<HTMLButtonElement>("next");
  prev.addEventListener("click", () => switchTo(idx - 1));
  next.addEventListener("click", () => switchTo(idx + 1));
  for (const [btn, d] of [[prev, -1], [next, 1]] as const) {
    btn.addEventListener("pointerenter", () => prefetch(idx + d), { once: true });
    btn.addEventListener("focus", () => prefetch(idx + d), { once: true });
  }
  markPick(S[idx]);
  for (const a of picks) {
    const j = S.findIndex((s) => s.id === a.dataset.studyPick);
    if (j < 0) continue;
    a.addEventListener("click", (e) => {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.altKey || e.button !== 0) return;
      e.preventDefault();
      switchTo(j);
      // Out of sight (narrow screens set the picker under the figure): bring the map back.
      const r = plate.getBoundingClientRect();
      if (r.bottom < 80 || r.top > innerHeight - 80) {
        fig.scrollIntoView({ behavior: reduce.matches ? "auto" : "smooth", block: "start" });
      }
    });
    a.addEventListener("pointerenter", () => prefetch(j), { once: true });
  }
  q("prev").parentElement!.addEventListener("keydown", (e) => {
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      e.preventDefault();
      switchTo(idx + (e.key === "ArrowLeft" ? -1 : 1));
    }
  });

  // ── Exploration ───────────────────────────────────────────────────────
  let explorerLoading: Promise<Explorer> | null = null;
  function getExplorer(): Promise<Explorer> {
    explorerLoading ??= import("./explore").then((m) => {
      explorer = m.createExplorer({
        fig,
        plate,
        art,
        exploreBtn,
        reduce,
        getLayer: () => layer,
        ensureLive,
        stopAmbient,
        resumeAmbient: () => startLight(layer),
        announce,
        restoreLabel: () => art.setAttribute("aria-label", layer.study.label),
      });
      return explorer;
    });
    return explorerLoading;
  }

  exploreBtn.addEventListener("click", async () => {
    const ex = await getExplorer();
    if (ex.active) ex.exit();
    else ex.enter();
  });
  // Warm the exploration code when someone shows intent.
  exploreBtn.addEventListener("pointerenter", () => import("./explore"), { once: true });

  // With a mouse, the map itself is a way in: a click on it opens Explore. Touch keeps to the
  // button, so a finger scrolling past never lands in a survey (SPEC §11).
  if (matchMedia("(hover: hover) and (pointer: fine)").matches) {
    art.addEventListener("pointerenter", () => import("./explore"), { once: true });
    art.addEventListener("click", async (e) => {
      if (explorer?.active || e.button !== 0) return;
      const ex = await getExplorer();
      if (!ex.active) ex.enter();
    });
  }

  // Light the plate now rather than when idle: the placeholder is held back until it is ready.
  startLight(layer);
}

function sessionStorage_get(k: string): string | null {
  try {
    return sessionStorage.getItem(k);
  } catch {
    return null;
  }
}

function sessionStorage_set(k: string, v: string) {
  try {
    sessionStorage.setItem(k, v);
  } catch {
    /* storage unavailable: selection lasts for this page view only */
  }
}
