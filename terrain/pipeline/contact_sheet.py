"""Build terrain/candidates/contact-sheet.html from the candidate renders.

    python build.py --candidates && python contact_sheet.py

Rasterises each candidate static SVG (terrain/candidates/svg/, not committed) to a PNG thumbnail
(terrain/candidates/thumbs/) with Playwright's Chromium via rasterize.cjs.
"""
from __future__ import annotations

import html
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
CAND = os.path.abspath(os.path.join(HERE, "..", "candidates"))
W, H = 480, 426

REGION_ORDER = [("texas-hill-country", "Texas Hill Country"), ("santa-barbara", "Santa Barbara"),
                ("coastal-maine", "Coastal Maine")]


def main():
    meta = json.load(open(os.path.join(CAND, "candidates.json")))
    chosen = {}
    cp = os.path.join(CAND, "selection.json")
    if os.path.exists(cp):
        chosen = json.load(open(cp))
    os.makedirs(os.path.join(CAND, "thumbs"), exist_ok=True)
    pairs = []
    for m in meta:
        pairs += [os.path.join(CAND, "svg", f"{m['id']}.svg"), os.path.join(CAND, "thumbs", f"{m['id']}.png")]
    if "--no-raster" not in sys.argv:
        subprocess.run(["node", os.path.join(HERE, "rasterize.cjs"), str(W), str(H), *pairs], check=True)

    rows = []
    for rid, rname in REGION_ORDER:
        cards = []
        for m in [m for m in meta if m["region"] == rid]:
            b = m["bounds"]
            sel = chosen.get(m["id"])
            badge = f'<span class="pick">SELECTED → {html.escape(sel)}</span>' if sel else ""
            cards.append(f"""
<figure class="{'chosen' if sel else ''}">
  <img src="thumbs/{m['id']}.png" width="{W}" height="{H}" alt="{html.escape(m['title'])}">
  <figcaption>
    <div class="id">{m['id']} {badge}</div>
    <div class="t">{html.escape(m['title'])}</div>
    <div class="k">W {b['west']:.3f} · S {b['south']:.3f} · E {b['east']:.3f} · N {b['north']:.3f} (full grid)</div>
    <div class="k">centre {m['center'][1]:.3f}°N {abs(m['center'][0]):.3f}°W · view {m['widthKm']:.1f}×{m['heightKm']:.1f} km · cell {m['cell']} m · σ {m['sigma']} · rot {m['rotation']}°</div>
    <div class="k">interval {m['interval']} m · {m['levels']} levels · z {m['zmin']:.0f}–{m['zmax']:.0f} m · marker {m['markerElev']:.0f} m</div>
    <div class="k">contours.json {m['contoursGzip'] / 1024:.0f} KB gz · static.svg {m['svgBytes'] / 1024:.0f} KB</div>
    <p>{html.escape(m.get('notes', ''))}</p>
  </figcaption>
</figure>""")
        rows.append(f'<section><h2>{rname}</h2><div class="grid">{"".join(cards)}</div></section>')

    prod = ""
    idx = os.path.join(CAND, "..", "..", "src", "data", "terrain", "index.json")
    if os.path.exists(idx):
        cards = []
        for n, sid in enumerate(json.load(open(idx))["studies"], start=1):
            man = json.load(open(os.path.join(CAND, "..", "..", "src", "data", "terrain", f"{sid}.json")))
            png = os.path.join(CAND, "production", f"{sid}.png")
            svg = os.path.join(CAND, "..", "..", "public", "terrain", sid, "static.svg")
            if "--no-raster" not in sys.argv:
                os.makedirs(os.path.dirname(png), exist_ok=True)
                subprocess.run(["node", os.path.join(HERE, "rasterize.cjs"), "640", "568", svg, png], check=True)
            e = man["elevation"]
            cards.append(f"""
<figure class="chosen">
  <img src="production/{sid}.png" width="640" height="568" alt="{html.escape(man['description'])}">
  <figcaption><div class="id">STUDY {n:02d} / {sid}</div><div class="t">{html.escape(man['caption'])}</div>
  <div class="k">interval {e['contourInterval']} m · index {e['indexContourInterval']} m · {e['levelCount']} levels · z {e['min']:.0f}–{e['max']:.0f} m</div></figcaption>
</figure>""")
        prod = f'<section><h2>Production studies (static.svg at 640px)</h2><div class="grid prod">{"".join(cards)}</div></section>'

    page = f"""<!doctype html><html><head><meta charset="utf-8"><title>Living Terrain — candidate contact sheet</title>
<style>
body{{background:#F1EFE6;color:#263D41;font:13px/1.45 ui-monospace,Menlo,monospace;margin:32px}}
h1{{font:600 22px/1.2 Georgia,serif;margin:0 0 4px}} h2{{font:600 16px Georgia,serif;margin:28px 0 10px;border-top:1px solid #A8ADA4;padding-top:10px}}
.prod{{grid-template-columns:repeat(auto-fill,minmax(640px,1fr))!important}}
.grid{{display:grid;grid-template-columns:repeat(auto-fill,minmax({W}px,1fr));gap:22px}}
figure{{margin:0;background:#fff8;padding:8px;border:1px solid #A8ADA4}}
figure.chosen{{border:2px solid #B74D34}}
img{{display:block;width:100%;height:auto;border:1px solid #A8ADA4}}
.id{{font-weight:700;margin-top:6px}} .t{{font-family:Georgia,serif;font-size:14px}} .k{{color:#65786D;font-size:11px}}
.pick{{color:#B74D34}} p{{margin:4px 0 0;color:#46534F}}
</style></head><body>
<h1>Living Terrain — candidate windows</h1>
<div class="k">USGS 3DEP 1/3 arc-second DEM, reprojected to UTM (NAD83). Thumbnails are the static.svg artwork of each candidate's default viewport at {W}px. Regenerate: <code>python build.py --candidates &amp;&amp; python contact_sheet.py</code></div>
{prod}
{''.join(rows)}
</body></html>"""
    with open(os.path.join(CAND, "contact-sheet.html"), "w") as f:
        f.write(page)
    print("wrote", os.path.join(CAND, "contact-sheet.html"))


if __name__ == "__main__":
    main()
