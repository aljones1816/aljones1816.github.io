/**
 * Relief renderer A (chosen): an orthographic WebGL mesh of the prepared surface, one vertex
 * per cell, with the plinth's cut sides. Drawn with the study's treatment (../render/), like a
 * printed paper model rather than a lit 3D scene: dominant and hairline contours computed per
 * pixel from the true elevation (crisp at every angle and exaggeration), form shown by two flat
 * aquatint steps of the same tints as the plate (no gradients, no specular), water as bare
 * paper, and a faint fixed grain. Plain WebGL, no library.
 */
import type { StudyData } from "./types";
import { fit, hexToRgb, type Pose, type Renderer, type Surface } from "./relief";
import { SITE_PAPER_HEX } from "../render/paper";
import { INK, LICHEN, PAPER, PRESET, treatmentFor } from "../render/treatments";
import { lightState } from "./light-state";

const VERT = `
IN vec3 aPos;
IN float aKind;
uniform vec2 uC;
uniform float uBase, uK;
uniform vec2 uAz, uEl, uScale, uO, uD;
VOUT float vElev;
VOUT float vKind;
VOUT vec3 vW;
void main() {
  float X = aPos.x - uC.x;
  float Z = aPos.y - uC.y;
  float Y = (aPos.z - uBase) * uK;
  float Xr = X * uAz.x - Z * uAz.y;
  float Zr = X * uAz.y + Z * uAz.x;
  float sx = Xr;
  float sy = Zr * uEl.y - Y * uEl.x;
  float d = Zr * uEl.x + Y * uEl.y;
  gl_Position = vec4((sx - uO.x) * uScale.x, -(sy - uO.y) * uScale.y, -(d - uD.x) * uD.y, 1.0);
  vElev = aPos.z;
  vKind = aKind;
  vW = vec3(X, Y, Z);
}`;

const FRAG = `
precision highp float;
VIN float vElev;
VIN float vKind;
VIN vec3 vW;
uniform float uInt, uIdx, uPx, uMin, uSecOp, uSecW, uDomW, uDomOp;
uniform vec3 cPaper, cLichen, cInk, cWater, cWall, cShadeA, cShadeB;
uniform vec4 uShade;
uniform vec3 uLight;
FRAGOUT
float iso(float v, float iv, float w) {
  float f = v / iv;
  float d = abs(fract(f + 0.5) - 0.5);
  float px = d / max(fwidth(f), 1e-6);
  return 1.0 - smoothstep(w * 0.5 - 0.5, w * 0.5 + 0.5, px);
}
float grain(vec2 p) {
  return fract(sin(dot(floor(p), vec2(12.9898, 78.233))) * 43758.5453);
}
void main() {
  vec3 n = normalize(cross(dFdx(vW), dFdy(vW)));
  if (n.y < 0.0) n = -n;
  float lam = dot(n, uLight);
  vec3 col;
  if (vKind > 3.5) {
    col = cWater;
  } else if (vKind > 1.5) {
    col = cWall;
    float c = vElev >= uMin ? iso(vElev, uInt, 0.8 * uPx) : 0.0;
    float ix = vElev >= uMin ? iso(vElev, uIdx, 1.1 * uPx) : 0.0;
    col = mix(col, cLichen, c * 0.7);
    col = mix(col, cInk, ix * 0.5);
    float t = (3.0 - vKind) / max(fwidth(vKind), 1e-6);
    col = mix(col, cInk, (1.0 - smoothstep(0.4 * uPx, 1.2 * uPx, t)) * 0.7);
  } else {
    // Two flat tone steps where the surface turns from the light (the plate's lightest and
    // darkest), softened only over a pixel or so at their edges.
    float e = fwidth(lam) * 1.5 + 1e-4;
    vec3 land = cPaper;
    land = mix(land, cShadeA, (1.0 - smoothstep(uShade.x - e, uShade.x + e, lam)) * uShade.z);
    land = mix(land, cShadeB, (1.0 - smoothstep(uShade.y - e, uShade.y + e, lam)) * uShade.w);
    float c = iso(vElev, uInt, uSecW * uPx);
    float ix = iso(vElev, uIdx, uDomW * uPx);
    land = mix(land, cLichen, c * uSecOp);
    col = mix(land, cInk, ix * uDomOp);
  }
  col *= 0.985 + 0.03 * grain(gl_FragCoord.xy / max(uPx, 1.0));
  OUTCOLOR = vec4(col, 1.0);
}`;

function compile(gl: WebGLRenderingContext, v2: boolean) {
  const vs = v2
    ? `#version 300 es\n#define IN in\n#define VOUT out\n${VERT}`
    : `#define IN attribute\n#define VOUT varying\n${VERT}`;
  const fs = v2
    ? `#version 300 es\n#define VIN in\n#define FRAGOUT out vec4 fragColor;\n#define OUTCOLOR fragColor\n${FRAG}`
    : `#extension GL_OES_standard_derivatives : enable\n#define VIN varying\n#define FRAGOUT\n#define OUTCOLOR gl_FragColor\n${FRAG}`;
  const prog = gl.createProgram()!;
  for (const [type, src] of [
    [gl.VERTEX_SHADER, vs],
    [gl.FRAGMENT_SHADER, fs],
  ] as const) {
    const sh = gl.createShader(type)!;
    gl.shaderSource(sh, src);
    gl.compileShader(sh);
    if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh) ?? "shader");
    gl.attachShader(prog, sh);
  }
  gl.bindAttribLocation(prog, 0, "aPos");
  gl.bindAttribLocation(prog, 1, "aKind");
  gl.linkProgram(prog);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog) ?? "link");
  return prog;
}

/**
 * Three parts, one vertex buffer: the land surface (kind 0), the four cut sides (kind 2 at the
 * plinth, 3 at the top edge) and flat water (kind 4). Water cells hold no elevation, so the
 * land mesh is dropped a little below each water body there and the water is drawn as its own
 * level sheet; the waterline is where the land rises through it, a true horizontal shoreline.
 * Nothing below the water is ever visible, so no bathymetry is implied.
 */
function buildMesh(surf: Surface, dip: number) {
  const { nx, ny, x0, y0, z, water, base } = surf;
  const N = nx * ny;
  // Water level reaching one cell into the land, so the sheet runs under the shore.
  const wl = new Float32Array(N).fill(NaN);
  for (let r = 0; r < ny; r++)
    for (let c = 0; c < nx; c++) {
      const i = r * nx + c;
      if (water[i]) {
        wl[i] = z[i];
        continue;
      }
      for (let dr = -1; dr <= 1; dr++)
        for (let dc = -1; dc <= 1; dc++) {
          const rr = r + dr;
          const cc = c + dc;
          if (rr < 0 || cc < 0 || rr >= ny || cc >= nx) continue;
          const j = rr * nx + cc;
          if (water[j] && !(wl[i] >= z[j])) wl[i] = z[j];
        }
    }
  const perim: number[] = [];
  for (let c = 0; c < nx; c++) perim.push(c); // north edge, west → east
  for (let r = 1; r < ny; r++) perim.push(r * nx + nx - 1); // east edge
  for (let c = nx - 2; c >= 0; c--) perim.push((ny - 1) * nx + c); // south edge
  for (let r = ny - 2; r >= 1; r--) perim.push(r * nx); // west edge
  perim.push(0);
  const W0 = N + perim.length * 2; // first water vertex
  const v = new Float32Array((W0 + N) * 4);
  for (let r = 0; r < ny; r++)
    for (let c = 0; c < nx; c++) {
      const i = r * nx + c;
      v.set([x0 + c, y0 + r, water[i] ? z[i] - dip : z[i], 0], i * 4);
      v.set([x0 + c, y0 + r, Number.isNaN(wl[i]) ? z[i] : wl[i], 4], (W0 + i) * 4);
    }
  let o = N;
  for (const i of perim) {
    const c = i % nx;
    const r = (i / nx) | 0;
    v.set([x0 + c, y0 + r, z[i], 3], o * 4);
    v.set([x0 + c, y0 + r, base, 2], (o + 1) * 4);
    o += 2;
  }
  const land: number[] = [];
  const wet: number[] = [];
  for (let r = 0; r < ny - 1; r++)
    for (let c = 0; c < nx - 1; c++) {
      const a = r * nx + c;
      const q = [a, a + 1, a + nx, a + 1, a + nx + 1, a + nx];
      land.push(...q);
      if (water[a] || water[a + 1] || water[a + nx] || water[a + nx + 1]) {
        const ok = q.every((k) => !Number.isNaN(wl[k]));
        if (ok) wet.push(...q.map((k) => k + W0));
      }
    }
  for (let p = 0; p < perim.length - 1; p++) {
    const a = N + p * 2;
    land.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
  }
  return { v, land: new Uint32Array(land), wet: new Uint32Array(wet) };
}

export function createGLRenderer(canvas: HTMLCanvasElement, surf: Surface, s: StudyData): Renderer | null {
  const attrs: WebGLContextAttributes = { antialias: true, alpha: false, preserveDrawingBuffer: false };
  let gl: WebGLRenderingContext | null = canvas.getContext("webgl2", attrs) as WebGL2RenderingContext | null;
  const v2 = !!gl;
  if (!gl) {
    gl = canvas.getContext("webgl", attrs) as WebGLRenderingContext | null;
    if (!gl || !gl.getExtension("OES_standard_derivatives") || !gl.getExtension("OES_element_index_uint")) return null;
  }
  let prog: WebGLProgram;
  try {
    prog = compile(gl, v2);
  } catch {
    return null;
  }
  const { v, land, wet } = buildMesh(surf, Math.max(s.interval * 0.6, 1));
  const idx = new Uint32Array(land.length + wet.length);
  idx.set(land);
  idx.set(wet, land.length);
  const vb = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, vb);
  gl.bufferData(gl.ARRAY_BUFFER, v, gl.STATIC_DRAW);
  const ib = gl.createBuffer();
  gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib);
  gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, idx, gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 16, 0);
  gl.enableVertexAttribArray(1);
  gl.vertexAttribPointer(1, 1, gl.FLOAT, false, 16, 12);

  const U = (n: string) => gl!.getUniformLocation(prog, n);
  gl.useProgram(prog);
  const t = treatmentFor(s.id, lightState.preset);
  const preset = PRESET.aquatint;
  const paper = hexToRgb(PAPER);
  const [shA, shB] = [preset.sun[0], preset.sun[preset.sun.length - 1]];
  // Lit like the plate: by the real sun when it is well up, else from the conventional
  // north-west at 45° (the model is an instrument, not the night plate). x east, y up, z south.
  const sun = lightState.sky?.sun;
  const az = sun && sun.altitude > 5 ? sun.azimuth : 315;
  const alt = sun && sun.altitude > 5 ? sun.altitude : 45;
  const ar = (az * Math.PI) / 180;
  const er = (alt * Math.PI) / 180;
  const L = [Math.sin(ar) * Math.cos(er), Math.sin(er), -Math.cos(ar) * Math.cos(er)];
  const flat = Math.sin(er);
  gl.uniform3fv(U("cPaper"), paper);
  gl.uniform3fv(U("cLichen"), hexToRgb(LICHEN));
  gl.uniform3fv(U("cInk"), hexToRgb(INK));
  gl.uniform3fv(U("cWater"), hexToRgb(t.water));
  gl.uniform3fv(U("cWall"), hexToRgb("#D2D9CB"));
  gl.uniform3fv(U("cShadeA"), hexToRgb(shA.fill));
  gl.uniform3fv(U("cShadeB"), hexToRgb(shB.fill));
  // Lambert thresholds of the lightest and darkest tone steps, relative to flat ground (no
  // cast shadows on the model: its darkest step is self-shadow).
  gl.uniform4f(U("uShade"), shA.k * flat, Math.max(shB.k * flat, 0.02), shA === shB ? 0 : 0.9, 1);
  gl.uniform1f(U("uInt"), s.interval * t.secondary.every);
  gl.uniform1f(U("uIdx"), s.indexInterval);
  gl.uniform1f(U("uSecOp"), t.secondary.opacity * 0.85);
  gl.uniform1f(U("uSecW"), t.secondary.width + 0.15);
  gl.uniform1f(U("uDomW"), Math.max(1.2, preset.lines.weights[1]) + 0.2);
  gl.uniform1f(U("uDomOp"), 0.85);
  gl.uniform1f(U("uMin"), surf.zmin);
  gl.uniform3f(U("uLight"), L[0], L[1], L[2]);
  gl.uniform2f(U("uC"), surf.cx, surf.cy);
  gl.uniform1f(U("uBase"), surf.base);
  gl.enable(gl.DEPTH_TEST);
  gl.depthFunc(gl.LEQUAL);
  // The model stands on the page itself.
  const page = hexToRgb(SITE_PAPER_HEX);
  gl.clearColor(page[0], page[1], page[2], 1);

  return {
    kind: "webgl",
    draw(pose: Pose, w: number, h: number, dpr: number) {
      const g = gl!;
      const W = Math.round(w * dpr);
      const H = Math.round(h * dpr);
      if (canvas.width !== W || canvas.height !== H) {
        canvas.width = W;
        canvas.height = H;
      }
      g.viewport(0, 0, W, H);
      const f = fit(surf, s.cell, pose, w, h);
      const a = (pose.az * Math.PI) / 180;
      const el = (pose.el * Math.PI) / 180;
      g.useProgram(prog);
      g.uniform1f(U("uK"), pose.ve / s.cell);
      g.uniform2f(U("uAz"), Math.cos(a), Math.sin(a));
      g.uniform2f(U("uEl"), Math.cos(el), Math.sin(el));
      g.uniform2f(U("uScale"), (2 * f.scale) / w, (2 * f.scale) / h);
      g.uniform2f(U("uO"), f.ox, f.oy);
      const mid = (f.d0 + f.d1) / 2;
      g.uniform2f(U("uD"), mid, 1.9 / Math.max(1e-3, f.d1 - f.d0));
      g.uniform1f(U("uPx"), dpr);
      g.clear(g.COLOR_BUFFER_BIT | g.DEPTH_BUFFER_BIT);
      g.drawElements(g.TRIANGLES, land.length, g.UNSIGNED_INT, 0);
      if (wet.length) {
        g.enable(g.POLYGON_OFFSET_FILL);
        g.polygonOffset(-1, -2);
        g.drawElements(g.TRIANGLES, wet.length, g.UNSIGNED_INT, land.length * 4);
        g.disable(g.POLYGON_OFFSET_FILL);
      }
    },
    dispose() {
      gl!.deleteBuffer(vb);
      gl!.deleteBuffer(ib);
      gl!.deleteProgram(prog);
      gl!.getExtension("WEBGL_lose_context")?.loseContext();
    },
  };
}
