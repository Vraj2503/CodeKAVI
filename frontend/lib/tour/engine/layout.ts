/**
 * Map layout: spec → measured entities → ELK layered layout in plan space (orthogonal routing)
 * → iso projection → clipped, rounded links → entity pills. Pure apart from the lazy ELK import;
 * a built scene holds no DOM, so it can be cached and drawn again.
 */
import type { ELK } from "elkjs/lib/elk-api";
import {
  UX,
  UY,
  bboxOf,
  clamp,
  clipEnd,
  clipStart,
  hit,
  hull,
  iso,
  pointAlong,
  polyLen,
  roundLine,
  roundLineSamples,
  segHitsRect,
} from "./geometry";
import { fitW, textW, wrap } from "./text";
import type { Box, LinkType, NodeType, Pt, SceneNode, SceneSpec, StageFile } from "./types";

/** px per plan unit handed to ELK. */
export const S = 10;
export const NODE_FONT = 14;
export const LINE_H = 16;
export const PILL_H = 20;
export const PILL_FONT = 11;
/** Widest text a pill shows, in px; longer text ends in an ellipsis (the full text is in an aria-label). */
export const PILL_TEXT_MAX = 240;

export interface BoxGeom {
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
}

export interface DeviceScreen {
  outer: Pt[];
  inner: Pt[];
  stand: [Pt, Pt];
  ui: [Pt, Pt][];
  keys: Pt[];
}

export interface Pill {
  x: number;
  y: number;
  w: number;
  text: string;
  tone: "ent" | "tag";
}

export interface Entity {
  id: string;
  label: string;
  type: NodeType;
  cat: number;
  glyph: string;
  tag: string | null;
  node: SceneNode;
  file: StageFile | null;
  lang: string;
  /** Footprint side in plan units. */
  s: number;
  /** Height in px. */
  h: number;
  /** Cylinder radius in plan units (db). */
  r: number;
  lines: string[];
  pillText: string | null;
  /** ELK position (plan units): u along the layers, v across. */
  u: number;
  v: number;
  /** Ground position: wx = v, wy = u. */
  wx: number;
  wy: number;
  base: Pt;
  box: BoxGeom | null;
  screen: DeviceScreen | null;
  rx: number;
  ry: number;
  hull: Pt[];
  topY: number;
  bottomY: number;
  bbox: Box;
  pill: Pill | null;
}

export interface Link {
  /** "L" + the edge's index in `spec.edges`. */
  id: string;
  from: string;
  to: string;
  label: string;
  back: string | null;
  both: boolean;
  type: LinkType;
  backType: LinkType;
  uv: Pt[] | null;
  pts: Pt[];
  d: string;
  samples: Pt[];
  len: number;
}

export interface MapScene {
  spec: SceneSpec;
  signature: string;
  ents: Entity[];
  links: Link[];
  byId: Map<string, Entity>;
  linkById: Map<string, Link>;
  /** Laid out without ELK, which failed: rough, so the engine doesn't cache it. */
  plain?: boolean;
}

const NODE_TYPES = new Set<NodeType>(["device", "block", "db", "service"]);
const LINK_TYPES = new Set<LinkType>(["http", "internal", "db", "event", "import", "file"]);

/** Categorical slot as a safe class suffix: an integer 0–8. */
export const catSlot = (c: unknown): number => (typeof c === "number" && Number.isFinite(c) ? clamp(Math.trunc(c), 0, 8) : 0);

let elkPromise: Promise<ELK> | null = null;

/** The ELK instance, imported on first use (≈1 MB, its own chunk). */
export function loadElk(): Promise<ELK> {
  if (!elkPromise) {
    elkPromise = import("elkjs/lib/elk.bundled.js").then(
      (m) => new m.default(),
      (err) => {
        elkPromise = null; // a failed chunk load may succeed on the next try
        throw err;
      },
    );
  }
  return elkPromise;
}

export function specSignature(spec: SceneSpec): string {
  return JSON.stringify([spec.key, spec.spacing, spec.nodes, spec.edges]);
}

/**
 * The entities and links of a spec without their words. Two specs with the same shape differ
 * only in labels, tags and sizes (the prose arrived), and keep their entity and link ids.
 */
export function specShape(spec: SceneSpec): string {
  return JSON.stringify([
    spec.stage ?? null,
    spec.nodes.map((n) => [n?.id, n?.type]),
    spec.edges.map((e) => [e?.source, e?.target, e?.type ?? null]),
  ]);
}

export function prepare(spec: SceneSpec): MapScene {
  const ents: Entity[] = [];
  const byId = new Map<string, Entity>();
  for (const n of spec.nodes) {
    if (!n || typeof n.id !== "string" || byId.has(n.id)) continue;
    const e: Entity = {
      id: n.id,
      label: String(n.label ?? n.id),
      type: NODE_TYPES.has(n.type) ? n.type : "block",
      cat: catSlot(n.cat),
      glyph: n.glyph || "",
      tag: n.tag || null,
      node: n,
      file: n.file || null,
      lang: n.lang || "",
      s: 3.4,
      h: typeof n.h === "number" && n.h > 0 ? n.h : 0,
      r: 0,
      lines: [],
      pillText: null,
      u: 0,
      v: 0,
      wx: 0,
      wy: 0,
      base: [0, 0],
      box: null,
      screen: null,
      rx: 0,
      ry: 0,
      hull: [],
      topY: 0,
      bottomY: 0,
      bbox: [0, 0, 0, 0],
      pill: null,
    };
    ents.push(e);
    byId.set(e.id, e);
  }
  const links: Link[] = [];
  spec.edges.forEach((ed, i) => {
    if (!ed || !byId.has(ed.source) || !byId.has(ed.target) || ed.source === ed.target) return;
    const type = ed.type && LINK_TYPES.has(ed.type) ? ed.type : "internal";
    links.push({
      id: `L${i}`,
      from: ed.source,
      to: ed.target,
      label: ed.label || "",
      back: ed.back || null,
      both: !!ed.back,
      type,
      backType: ed.backType && LINK_TYPES.has(ed.backType) ? ed.backType : type,
      uv: null,
      pts: [],
      d: "",
      samples: [],
      len: 0,
    });
  });
  return { spec, signature: specSignature(spec), ents, links, byId, linkById: new Map(links.map((l) => [l.id, l])) };
}

export function sizeEntities(P: MapScene): void {
  for (const e of P.ents) {
    const fileMode = !!e.file;
    if (e.type === "device") {
      e.s = 4.6;
      e.h = 11;
      e.lines = [e.label];
      e.pillText = e.label;
      continue;
    }
    if (e.type === "db") {
      const maxW = (r: number) => 2 * UX * Math.SQRT2 * r - 16;
      const w = Math.max(0, ...wrap(e.label, 12.5, maxW(1.85)).map((l) => textW(l, 12.5)));
      const r = clamp((w + 18) / (2 * UX * Math.SQRT2), 1.85, 2.9);
      e.r = r;
      e.s = 2 * r;
      e.h = 32;
      e.lines = wrap(e.label, 12.5, maxW(r));
      continue;
    }
    const fs = fileMode ? 11.5 : NODE_FONT;
    const fam = fileMode ? "mono" : "sans";
    const wt = fileMode ? 500 : 600;
    let s = fileMode ? 3.1 : 3.4;
    const first = fileMode ? [e.label] : wrap(e.label, fs, 28 * s - 20, 2, fam, wt);
    const w = Math.max(0, ...first.map((l) => textW(l, fs, wt, fam)));
    s = clamp(Math.ceil(((w + 20) / 28) * 4) / 4, fileMode ? 3.1 : 3.4, 5.4);
    e.s = s;
    e.lines = wrap(e.label, fs, 28 * s - 20, 2, fam, wt);
    if (e.type === "service") e.h = e.lines.length > 1 ? 44 : 34;
    else e.h = Math.max(e.h || 40, e.lines.length > 1 ? 48 : 40);
    if (fileMode) e.h = Math.max(typeof e.node.h === "number" ? e.node.h : 0, e.lines.length > 1 ? 40 : 32);
    e.h = Math.max(e.lines.length > 1 ? 38 : 26, e.h * 0.8);
  }
}

/** `alive()` false when the result comes back: someone gave up waiting, leave `P` alone. */
export async function layoutGraph(P: MapScene, alive: () => boolean = () => true): Promise<void> {
  const sp = P.spec.spacing;
  const elk = await loadElk();
  const res = await elk.layout({
    id: "root",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": "RIGHT",
      "elk.edgeRouting": "ORTHOGONAL",
      "elk.layered.layering.strategy": "NETWORK_SIMPLEX",
      "elk.layered.nodePlacement.strategy": "BRANDES_KOEPF",
      "elk.layered.crossingMinimization.strategy": "LAYER_SWEEP",
      "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
      "elk.layered.thoroughness": "20",
      "elk.separateConnectedComponents": "true",
      "elk.spacing.componentComponent": String(5 * S),
      "elk.spacing.nodeNode": String(sp.nodeNode * S),
      "elk.layered.spacing.nodeNodeBetweenLayers": String(sp.layers * S),
      "elk.spacing.edgeNode": String(1.3 * S),
      "elk.spacing.edgeEdge": String(0.95 * S),
      "elk.layered.spacing.edgeNodeBetweenLayers": String(1.3 * S),
      "elk.layered.spacing.edgeEdgeBetweenLayers": String(0.95 * S),
    },
    children: P.ents.map((e) => ({ id: e.id, width: e.s * S, height: e.s * S })),
    edges: P.links.map((l) => ({ id: l.id, sources: [l.from], targets: [l.to] })),
  });
  if (!alive()) return;
  for (const c of res.children || []) {
    const e = P.byId.get(c.id);
    if (!e) continue;
    e.u = ((c.x || 0) + (c.width || 0) / 2) / S;
    e.v = ((c.y || 0) + (c.height || 0) / 2) / S;
    e.wx = e.v;
    e.wy = e.u;
  }
  for (const re of res.edges || []) {
    const l = P.linkById.get(re.id);
    if (!l) continue;
    const sec = "sections" in re && re.sections ? re.sections[0] : undefined;
    l.uv = sec ? [sec.startPoint, ...(sec.bendPoints || []), sec.endPoint].map((p): Pt => [p.x / S, p.y / S]) : null;
  }
}

/**
 * The layout used when ELK can't run (its chunk didn't load, or it threw on this graph): each
 * entity one layer right of the entity that first reaches it, sources first, columns stacked in
 * spec order and centred; links run straight. Rough, but the map still shows.
 */
export function plainLayout(P: MapScene): void {
  const sp = P.spec.spacing;
  const out = new Map<string, string[]>();
  const entered = new Set<string>();
  for (const l of P.links) {
    const list = out.get(l.from);
    if (list) list.push(l.to);
    else out.set(l.from, [l.to]);
    entered.add(l.to);
  }
  const layer = new Map<string, number>();
  for (const e of [...P.ents.filter((x) => !entered.has(x.id)), ...P.ents]) {
    if (layer.has(e.id)) continue;
    layer.set(e.id, 0);
    const queue = [e.id];
    for (let i = 0; i < queue.length; i++) {
      const at = (layer.get(queue[i]) ?? 0) + 1;
      for (const to of out.get(queue[i]) ?? []) {
        if (layer.has(to)) continue;
        layer.set(to, at);
        queue.push(to);
      }
    }
  }
  const cols: Entity[][] = [];
  for (const e of P.ents) (cols[layer.get(e.id) ?? 0] ??= []).push(e);
  let u = 0;
  for (const col of cols) {
    if (!col?.length) continue;
    const w = Math.max(...col.map((e) => e.s));
    let v = -(col.reduce((a, e) => a + e.s, 0) + sp.nodeNode * (col.length - 1)) / 2;
    for (const e of col) {
      e.u = u + w / 2;
      e.v = v + e.s / 2;
      e.wx = e.v;
      e.wy = e.u;
      v += e.s + sp.nodeNode;
    }
    u += w + sp.layers;
  }
  for (const l of P.links) l.uv = null;
}

export function boxGeom(cx: number, cy: number, s: number, h: number): BoxGeom {
  const a = s / 2;
  const x0 = cx - a;
  const x1 = cx + a;
  const y0 = cy - a;
  const y1 = cy + a;
  const A = iso(x0, y0);
  const B = iso(x1, y0);
  const C = iso(x1, y1);
  const D = iso(x0, y1);
  const A2 = iso(x0, y0, h);
  const B2 = iso(x1, y0, h);
  const C2 = iso(x1, y1, h);
  const D2 = iso(x0, y1, h);
  return { A, B, C, D, A2, B2, C2, D2, sil: [D2, C2, C, B, A, A2], top: [D2, C2, B2, A2], left: [A2, B2, B, A], right: [B2, C2, C, B], floor: [A, B, C, D] };
}

function deviceScreen(e: Entity): DeviceScreen {
  const yb = e.wy + 0.75;
  const x0 = e.wx - 1.75;
  const x1 = e.wx + 1.75;
  const z0 = e.h + 5;
  const z1 = e.h + 38;
  const q = (xa: number, xb: number, za: number, zb: number): Pt[] => [iso(xa, yb, za), iso(xb, yb, za), iso(xb, yb, zb), iso(xa, yb, zb)];
  return {
    outer: q(x0, x1, z0, z1),
    inner: q(x0 + 0.22, x1 - 0.22, z0 + 3.5, z1 - 3.5),
    stand: [iso(e.wx, yb, e.h), iso(e.wx, yb, z0)],
    ui: [
      [iso(x0 + 0.55, yb, z1 - 10), iso(x0 + 2.2, yb, z1 - 10)],
      [iso(x0 + 0.55, yb, z1 - 16), iso(x1 - 0.6, yb, z1 - 16)],
      [iso(x0 + 0.55, yb, z1 - 22), iso(x1 - 1.1, yb, z1 - 22)],
    ],
    keys: [iso(e.wx - 1.6, e.wy - 1.75, e.h), iso(e.wx + 0.25, e.wy - 1.75, e.h), iso(e.wx + 0.25, e.wy + 0.35, e.h), iso(e.wx - 1.6, e.wy + 0.35, e.h)],
  };
}

export function geometry(P: MapScene): void {
  for (const e of P.ents) {
    const b = iso(e.wx, e.wy);
    e.base = b;
    if (e.type === "db") {
      const rx = UX * Math.SQRT2 * e.r;
      const ry = UY * Math.SQRT2 * e.r;
      const pts: Pt[] = [];
      for (let i = 0; i < 24; i++) {
        const t = (i / 24) * Math.PI * 2;
        pts.push([b[0] + rx * Math.cos(t), b[1] + ry * Math.sin(t)]);
        pts.push([b[0] + rx * Math.cos(t), b[1] - e.h + ry * Math.sin(t)]);
      }
      e.rx = rx;
      e.ry = ry;
      e.hull = hull(pts);
      e.topY = b[1] - e.h - ry;
      e.bottomY = b[1] + ry;
    } else {
      e.box = boxGeom(e.wx, e.wy, e.s, e.h);
      let pts = e.box.sil;
      if (e.type === "device") {
        e.screen = deviceScreen(e);
        pts = pts.concat(e.screen.outer);
      }
      e.hull = hull(pts);
      e.topY = Math.min(...pts.map((p) => p[1]));
      e.bottomY = e.box.B[1];
    }
    e.bbox = bboxOf(e.hull);
  }
}

export function route(P: MapScene): void {
  for (const l of P.links) {
    const a = P.byId.get(l.from);
    const b = P.byId.get(l.to);
    if (!a || !b) continue;
    const uv: Pt[] = l.uv && l.uv.length >= 2 ? l.uv.map((p): Pt => [p[0], p[1]]) : [[a.u, a.v], [b.u, b.v]];
    const extend = (pts: Pt[], e: Entity, atStart: boolean) => {
      const i = atStart ? 0 : pts.length - 1;
      const j = atStart ? 1 : pts.length - 2;
      const p = pts[i];
      const q = pts[j];
      const du = p[0] - q[0];
      const dv = p[1] - q[1];
      const L = Math.hypot(du, dv) || 1;
      pts[i] = [p[0] + (du / L) * (e.s / 2), p[1] + (dv / L) * (e.s / 2)];
    };
    extend(uv, a, true);
    extend(uv, b, false);
    let pts = uv.map(([u, v]) => iso(v, u, 0));
    pts = clipStart(pts, a.hull, 3);
    pts = clipEnd(pts, b.hull, l.both ? 3 : 4);
    if (polyLen(pts) < 10) pts = [a.base, b.base];
    l.pts = pts;
    l.d = roundLine(pts, 9);
    const s = roundLineSamples(pts, 9, 3);
    l.samples = s.samples;
    l.len = s.len;
  }
}

export function placeEntityPills(P: MapScene): void {
  const obstacles = P.ents.map((e): Box => [e.bbox[0] - 2, e.bbox[1] - 2, e.bbox[2] + 2, e.bbox[3] + 2]);
  const placed: Box[] = [];
  const free = (r: Box, skip: number) => !obstacles.some((o, i) => i !== skip && hit(r, o)) && !placed.some((p) => hit(r, p, 3));
  P.ents.forEach((e, i) => {
    e.pill = null;
    const full = e.pillText || e.tag;
    if (!full) return;
    const text = fitW(full, PILL_TEXT_MAX, PILL_FONT, 600);
    const w = textW(text, PILL_FONT, 600) + 18;
    const cx = e.base[0];
    const cands: Pt[] = e.type === "device" ? [[cx, e.bottomY + 16], [cx, e.topY - 14]] : [[cx, e.topY - PILL_H * 0.75]];
    const tone = e.type === "device" ? "ent" : "tag";
    for (const [x, y] of cands) {
      const r: Box = [x - w / 2, y - PILL_H / 2, x + w / 2, y + PILL_H / 2 + 2];
      if (free(r, i)) {
        e.pill = { x, y, w, text, tone };
        placed.push(r);
        break;
      }
    }
    if (!e.pill && e.type === "device") e.pill = { x: cands[0][0], y: cands[0][1], w, text, tone };
  });
}

export interface Spot {
  x: number;
  y: number;
  rect: Box;
  cost: number;
}

/** The cheapest place for a `w`×`h` label beside link `l`: off the blocks, the other labels and links. */
export function bestSpot(l: Link, w: number, h: number, obstacles: readonly Box[], placed: readonly Box[], others: readonly Link[], allowFar = false): Spot {
  let best: Spot | null = null;
  const L0 = polyLen(l.pts);
  const tiers: [number, number, number][] = allowFar
    ? [[1, 0, 1], [-1, 2, 1], [0, 7, 1], [1, 12, 2.3], [-1, 14, 2.3]]
    : [[1, 0, 1], [-1, 2, 1], [0, 7, 1]];
  for (const t of [0.5, 0.4, 0.6, 0.3, 0.7, 0.22, 0.78]) {
    const { p, dir } = pointAlong(l.pts, L0 * t);
    const nx = -dir[1];
    const ny = dir[0];
    const off = Math.abs((w / 2) * nx) + Math.abs((h / 2) * ny) + 4;
    for (const [k, pref, far] of tiers) {
      const sgn = ny >= 0 ? k : -k;
      const x = p[0] + nx * off * far * sgn;
      const y = p[1] + ny * off * far * sgn;
      const rect: Box = [x - w / 2, y - h / 2, x + w / 2, y + h / 2 + 2];
      let cost = pref + Math.abs(t - 0.5) * 22;
      for (const o of obstacles) if (hit(rect, o)) cost += 1000;
      for (const q of placed) if (hit(rect, q, 3)) cost += 1000;
      for (const m of others) {
        if (m === l) continue;
        for (let i = 1; i < m.pts.length; i++) if (segHitsRect(m.pts[i - 1], m.pts[i], rect)) cost += 26;
      }
      if (!best || cost < best.cost) best = { x, y, rect, cost };
    }
  }
  return best || { x: 0, y: 0, rect: [0, 0, 0, 0], cost: Infinity };
}

/** Bounding box of entities (and their pills); every entity when `ids` is absent. */
export function boxOf(P: MapScene, ids?: ReadonlySet<string> | null): Box {
  const boxes: Box[] = [];
  for (const e of P.ents) {
    if (ids && !ids.has(e.id)) continue;
    boxes.push(e.bbox);
    if (e.pill) boxes.push([e.pill.x - e.pill.w / 2, e.pill.y - 12, e.pill.x + e.pill.w / 2, e.pill.y + 14]);
  }
  if (!boxes.length) return [-100, -60, 100, 60];
  return [
    Math.min(...boxes.map((b) => b[0])),
    Math.min(...boxes.map((b) => b[1])),
    Math.max(...boxes.map((b) => b[2])),
    Math.max(...boxes.map((b) => b[3])),
  ];
}

/** How long a map waits for ELK (its chunk, then the layout) before drawing the plain layout. */
export const ELK_TIMEOUT_MS = 10_000;

/** ELK's layout, or the plain one when ELK fails or hangs: a map always comes back. */
async function layoutOrPlain(P: MapScene): Promise<void> {
  let late = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const job = layoutGraph(P, () => !late);
  job.catch(() => {}); // after a timeout its outcome no longer matters
  try {
    await Promise.race([
      job,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`ELK gave no layout in ${ELK_TIMEOUT_MS} ms`)), ELK_TIMEOUT_MS);
      }),
    ]);
  } catch (err) {
    late = true;
    console.warn("Tour map: ELK layout failed; drawing a plain layout instead", err);
    plainLayout(P);
    P.plain = true;
  } finally {
    clearTimeout(timer);
  }
}

/** The whole pipeline. Needs ELK (lazy import), no DOM. Without ELK it falls back to `plainLayout`. */
export async function buildScene(spec: SceneSpec): Promise<MapScene> {
  const P = prepare(spec);
  sizeEntities(P);
  if (P.ents.length) await layoutOrPlain(P);
  geometry(P);
  route(P);
  placeEntityPills(P);
  return P;
}
