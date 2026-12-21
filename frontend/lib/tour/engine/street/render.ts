/**
 * Draws a street, stands or ripple model into the engine's depth layer. Layout comes from the
 * model (plan units); this file projects it, builds the SVG with createElementNS / textContent,
 * and applies the per-step classes. Timing (entrance, packet hop, rings) lives in the engine.
 */
import { clearEl, svgEl, svgText } from "../dom";
import { bboxOf, iso, r2, roundLine, roundPoly, UNIT, unionBox } from "../geometry";
import { catSlot, PILL_FONT, PILL_TEXT_MAX } from "../layout";
import { fsClass, pillParts, url, type DefIds } from "../render";
import { fitW, textW } from "../text";
import type { Box, CallsModel, DepthModel, Pt, RippleTower, StreetBlock, StreetItem, StreetStub } from "../types";
import { BH, DEPTH, LH, STEP, callText, tagText } from "./model";

/** A box in plan space, projected: corners, faces and its plan extent. */
export interface Geom3 {
  A: Pt;
  B: Pt;
  C: Pt;
  D: Pt;
  A2: Pt;
  B2: Pt;
  C2: Pt;
  D2: Pt;
  sil: Pt[];
  top: Pt[];
  left: Pt[];
  right: Pt[];
  floor: Pt[];
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  z0: number;
  h: number;
}

export function geom3(x0: number, x1: number, y0: number, y1: number, z0: number, h: number): Geom3 {
  const A = iso(x0, y0, z0);
  const B = iso(x1, y0, z0);
  const C = iso(x1, y1, z0);
  const D = iso(x0, y1, z0);
  const A2 = iso(x0, y0, z0 + h);
  const B2 = iso(x1, y0, z0 + h);
  const C2 = iso(x1, y1, z0 + h);
  const D2 = iso(x0, y1, z0 + h);
  return { A, B, C, D, A2, B2, C2, D2, sil: [D2, C2, C, B, A, A2], top: [D2, C2, B2, A2], left: [A2, B2, B, A], right: [B2, C2, C, B], floor: [A, B, C, D], x0, x1, y0, y1, z0, h };
}

/** A street or stands block (stubs are inset and lower). */
export function itemGeom(b: StreetItem): Geom3 {
  const inset = b.stub ? 1.6 : 0;
  return geom3(b.x0, b.x0 + b.w, inset, DEPTH - inset, b.layer * LH, b.stub ? BH * 0.75 : BH);
}

export function towerGeom(t: RippleTower): Geom3 {
  return geom3(t.x0, t.x0 + t.w, t.y0, t.y0 + t.d, t.z, t.h);
}

/** Truncate to fit `px` at about `cw` px per character (10 px mono). */
export function fitText(s: string, px: number, cw = 6.05): string {
  if (s.length * cw <= px) return s;
  if (px < cw * 3) return "";
  return s.slice(0, Math.max(1, Math.floor(px / cw) - 1)) + "…";
}

/** Where the packet stands on a block: a caller's exposed step, or the front of a leaf. */
export function packetSpot(b: StreetBlock): Pt {
  const g = itemGeom(b);
  const kids = b.visibleKids.length > 0;
  return iso(kids ? b.x0 + STEP / 2 : b.x0 + b.w / 2, kids ? DEPTH * 0.5 : DEPTH - 1.1, g.z0 + g.h);
}

/** What a stub says. */
export function stubText(kind: StreetStub["stub"], count: number, long = false): string {
  if (kind === "gap") return long ? `${count} call${count === 1 ? "" : "s"} not followed` : `${count} not followed`;
  if (kind === "more") return long ? `+${count} more beyond this floor` : `+${count} more`;
  if (kind === "rest") return long ? `+${count} more stand on this, not drawn` : `+${count} more`;
  return `+${count} deeper`;
}

/* ── drawing ─────────────────────────────────────────────────────────────────── */

export interface DepthLayers {
  root: SVGGElement;
  floor: SVGGElement;
  ents: SVGGElement;
  top: SVGGElement;
  pills: SVGGElement;
}

export interface DrawnItem {
  key: string;
  el: SVGGElement;
  lift: SVGGElement | null;
  geom: Geom3;
  /** Symbol index (street and stands blocks and stubs). */
  sym: number | null;
  /** Ripple towers. */
  path: string | null;
  isStub: boolean;
  /** Everything the block says, for a screen reader. */
  aria: string;
  /** Mouse hover pill. */
  hover: string;
}

export interface DrawnDepth {
  kind: DepthModel["kind"];
  key: string;
  /** The model last applied (same layout as the one drawn). */
  model: DepthModel;
  items: Map<string, DrawnItem>;
  /** Draw order: layer, then far to near. */
  list: DrawnItem[];
  box: Box;
  packet: SVGGElement | null;
  pktAt: Pt | null;
  pktKey: string | null;
  curPill: SVGGElement | null;
  hoverPill: SVGGElement | null;
}

function boxParts(doc: Document, g: Geom3, parent: SVGGElement, ids: DefIds, shadow: boolean, hatch: boolean): SVGGElement {
  if (shadow) svgEl(doc, "path", { class: "ts-shadow", d: roundPoly(g.floor.map(([x, y]): Pt => [x, y + 4]), 5), filter: url(ids.soft) }, parent);
  const lift = svgEl(doc, "g", { class: "ts-lift" }, parent);
  const lin = svgEl(doc, "g", { class: "ts-lift-in" }, lift);
  const sil = roundPoly(g.sil, 4);
  svgEl(doc, "path", { class: "ts-glow", d: sil, filter: url(ids.glow) }, lin);
  svgEl(doc, "path", { class: "ts-sil", d: sil }, lin);
  svgEl(doc, "path", { class: "ts-fr", d: roundPoly(g.right, 3) }, lin);
  if (hatch) svgEl(doc, "path", { class: "ts-hatch", d: roundPoly(g.left, 2), fill: url(ids.hatch) }, lin);
  svgEl(doc, "path", { class: "ts-ft", d: roundPoly(g.top, 4) }, lin);
  svgEl(doc, "path", { class: "ts-edge", d: roundLine([g.A2, g.B2, g.C2], 4) }, lin);
  svgEl(doc, "path", { class: "ts-outline", d: sil }, lin);
  return lift;
}

/** Text lying on a top face, running along plan y. */
function topText(doc: Document, txt: string, x: number, y: number, z: number, cls: string, parent: Element): SVGTextElement {
  const c = iso(x, y, z);
  return svgText(doc, { class: cls, transform: `matrix(0.894 -0.447 0.894 0.447 ${r2(c[0])} ${r2(c[1])})`, "dominant-baseline": "central" }, txt, parent);
}

/** Text lying on the ground, running along plan x. */
function floorText(doc: Document, txt: string, x: number, y: number, cls: string, parent: Element): SVGTextElement {
  const c = iso(x, y, 0);
  return svgText(doc, { class: cls, transform: `matrix(0.894 0.447 -0.894 0.447 ${r2(c[0])} ${r2(c[1])})` }, txt, parent);
}

function flag(doc: Document, g: Geom3, parent: Element): void {
  const base = iso(g.x0 + 0.5, g.y1 - 1.2, g.z0 + g.h);
  const top: Pt = [base[0], base[1] - 22];
  svgEl(doc, "path", { class: "ts-pole", d: `M${r2(base[0])},${r2(base[1])} L${r2(top[0])},${r2(top[1])}` }, parent);
  svgEl(doc, "path", { class: "ts-flag", d: `M${r2(top[0])},${r2(top[1])} l11,3.6 l-11,3.6 Z` }, parent);
}

function streetPacket(doc: Document, parent: Element): SVGGElement {
  const s = 0.42;
  const h = 9;
  const p = (x: number, y: number, z: number) => iso(x, y, z).map(r2).join(",");
  const g = svgEl(doc, "g", { class: "ts-spkt", "aria-hidden": "true" }, parent);
  svgEl(doc, "polygon", { class: "ts-s", points: [p(-s, -s, h), p(s, -s, h), p(s, -s, 0), p(-s, -s, 0)].join(" ") }, g);
  svgEl(doc, "polygon", { class: "ts-s ts-r", points: [p(s, -s, h), p(s, s, h), p(s, s, 0), p(s, -s, 0)].join(" ") }, g);
  svgEl(doc, "polygon", { class: "ts-s ts-t", points: [p(-s, -s, h), p(s, -s, h), p(s, s, h), p(-s, s, h)].join(" ") }, g);
  return g;
}

const fmt = (n: number) => Number(n).toLocaleString("en-US");

function blockAria(cm: CallsModel, b: StreetBlock, kind: "street" | "stands"): string {
  const s = cm.syms[b.sym];
  const parts = [callText(cm, b.sym)];
  if (s) {
    parts.push(cm.stageLabel(s.stage));
    parts.push(s.path ? `${s.path}:${s.l}` : `line ${s.l}`);
  }
  const tag = tagText(b.tag, b.via);
  if (tag) parts.push(tag);
  if (b.err && b.tag !== "error") parts.push("on an error path");
  if (b.rep) parts.push("same as above");
  if (b.back) parts.push("calls back into a function above it");
  if (b.endpoint) parts.push(kind === "street" && !b.parent && b.lot === "street" ? `handles ${b.endpoint}` : `endpoint ${b.endpoint}`);
  if (kind === "stands" && b.depth > 0) parts.push(`floor ${b.depth}`);
  return parts.join(", ");
}

/** Draw a depth model. The previous drawing is cleared. */
export function drawDepth(doc: Document, L: DepthLayers, model: DepthModel, ids: DefIds): DrawnDepth {
  for (const layer of [L.floor, L.ents, L.top, L.pills]) clearEl(layer);
  L.root.classList.remove("ts-veil");
  const cm = model.calls;
  const items = new Map<string, DrawnItem>();
  const list: DrawnItem[] = [];
  const boxes: Box[] = [];
  const zone = (x0: number, x1: number, y0: number, y1: number, label: string) => {
    const pts: Pt[] = [iso(x0, y0), iso(x1, y0), iso(x1, y1), iso(x0, y1)];
    svgEl(doc, "path", { class: "ts-zone", d: roundPoly(pts, 6) }, L.floor);
    floorText(doc, label, x0 + 0.3, y0 - 0.15, `ts-zone-label ${fsClass(11)}`, L.floor);
    boxes.push(bboxOf(pts));
  };

  if (model.kind === "ripple") {
    for (const p of model.plates) {
      const g = geom3(p.x0, p.x1, p.y0, p.y1, 0, 5);
      const el = svgEl(doc, "g", { class: `ts-ent ts-k-block ts-sb ts-plate ts-c${catSlot(cm.stageCat(p.stage))}`, "aria-hidden": "true" }, L.floor);
      boxParts(doc, g, el, ids, false, false);
      floorText(doc, cm.stageLabel(p.stage) + (p.hidden ? ` · +${p.hidden} more` : ""), p.x0 + 0.2, p.y0 - 0.5, `ts-zone-label ${fsClass(11)}`, L.floor);
      boxes.push(bboxOf(g.sil));
    }
    const towers = [...model.towers].sort((a, b) => a.x0 - a.y0 - (b.x0 - b.y0));
    for (const t of towers) {
      const g = towerGeom(t);
      const f = cm.files[t.file];
      const ring = t.ring == null ? "not reached" : t.ring === 0 ? "the file" : `ring ${t.ring}`;
      const aria = `${f.p}, ${fmt(f.n)} lines, ${cm.stageLabel(t.stage)}, ${ring}`;
      const el = svgEl(doc, "g", { class: `ts-ent ts-k-block ts-sb ts-tower ts-l0 ts-c${catSlot(cm.stageCat(t.stage))}`, "data-kind": "tower", "data-id": t.key, role: "img", "aria-label": aria }, L.ents);
      const lift = boxParts(doc, g, el, ids, false, false);
      const it: DrawnItem = { key: t.key, el, lift, geom: g, sym: null, path: f.p, isStub: false, aria, hover: f.p };
      items.set(t.key, it);
      list.push(it);
      boxes.push(bboxOf(g.sil));
    }
    return { kind: "ripple", key: model.key, model, items, list, box: unionBox(boxes) ?? [-100, -60, 100, 60], packet: null, pktAt: null, pktKey: null, curPill: null, hoverPill: null };
  }

  if (model.kind === "street") {
    if (model.lots.before) zone(model.lots.before[0] - 0.5, model.lots.before[1] + 0.5, -0.6, DEPTH + 0.6, "before the handler");
    zone(-0.5, model.root.w + 0.5, -0.6, DEPTH + 0.6, model.route.r);
    if (model.lots.after) zone(model.lots.after[0] - 0.5, model.lots.after[1] + 0.5, -0.6, DEPTH + 0.6, "after the response");
  } else {
    zone(-0.5, model.root.w + 0.5, -0.6, DEPTH + 0.6, `stands on ${cm.syms[model.target]?.n ?? "?"}`);
  }
  // painter's order: lower floors first, then far to near
  const sorted = [...model.blocks].sort((a, b) => a.layer - b.layer || a.x0 - b.x0);
  for (const b of sorted) {
    const g = itemGeom(b);
    const sym = cm.syms[b.sym];
    const cls = ["ts-ent", "ts-k-block", "ts-sb", `ts-c${catSlot(sym ? cm.stageCat(sym.stage) : 0)}`];
    let aria: string;
    let hover: string;
    if (b.stub) {
      cls.push("ts-stub", "ts-ghost");
      aria = stubText(b.stub, b.count, true);
      hover = aria;
    } else {
      if (b.layer === 0) cls.push("ts-l0");
      if (b.rep || b.back) cls.push("ts-ghost");
      if (b.err) cls.push("ts-err");
      aria = blockAria(cm, b, model.kind);
      hover = callText(cm, b.sym) + (b.endpoint && model.kind === "stands" ? ` · ${b.endpoint}` : "");
    }
    const el = svgEl(doc, "g", {
      class: cls.join(" "),
      "data-kind": "block",
      "data-id": b.key,
      role: b.stub ? "img" : "button",
      tabindex: b.stub ? null : -1,
      "aria-label": aria,
    }, L.ents);
    const lift = boxParts(doc, g, el, ids, b.layer === 0 && !b.stub, !b.stub && b.tag === "thread");
    const lin = lift.firstElementChild ?? lift;
    if (b.stub) {
      topText(doc, fitText(stubText(b.stub, b.count), (g.y1 - g.y0) * UNIT - 8), (g.x0 + g.x1) / 2, g.y0 + 0.35, g.z0 + g.h, `ts-sb-lab ${fsClass(10)}`, lin);
    } else {
      const n = sym?.n ?? "?";
      const name = b.rep ? `${n} · same as above` : b.back ? `↩ ${n}` : n;
      // a caller's name sits on its exposed step (its children start after it)
      topText(doc, fitText(name, (DEPTH - 0.8) * UNIT), b.caller ? b.x0 + STEP / 2 : b.x0 + b.w / 2, 0.45, g.z0 + g.h, `ts-sb-lab ${fsClass(10)}${b.caller ? " ts-cap" : ""}`, lin);
      if (b.endpoint && model.kind === "stands") flag(doc, g, el);
    }
    const it: DrawnItem = { key: b.key, el, lift, geom: g, sym: b.sym, path: null, isStub: !!b.stub, aria, hover };
    items.set(b.key, it);
    list.push(it);
    boxes.push(bboxOf(g.sil));
  }
  const packet = model.kind === "street" ? streetPacket(doc, L.top) : null;
  if (packet) packet.setAttribute("visibility", "hidden");
  return { kind: model.kind, key: model.key, model, items, list, box: unionBox(boxes) ?? [-100, -60, 100, 60], packet, pktAt: null, pktKey: null, curPill: null, hoverPill: null };
}

/** A pill above a block or tower (the current step, a hover). */
export function depthPill(doc: Document, L: DepthLayers, d: DrawnDepth, key: string, text: string, cls: string): SVGGElement | null {
  const it = d.items.get(key);
  if (!it) return null;
  const g = it.geom;
  let at: Pt;
  if (d.kind === "ripple") at = iso((g.x0 + g.x1) / 2, (g.y0 + g.y1) / 2, g.z0 + g.h + 26);
  else {
    const m = d.model;
    const b = m.kind !== "ripple" ? m.blocks.find((x) => x.key === key) : undefined;
    const caller = !!b && !b.stub && b.visibleKids.length > 0;
    at = iso(caller && b ? b.x0 + STEP / 2 : (g.x0 + g.x1) / 2, DEPTH * 0.55, g.z0 + g.h + (d.kind === "street" ? 30 : 26));
  }
  // the pill shows at most PILL_TEXT_MAX px; the block's aria-label carries the whole text
  const shown = fitW(text, PILL_TEXT_MAX, PILL_FONT, 600, "mono");
  const w = textW(shown, PILL_FONT, 600, "mono") + 18;
  const el = svgEl(doc, "g", { class: `ts-pill ts-tone-import ${fsClass(PILL_FONT)} ${cls}`, transform: `translate(${r2(at[0])} ${r2(at[1])})`, "aria-hidden": "true" }, L.pills);
  pillParts(doc, el, w, shown);
  return el;
}

/** Hidden from screen readers too: a step not reached yet, or a stack still veiled. */
function setHidden(el: Element, hidden: boolean): void {
  if (hidden) el.setAttribute("aria-hidden", "true");
  else el.removeAttribute("aria-hidden");
}

/** True when an item is drawn for screen readers (not ahead in predict mode, not under a veil). */
export function isReadable(it: DrawnItem): boolean {
  return it.el.getAttribute("aria-hidden") !== "true";
}

/** Per-step classes: current, seen, hidden ahead (predict), outlined, selected, veiled. */
export function applyDepthState(d: DrawnDepth, model: DepthModel, L: DepthLayers): void {
  d.model = model;
  if (model.kind === "street") {
    for (const it of d.list) {
      const k = model.indexOf(it.key);
      const block = !it.isStub;
      const ahead = model.reveal && k > model.maxSeen;
      const cur = block && k === model.step;
      const hlt = block && model.highlight != null && it.sym === model.highlight;
      it.el.classList.toggle("ts-cur", cur);
      it.el.classList.toggle("ts-seen", block && k >= 0 && k < model.step);
      it.el.classList.toggle("ts-ahead", ahead);
      it.el.classList.toggle("ts-hlt", hlt);
      // a step not reached in predict mode is faded and nameless: a screen reader skips it too
      it.el.setAttribute("aria-label", ahead ? "Hidden step" : hlt ? `${it.aria}, highlighted` : it.aria);
      setHidden(it.el, ahead);
      if (cur) it.el.setAttribute("aria-current", "step");
      else it.el.removeAttribute("aria-current");
    }
  } else if (model.kind === "stands") {
    for (const it of d.list) {
      const sel = !it.isStub && it.key === model.selected;
      it.el.classList.toggle("ts-cur", sel);
      if (!it.isStub) it.el.setAttribute("aria-pressed", String(sel));
      // under the veil only the foundation shows (the answer is the stack above it)
      setHidden(it.el, model.veil && !it.el.classList.contains("ts-l0"));
    }
    L.root.classList.toggle("ts-veil", model.veil);
  }
}
