/**
 * Draws a laid-out map scene into the engine's SVG layers. Every element is made with
 * createElementNS; labels go in as textContent. Colours live in components/tour/scene.css
 * (tokens only); this file only sets classes.
 */
import { clearEl, svgEl, svgText, type Attrs } from "./dom";
import { iso, r2, roundLine, roundPoly } from "./geometry";
import { glyphShapes } from "./glyphs";
import { LINE_H, PILL_FONT, PILL_H, type Entity, type MapScene } from "./layout";
import type { Pt } from "./types";

/* ── ids, so two engines on one page never share a gradient ──────────────────── */

export interface DefIds {
  grid: string;
  fade: string;
  mask: string;
  cyl: string;
  sheen: string;
  soft: string;
  glow: string;
  arrow: string;
  arrowSig: string;
  hatch: string;
}

export function defIds(uid: string): DefIds {
  const k = (s: string) => `${uid}-${s}`;
  return { grid: k("grid"), fade: k("fade"), mask: k("mask"), cyl: k("cyl"), sheen: k("sheen"), soft: k("soft"), glow: k("glow"), arrow: k("arrow"), arrowSig: k("arrow-sig"), hatch: k("hatch") };
}

export const url = (id: string): string => `url(#${id})`;

/* ── text sizes and the 10 px floor ──────────────────────────────────────────── */

/**
 * Every text size the scene draws, in scene units. Text renders at `size × zoom` CSS px, so the
 * engine hides a size whose on-screen height would drop under 10 px (DESIGN.md's floor); the
 * names stay in each block's aria-label.
 */
export const TEXT_SIZES = [14, 12.5, 11.5, 11, PILL_FONT * 0.95, 10] as const;
const suffix = (size: number) => String(Math.round(size * 100) / 100).replace(".", "-");
/** Class on a text element (or pill) of `size`. */
export const fsClass = (size: number): string => `ts-fs-${suffix(size)}`;
/** Class on the SVG root that hides text of `size`. */
export const lodClass = (size: number): string => `ts-lod-${suffix(size)}`;

/* ── defs ────────────────────────────────────────────────────────────────────── */

export interface Defs {
  defs: SVGDefsElement;
  fade: SVGRadialGradientElement;
}

export function buildDefs(doc: Document, svg: SVGSVGElement, ids: DefIds): Defs {
  const defs = svgEl(doc, "defs", {}, svg);
  const grid = svgEl(doc, "pattern", { id: ids.grid, patternUnits: "userSpaceOnUse", x: 0, y: -7, width: 28, height: 14 }, defs);
  svgEl(doc, "path", { class: "ts-grid-line", d: "M0 7 L14 0 L28 7 L14 14 Z" }, grid);

  // an alpha mask: only stop-opacity matters, the stop colour is a token like everything else
  const fade = svgEl(doc, "radialGradient", { id: ids.fade, gradientUnits: "userSpaceOnUse", cx: 0, cy: 0, r: 600 }, defs);
  svgEl(doc, "stop", { class: "ts-stop-ink", offset: 0, "stop-opacity": 1 }, fade);
  svgEl(doc, "stop", { class: "ts-stop-ink", offset: 0.55, "stop-opacity": 0.75 }, fade);
  svgEl(doc, "stop", { class: "ts-stop-ink", offset: 1, "stop-opacity": 0 }, fade);
  const mask = svgEl(doc, "mask", { id: ids.mask, class: "ts-mask", "mask-type": "alpha", maskUnits: "userSpaceOnUse", x: -8000, y: -8000, width: 16000, height: 16000 }, defs);
  svgEl(doc, "rect", { x: -8000, y: -8000, width: 16000, height: 16000, fill: url(ids.fade) }, mask);

  const cyl = svgEl(doc, "linearGradient", { id: ids.cyl, x1: 0, y1: 0, x2: 1, y2: 0 }, defs);
  svgEl(doc, "stop", { class: "ts-stop-hi", offset: 0, "stop-opacity": 0.22 }, cyl);
  svgEl(doc, "stop", { class: "ts-stop-hi", offset: 0.32, "stop-opacity": 0.06 }, cyl);
  svgEl(doc, "stop", { class: "ts-stop-lo", offset: 0.62, "stop-opacity": 0 }, cyl);
  svgEl(doc, "stop", { class: "ts-stop-lo", offset: 1, "stop-opacity": 0.15 }, cyl);

  const sheen = svgEl(doc, "linearGradient", { id: ids.sheen, x1: 0, y1: 0, x2: 0, y2: 1 }, defs);
  svgEl(doc, "stop", { class: "ts-stop-hi", offset: 0, "stop-opacity": 0.2 }, sheen);
  svgEl(doc, "stop", { class: "ts-stop-hi", offset: 0.6, "stop-opacity": 0 }, sheen);

  const soft = svgEl(doc, "filter", { id: ids.soft, x: "-30%", y: "-30%", width: "160%", height: "160%" }, defs);
  svgEl(doc, "feGaussianBlur", { stdDeviation: 3.4 }, soft);
  const glow = svgEl(doc, "filter", { id: ids.glow, x: "-40%", y: "-40%", width: "180%", height: "180%" }, defs);
  svgEl(doc, "feGaussianBlur", { stdDeviation: 9 }, glow);

  for (const [id, size, cls] of [
    [ids.arrow, 9, "ts-arrowhead"],
    [ids.arrowSig, 10, "ts-arrowhead ts-sig"],
  ] as const) {
    const m = svgEl(doc, "marker", { id, viewBox: "0 0 10 10", refX: 8.4, refY: 5, markerWidth: size, markerHeight: size, markerUnits: "userSpaceOnUse", orient: "auto-start-reverse" }, defs);
    svgEl(doc, "path", { class: cls, d: "M1,1.3 L9,5 L1,8.7 Z" }, m);
  }

  const hatch = svgEl(doc, "pattern", { id: ids.hatch, patternUnits: "userSpaceOnUse", width: 5, height: 5, patternTransform: "rotate(63.43)" }, defs);
  svgEl(doc, "path", { class: "ts-hatch-line", d: "M0 0 L0 5" }, hatch);
  return { defs, fade };
}

/* ── shared pieces ───────────────────────────────────────────────────────────── */

/** A stroke glyph, upright, centred on (x, y), `size` px square. Unknown names draw the cube. */
export function glyph(doc: Document, name: string, x: number, y: number, size: number, parent: Element): SVGGElement {
  const k = size / 24;
  const g = svgEl(doc, "g", { class: "ts-glyph", transform: `translate(${r2(x - size / 2)} ${r2(y - size / 2)}) scale(${r2(k)})`, "stroke-width": r2(1.9 / k) }, parent);
  for (const [tag, attrs] of glyphShapes(name)) svgEl(doc, tag, attrs as Attrs, g);
  return g;
}

/** Shadow, background and text of a pill, centred on the group's origin. */
export function pillParts(doc: Document, g: Element, w: number, text: string, fs: number = PILL_FONT): void {
  const x = r2(-w / 2);
  const y = -PILL_H / 2;
  svgEl(doc, "rect", { class: "ts-pill-sh", x, y: y + 2, width: r2(w), height: PILL_H, rx: r2(PILL_H / 2) }, g);
  svgEl(doc, "rect", { class: "ts-pill-bg", x, y, width: r2(w), height: PILL_H, rx: r2(PILL_H / 2) }, g);
  svgText(doc, { x: 0, y: r2(fs * 0.36), "font-size": r2(fs) }, text, g);
}

/**
 * A pill group at (x, y). Its parts sit in an inner group, so an entrance can fade the inside
 * while classes on the outer group (`ts-off`) still decide whether it shows at all.
 */
export function pill(doc: Document, parent: Element, x: number, y: number, w: number, text: string, cls: string, fs: number = PILL_FONT): SVGGElement {
  const g = svgEl(doc, "g", { class: `ts-pill ${fsClass(fs)} ${cls}`, transform: `translate(${r2(x)} ${r2(y)})`, "aria-hidden": "true" }, parent);
  pillParts(doc, svgEl(doc, "g", { class: "ts-pill-in" }, g), w, text, fs);
  return g;
}

/** A rounded diamond on the ground around an entity (rings, spotlight, focus). */
export function ringPath(e: Entity, pad = 0.75, r = 9): string {
  const a = e.s / 2 + pad;
  return roundPoly([iso(e.wx - a, e.wy - a), iso(e.wx + a, e.wy - a), iso(e.wx + a, e.wy + a), iso(e.wx - a, e.wy + a)], r);
}

const fmt = (n: number) => Number(n).toLocaleString("en-US");

/** Everything the block says visually, for a screen reader. */
export function entityAria(e: Entity): string {
  if (e.node.aria) return e.node.aria;
  if (e.file) {
    const f = e.file;
    const parts = [f.path];
    if (typeof f.lines === "number") parts.push(`${fmt(f.lines)} lines`);
    if (f.purpose) parts.push(f.purpose);
    return parts.join(", ");
  }
  const parts = [e.label];
  if (e.type === "service") parts.push("external service");
  else if (e.type === "db") parts.push("data store");
  if (e.type !== "service" && typeof e.node.files === "number") parts.push(`${e.node.files} file${e.node.files === 1 ? "" : "s"}`);
  if (e.tag) parts.push(e.tag);
  return parts.join(", ");
}

/* ── entities ────────────────────────────────────────────────────────────────── */

function entityParts(doc: Document, e: Entity, g: SVGGElement, ids: DefIds): { lift: SVGGElement; shadow: SVGElement } {
  if (e.type === "db") {
    const [cx, cy] = e.base;
    const { rx, ry, h } = e;
    const ty = cy - h;
    const shadow = svgEl(doc, "ellipse", { class: "ts-shadow", cx: r2(cx), cy: r2(cy + 5), rx: r2(rx), ry: r2(ry), filter: url(ids.soft) }, g);
    const lift = svgEl(doc, "g", { class: "ts-lift" }, g);
    const lin = svgEl(doc, "g", { class: "ts-lift-in" }, lift);
    const body = `M${r2(cx - rx)},${r2(ty)} L${r2(cx - rx)},${r2(cy)} A${r2(rx)},${r2(ry)} 0 0 0 ${r2(cx + rx)},${r2(cy)} L${r2(cx + rx)},${r2(ty)} A${r2(rx)},${r2(ry)} 0 0 0 ${r2(cx - rx)},${r2(ty)} Z`;
    svgEl(doc, "path", { class: "ts-glow", d: body, filter: url(ids.glow) }, lin);
    svgEl(doc, "path", { class: "ts-sil", d: body }, lin);
    svgEl(doc, "path", { class: "ts-cyl-shade", d: body, fill: url(ids.cyl) }, lin);
    svgEl(doc, "path", { class: "ts-edge", d: `M${r2(cx - rx)},${r2(ty + 7)} A${r2(rx)},${r2(ry)} 0 0 0 ${r2(cx + rx)},${r2(ty + 7)}` }, lin);
    svgEl(doc, "ellipse", { class: "ts-ft", cx: r2(cx), cy: r2(ty), rx: r2(rx), ry: r2(ry) }, lin);
    svgEl(doc, "path", { class: "ts-bevel", d: `M${r2(cx - rx * 0.8)},${r2(ty + ry * 0.62)} A${r2(rx)},${r2(ry)} 0 0 0 ${r2(cx + rx * 0.8)},${r2(ty + ry * 0.62)}`, transform: "translate(0 1.6)" }, lin);
    svgEl(doc, "path", { class: "ts-outline", d: body }, lin);
    svgEl(doc, "ellipse", { class: "ts-outline", cx: r2(cx), cy: r2(ty), rx: r2(rx), ry: r2(ry) }, lin);
    glyph(doc, e.glyph, cx, ty, 17, lin);
    const mid = cy - h / 2 + ry + 3;
    e.lines.forEach((ln, i) => {
      svgText(doc, { class: `ts-nlabel ts-small ${fsClass(12.5)}`, x: r2(cx), y: r2(mid + (i - (e.lines.length - 1) / 2) * 14.5 + 4.4) }, ln, lin);
    });
    return { lift, shadow };
  }
  const bg = e.box;
  if (!bg) throw new Error(`entity ${e.id} has no geometry`);
  const rr = [4, 3, 3, 4, 3, 3];
  const shadow = svgEl(doc, "path", { class: "ts-shadow", d: roundPoly(bg.floor.map(([x, y]): Pt => [x, y + 5]), 7), filter: url(ids.soft) }, g);
  const lift = svgEl(doc, "g", { class: "ts-lift" }, g);
  const lin = svgEl(doc, "g", { class: "ts-lift-in" }, lift);
  const sil = roundPoly(bg.sil, rr);
  svgEl(doc, "path", { class: "ts-glow", d: sil, filter: url(ids.glow) }, lin);
  svgEl(doc, "path", { class: "ts-sil", d: sil }, lin);
  svgEl(doc, "path", { class: "ts-fr", d: roundPoly(bg.right, [2, 3, 4, 4]) }, lin);
  svgEl(doc, "path", { class: "ts-side-sheen", d: sil, fill: url(ids.sheen) }, lin);
  const topCorners = [4, 3, 3, 3];
  svgEl(doc, "path", { class: "ts-ft", d: roundPoly(bg.top, topCorners) }, lin);
  svgEl(doc, "path", { class: "ts-top-sheen", d: roundPoly(bg.top.map(([x, y], i): Pt => [x, y + (i === 0 ? 2 : 0)]), topCorners) }, lin);
  const ridge = roundLine([bg.A2, bg.B2, bg.C2], 3);
  svgEl(doc, "path", { class: "ts-bevel", d: ridge, transform: "translate(0 1.4)" }, lin);
  svgEl(doc, "path", { class: "ts-edge", d: `${ridge} M${r2(bg.B2[0])},${r2(bg.B2[1] + 3)} L${r2(bg.B[0])},${r2(bg.B[1] - 5)}` }, lin);
  svgEl(doc, "path", { class: "ts-outline", d: sil }, lin);
  if (e.type === "device" && e.screen) {
    const sc = e.screen;
    svgEl(doc, "path", { class: "ts-edge ts-keys", d: roundPoly(sc.keys, 3) }, lin);
    svgEl(doc, "path", { class: "ts-edge ts-stand", d: `M${r2(sc.stand[0][0])},${r2(sc.stand[0][1])} L${r2(sc.stand[1][0])},${r2(sc.stand[1][1])}` }, lin);
    svgEl(doc, "path", { class: "ts-bezel", d: roundPoly(sc.outer, 3) }, lin);
    svgEl(doc, "path", { class: "ts-screen", d: roundPoly(sc.inner, 2) }, lin);
    for (const [p, q] of sc.ui) svgEl(doc, "path", { class: "ts-ui", d: `M${r2(p[0])},${r2(p[1])} L${r2(q[0])},${r2(q[1])}` }, lin);
    return { lift, shadow };
  }
  const tc = iso(e.wx, e.wy, e.h);
  if (e.file) {
    if (e.lang) svgText(doc, { class: `ts-lang ${fsClass(10)}`, x: r2(tc[0]), y: r2(tc[1] + 3) }, e.lang, lin);
  } else glyph(doc, e.glyph, tc[0], tc[1] - 1, e.s >= 4.5 ? 23 : 21, lin);
  const mid = e.base[1] - e.h / 2 + 3;
  const cls = e.file ? `ts-nlabel ts-file ${fsClass(11.5)}` : `ts-nlabel ${fsClass(14)}`;
  e.lines.forEach((ln, i) => {
    svgText(doc, { class: cls, x: r2(e.base[0]), y: r2(mid + (i - (e.lines.length - 1) / 2) * LINE_H + 4.5) }, ln, lin);
  });
  return { lift, shadow };
}

/* ── the scene ───────────────────────────────────────────────────────────────── */

export interface MapLayers {
  floor: SVGGElement;
  trail: SVGGElement;
  links: SVGGElement;
  packets: SVGGElement;
  ents: SVGGElement;
  xray: SVGGElement;
  labels: SVGGElement;
}

export interface EntityEls {
  el: SVGGElement;
  lift: SVGGElement;
  shadow: SVGElement;
  pill: SVGGElement | null;
}

export interface LinkEls {
  el: SVGPathElement;
  xray: SVGPathElement;
  trail: SVGPathElement;
  label: SVGGElement;
}

export interface RenderedMap {
  P: MapScene;
  ents: Map<string, EntityEls>;
  links: Map<string, LinkEls>;
  /** Badges and waypoints, redrawn by every visual state. */
  marks: SVGGElement;
  /** Entities in reading order (left to right on screen, then top to bottom). */
  reading: string[];
}

export function renderMap(doc: Document, L: MapLayers, P: MapScene, ids: DefIds): RenderedMap {
  for (const layer of Object.values(L)) clearEl(layer);
  const links = new Map<string, LinkEls>();
  for (const l of P.links) {
    const trail = svgEl(doc, "path", { class: "ts-trail", d: l.d }, L.trail);
    const el = svgEl(doc, "path", { class: `ts-link ts-lt-${l.type}`, d: l.d, "marker-end": url(ids.arrow), "marker-start": l.both ? url(ids.arrow) : null }, L.links);
    svgEl(doc, "path", { class: "ts-link-hit", d: l.d, "data-link": l.id }, L.links);
    const xray = svgEl(doc, "path", { class: "ts-xray", d: l.d }, L.xray);
    // like every pill, hidden from screen readers: a hidden label keeps its old text, and the
    // labels shown are read in the aria-labels of the entities they join (applyVisuals)
    const label = svgEl(doc, "g", { class: `ts-pill ts-off ts-tone-${l.type === "import" ? "import" : "link"} ${fsClass(l.type === "import" ? PILL_FONT * 0.95 : PILL_FONT)}`, "data-link": l.id, "aria-hidden": "true" }, L.labels);
    links.set(l.id, { el, xray, trail, label });
  }
  const ents = new Map<string, EntityEls>();
  // painter's order: far (top of the screen) first
  const sorted = [...P.ents].sort((a, b) => a.wx - a.wy - (b.wx - b.wy));
  for (const e of sorted) {
    const g = svgEl(doc, "g", {
      class: `ts-ent ts-k-${e.type} ts-c${e.cat}`,
      "data-kind": "entity",
      "data-id": e.id,
      role: "button",
      tabindex: -1,
      "aria-label": entityAria(e),
    }, L.ents);
    const { lift, shadow } = entityParts(doc, e, g, ids);
    ents.set(e.id, { el: g, lift, shadow, pill: null });
  }
  for (const e of P.ents) {
    if (!e.pill) continue;
    const g = pill(doc, L.labels, e.pill.x, e.pill.y, e.pill.w, e.pill.text, `ts-tone-${e.pill.tone}`);
    g.setAttribute("data-ent", e.id);
    const rec = ents.get(e.id);
    if (rec) rec.pill = g;
  }
  const marks = svgEl(doc, "g", { class: "ts-marks" }, L.labels);
  const reading = [...P.ents].sort((a, b) => a.base[0] - b.base[0] || a.base[1] - b.base[1]).map((e) => e.id);
  return { P, ents, links, marks, reading };
}
