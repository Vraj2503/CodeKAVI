/**
 * The call street (C1), what stands on a function (C2) and the file ripple, as pure data.
 *
 * CALLS v1 → `CallsModel` (indexed once per payload) → a street, stands or ripple model holding
 * the blocks in reading order with their layout (plan units). Nothing here touches the DOM, so
 * the side panel can build from the same model the engine draws, and the phone (no canvas) can
 * use it on its own.
 */
import type {
  CallEdge,
  CallsData,
  CallsFileInfo,
  CallsModel,
  CallsModelOptions,
  CallsNode,
  CallsRef,
  CallsRoute,
  CallsSymbol,
  InsideCall,
  Lot,
  RippleModel,
  RippleNote,
  RipplePlate,
  RippleTower,
  StandsData,
  StandsModel,
  StandsOptions,
  StandsParent,
  StreetBlock,
  StreetItem,
  StreetModel,
  StreetState,
  StreetStub,
} from "../types";

/* ── layout constants (plan units; px for heights) ───────────────────────────── */

/** Width of a block that nothing stands on. */
export const LEAF = 2.0;
/** The exposed step at a caller's left, where its name and the packet sit. */
export const STEP = 1.05;
export const GAP = 0.18;
/** Depth of every block (plan y). */
export const DEPTH = 10;
/** Height of one floor, px. */
export const LH = 24;
/** Block height, px. */
export const BH = 20;
/** Space between the lots (before the handler · the handler · after the response). */
export const LOT = 3.4;
export const STUB = 1.1;
/** Floors drawn before the rest collapses into a "+N deeper" stub. */
export const MAXL = 8;
/** Floors a stack draws above its slab. */
export const STANDS_FLOORS = 4;
/**
 * A stack draws at most this many callers on one block, and this many blocks in all (nearest
 * floors first); the rest are counted on "+N more" stubs. A function three thousand others stand
 * on still draws in a moment. The panel lists every floor and endpoint.
 */
export const STANDS_MAX_KIDS = 24;
export const STANDS_MAX_BLOCKS = 160;
/** Playback: one step every… (the chrome runs the timer). */
export const STREET_PLAY_MS = 1500;
export const STREET_PLAY_MS_REDUCED = 2400;
/** The ripple: towers per plate, rings lit, cell and tower size. */
export const RIPPLE = { CELL: 2.2, TOWER: 1.5, PER_PLATE: 36, PLATE_GAP: 3.2, MAX_RING: 3 } as const;

const TAGS = new Map<string, string>([
  ["thread", "in a thread"],
  ["after", "after the response"],
  ["background", "in the background"],
  ["before", "before the handler"],
  ["later", "runs later"],
  ["error", "on an error path"],
]);

/** What a call tag says: "in a thread", "via BackgroundTasks". Unknown tags read as themselves. */
export function tagText(tag: string | null | undefined, via?: string | null): string {
  if (!tag) return "";
  if (tag === "via") return via ? `via ${via}` : "via";
  return TAGS.get(tag) ?? tag;
}

/** `name()` for a function, `Name` for a class. */
export function callText(cm: CallsModel, sym: number): string {
  const s = cm.syms[sym];
  if (!s) return "?";
  return s.k === "class" ? s.n : `${s.n}()`;
}

/* ── the call-data model ─────────────────────────────────────────────────────── */

const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isIdx = (v: unknown, n: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= 0 && v < n;
const lineList = (v: unknown): number[] => (Array.isArray(v) ? v.filter(isNum) : []);
const strOrNull = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const own = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);
const EMPTY: ReadonlySet<string> = new Set();

/** Index a CALLS payload. Do it once per payload (memoise on the data object). */
export function buildCallsModel(data: CallsData, opts: CallsModelOptions): CallsModel {
  const rawFiles = Array.isArray(data.files) ? data.files : [];
  const files: CallsFileInfo[] = rawFiles.map((f, i) => {
    const p = String(f?.p ?? "");
    return { i, p, n: isNum(f?.n) ? f.n : 0, imp: Array.isArray(f?.imp) ? (f.imp as readonly unknown[]).filter((x): x is number => isIdx(x, rawFiles.length)) : [], stage: opts.stageOf(p) };
  });
  const rawSyms = Array.isArray(data.syms) ? data.syms : [];
  const syms: CallsSymbol[] = rawSyms.map((s, i) => {
    const f = isIdx(s?.f, files.length) ? files[s.f] : null;
    const path = f ? f.p : "";
    const n = String(s?.n ?? "");
    return { ...s, f: f ? f.i : -1, n, k: String(s?.k ?? "function"), l: isNum(s?.l) ? s.l : 0, e: isNum(s?.e) ? s.e : 0, i, path, stage: f ? f.stage : "", id: `${path}::${n}` };
  });
  const out: CallEdge[][] = syms.map(() => []);
  const inn: CallEdge[][] = syms.map(() => []);
  for (const c of Array.isArray(data.calls) ? data.calls : []) {
    if (!Array.isArray(c)) continue;
    const [a, b, lines, tag, via] = c;
    if (!isIdx(a, syms.length) || !isIdx(b, syms.length)) continue;
    const ln = lineList(lines);
    out[a].push({ s: b, lines: ln, tag: strOrNull(tag), via: strOrNull(via) });
    inn[b].push({ s: a, lines: ln, tag: strOrNull(tag), via: strOrNull(via) });
  }
  for (const list of inn) list.sort((x, y) => x.s - y.s);
  const routes = (Array.isArray(data.routes) ? data.routes : []).filter(
    (r) => r && typeof r.r === "string" && isIdx(r.h, syms.length) && r.tree && isIdx(r.tree.s, syms.length),
  );
  const byRoute = new Map<string, CallsRoute>();
  const routeOf = new Map<number, string>();
  for (const r of routes) {
    if (!byRoute.has(r.r)) byRoute.set(r.r, r);
    if (!routeOf.has(r.h)) routeOf.set(r.h, r.r);
  }
  const byId = new Map<string, CallsSymbol>();
  for (const s of syms) if (!byId.has(s.id)) byId.set(s.id, s);
  const fileIdx = new Map<string, number>();
  for (const f of files) if (!fileIdx.has(f.p)) fileIdx.set(f.p, f.i);
  return {
    data,
    sha: String(data.sha ?? ""),
    truncated: !!data.truncated,
    files,
    syms,
    out,
    inn,
    routes,
    byRoute,
    routeOf,
    byId,
    fileIdx,
    gaps: data.gaps && typeof data.gaps === "object" ? data.gaps : {},
    stageCat: opts.stageCat,
    stageLabel: opts.stageLabel ?? ((id) => id),
    stageOrder: opts.stageOrder ?? [],
  };
}

/* ── blocks ──────────────────────────────────────────────────────────────────── */

type RawNode = CallsNode | (CallsRef & Partial<Pick<CallsNode, "k" | "i" | "m" | "g" | "b" | "rep" | "from">>);

function mkBlock(cm: CallsModel, raw: RawNode, lot: Lot, depth: number, parentErr: boolean, key: string, parent: StreetBlock | null): StreetBlock {
  const n = cm.syms.length;
  const tag = strOrNull(raw.t);
  const inside: InsideCall[] = Array.isArray(raw.i)
    ? (raw.i as readonly (CallsRef | number)[]).flatMap((x): InsideCall[] => {
        if (typeof x === "number") return isIdx(x, n) ? [{ sym: x, lines: [], tag: null, via: null }] : [];
        return x && isIdx(x.s, n) ? [{ sym: x.s, lines: lineList(x.l), tag: strOrNull(x.t), via: strOrNull(x.v) }] : [];
      })
    : [];
  const makes = Array.isArray(raw.m)
    ? raw.m.map((x) => (typeof x === "number" ? x : x?.s)).filter((s): s is number => isIdx(s, n))
    : [];
  const gapsNamed = Array.isArray(raw.g) ? raw.g.filter((x): x is string => typeof x === "string") : null;
  const gapKey = String(raw.s);
  const gapNames = gapsNamed ?? (own(cm.gaps, gapKey) && Array.isArray(cm.gaps[gapKey]) ? cm.gaps[gapKey].filter((x) => typeof x === "string") : []);
  return {
    key,
    sym: raw.s,
    lines: lineList(raw.l),
    tag,
    via: strOrNull(raw.v),
    lot,
    depth,
    err: parentErr || tag === "error",
    rep: !!raw.rep,
    back: !!raw.b,
    same: false,
    inside,
    insideCount: Array.isArray(raw.i) ? inside.length : isNum(raw.i) ? Math.max(0, raw.i) : 0,
    makes,
    gaps: gapsNamed ? gapsNamed.length : isNum(raw.g) ? Math.max(0, raw.g) : 0,
    gapNames,
    from: isIdx(raw.from, n) ? raw.from : null,
    more: 0,
    rest: 0,
    deep: 0,
    caller: false,
    endpoint: null,
    kids: [],
    visibleKids: [],
    errKids: 0,
    parent,
    x0: 0,
    w: LEAF,
    layer: 0,
  };
}

interface Toggles {
  unfold: ReadonlySet<string>;
  errOpen: ReadonlySet<string>;
  allErr: boolean;
}
const NO_TOGGLES: Toggles = { unfold: EMPTY, errOpen: EMPTY, allErr: true };

function visKids(cm: CallsModel, b: StreetBlock, t: Toggles): StreetBlock[] {
  const open = t.allErr || t.errOpen.has(b.key);
  let ks = b.kids.filter((k) => !k.err || open);
  if (t.unfold.has(b.key) && b.inside.length) {
    const extra = b.inside
      .map((x, j) => {
        const e = mkBlock(cm, { s: x.sym, l: x.lines, t: x.tag, v: x.via }, b.lot, b.depth + 1, b.err, `${b.key}i${j}`, b);
        e.same = true;
        return e;
      })
      .filter((e) => !e.err || open);
    ks = [...ks, ...extra].sort((a, c) => (a.lines[0] || 0) - (c.lines[0] || 0));
  }
  return ks;
}

/** Width of a block: its visible children side by side plus its exposed step and stubs. */
function measure(cm: CallsModel, b: StreetBlock, layer: number, t: Toggles): number {
  b.visibleKids = layer >= MAXL ? [] : visKids(cm, b, t);
  b.deep = layer >= MAXL && b.kids.length ? b.kids.length : 0;
  const stubs = (b.gaps > 0 ? 1 : 0) + (b.more > 0 ? 1 : 0) + (b.rest > 0 ? 1 : 0) + (b.deep ? 1 : 0);
  b.caller = b.visibleKids.length > 0 || stubs > 0;
  if (!b.caller) return (b.w = LEAF);
  let w = STEP;
  for (const k of b.visibleKids) w += measure(cm, k, layer + 1, t) + GAP;
  w += stubs * (STUB + GAP);
  return (b.w = Math.max(LEAF, w - GAP));
}

function place(b: StreetBlock, x0: number, layer: number, out: StreetItem[]): void {
  b.x0 = x0;
  b.layer = layer;
  out.push(b);
  let x = x0 + STEP;
  for (const k of b.visibleKids) {
    place(k, x, layer + 1, out);
    x += k.w + GAP;
  }
  const stub = (kind: StreetStub["stub"], count: number) => {
    out.push({ key: `${b.key}~${kind}`, stub: kind, count, sym: b.sym, parent: b, x0: x, w: STUB, layer: layer + 1 });
    x += STUB + GAP;
  };
  if (b.gaps > 0) stub("gap", b.gaps);
  if (b.more > 0) stub("more", b.more);
  if (b.rest > 0) stub("rest", b.rest);
  if (b.deep) stub("deep", b.deep);
}

function walk(b: StreetBlock, order: StreetBlock[]): void {
  order.push(b);
  for (const k of b.visibleKids) walk(k, order);
}

/** The block key a key belongs to: a stub (`n4~gap`) belongs to its block. */
const blockKey = (key: string) => {
  const i = key.indexOf("~");
  return i < 0 ? key : key.slice(0, i);
};

/* ── the street (C1) ─────────────────────────────────────────────────────────── */

interface Forest {
  before: StreetBlock[];
  root: StreetBlock;
  after: StreetBlock[];
}

/** Every block of a route, error paths included. Keys are pre-order (`n0`, `n1`…), so they stay put whatever is unfolded or shown. */
function streetForest(cm: CallsModel, r: CallsRoute): Forest {
  let uid = 0;
  const valid = (raw: CallsNode | null | undefined): raw is CallsNode => !!raw && isIdx(raw.s, cm.syms.length);
  const conv = (raw: CallsNode, lot: Lot, depth: number, parentErr: boolean, parent: StreetBlock | null): StreetBlock => {
    const b = mkBlock(cm, raw, lot, depth, parentErr, `n${uid++}`, parent);
    b.kids = (Array.isArray(raw.k) ? raw.k : []).filter(valid).map((k) => conv(k, lot, depth + 1, b.err, b));
    b.errKids = b.kids.filter((k) => k.err).length;
    return b;
  };
  const before = (Array.isArray(r.before) ? r.before : []).filter(valid).map((b) => conv(b, "before", 1, false, null));
  const root = conv(r.tree, "street", 0, false, null);
  root.endpoint = r.r;
  const after = (Array.isArray(r.after) ? r.after : []).filter(valid).map((a) => conv(a, "after", 1, false, null));
  return { before, root, after };
}

const sortedKeys = (s: ReadonlySet<string>) => [...s].sort().join(",");

/**
 * The street of a route: blocks laid out, in reading order (before the handler, the handler's
 * tree depth-first, after the response). Null when the route isn't in the data.
 */
export function buildStreetModel(cm: CallsModel, state: StreetState): StreetModel | null {
  const route = cm.byRoute.get(state.route);
  if (!route) return null;
  const t: Toggles = { unfold: state.unfold ?? EMPTY, errOpen: state.errOpen ?? EMPTY, allErr: !!state.allErr };
  const forest = streetForest(cm, route);
  const blocks: StreetItem[] = [];
  const bw = forest.before.reduce((a, b) => a + measure(cm, b, 0, t) + GAP, 0);
  let x = -(bw - GAP) - LOT;
  const beforeSpan: [number, number] | null = forest.before.length ? [x, -LOT] : null;
  for (const b of forest.before) {
    place(b, x, 0, blocks);
    x += b.w + GAP;
  }
  measure(cm, forest.root, 0, t);
  place(forest.root, 0, 0, blocks);
  x = forest.root.w + LOT;
  const afterStart = x;
  for (const a of forest.after) {
    measure(cm, a, 0, t);
    place(a, x, 0, blocks);
    x += a.w + GAP;
  }
  const afterSpan: [number, number] | null = forest.after.length ? [afterStart, x - GAP] : null;
  const order: StreetBlock[] = [];
  for (const b of forest.before) walk(b, order);
  walk(forest.root, order);
  for (const a of forest.after) walk(a, order);
  const index = new Map(order.map((b, i) => [b.key, i]));
  const n = order.length;
  const step = Math.min(n - 1, Math.max(0, Math.trunc(Number(state.step)) || 0));
  const reveal = !!state.reveal;
  const maxSeen = reveal ? Math.min(n - 1, Math.max(step, Math.trunc(Number(state.maxSeen)) || 0)) : n - 1;
  return {
    kind: "street",
    key: `street|${route.r}|${sortedKeys(t.unfold)}|${sortedKeys(t.errOpen)}|${t.allErr}`,
    calls: cm,
    route,
    root: forest.root,
    before: forest.before,
    after: forest.after,
    blocks,
    order,
    step,
    current: order[step],
    reveal,
    maxSeen,
    highlight: isIdx(state.highlight, cm.syms.length) ? state.highlight : null,
    lots: { before: beforeSpan, after: afterSpan },
    empty: !order.some((b) => b !== forest.root),
    indexOf: (key) => index.get(blockKey(key)) ?? -1,
    parentOf: (b) => b.parent,
  };
}

/**
 * The default play order of a route (nothing unfolded, error paths hidden), with parents:
 * what predict prompts are chosen from. Same keys and indexes as `buildStreetModel` with those
 * toggles.
 */
export function planOrder(cm: CallsModel, route: string): StreetBlock[] {
  return buildStreetModel(cm, { route, step: 0 })?.order ?? [];
}

/**
 * The step to keep after unfolding or toggling error paths: the same block when it is still
 * drawn, else its nearest drawn ancestor, else the first step.
 */
export function carryStep(prev: StreetModel | null | undefined, next: StreetModel): number {
  if (!prev || prev.route.r !== next.route.r) return 0;
  for (let b: StreetBlock | null = prev.current; b; b = b.parent) {
    const i = next.indexOf(b.key);
    if (i >= 0) return i;
  }
  return 0;
}

/* ── what stands on a function (C2) ──────────────────────────────────────────── */

/** BFS over callers: each function once, at its closest distance; its other callees are "also via". */
export function standsData(cm: CallsModel, t: number): StandsData {
  const dist = new Map<number, number>([[t, 0]]);
  const parent = new Map<number, StandsParent>();
  const order = [t];
  for (let qi = 0; qi < order.length; qi++) {
    const f = order[qi];
    const d = dist.get(f) ?? 0;
    for (const c of cm.inn[f] ?? []) {
      if (dist.has(c.s)) continue;
      dist.set(c.s, d + 1);
      parent.set(c.s, { p: f, lines: c.lines, tag: c.tag, via: c.via });
      order.push(c.s);
    }
  }
  const endpoints = order.filter((s) => cm.routeOf.has(s)).map((s) => ({ s, r: cm.routeOf.get(s) ?? "", d: dist.get(s) ?? 0 }));
  const also = new Map<number, number[]>();
  for (const s of order) {
    const p = parent.get(s);
    if (s === t || !p) continue;
    const ds = dist.get(s) ?? 0;
    const via = [...new Set((cm.out[s] ?? []).map((e) => e.s))].filter((x) => x !== p.p && dist.has(x) && (dist.get(x) ?? 0) < ds);
    if (via.length) also.set(s, via);
  }
  let maxDepth = 0;
  for (const d of dist.values()) maxDepth = Math.max(maxDepth, d);
  return { t, dist, parent, order, endpoints, also, direct: (cm.inn[t] ?? []).length, maxDepth };
}

/**
 * The stack of everything that stands on symbol `sym`, up to `floors` floors, within the caps
 * (`STANDS_MAX_KIDS`, `STANDS_MAX_BLOCKS`). A function nothing calls falls back to the ripple of
 * its file, with a note saying why (spec §7, §15).
 */
export function buildStandsModel(cm: CallsModel, sym: number, opts: StandsOptions = {}): StandsModel | RippleModel {
  const s = cm.syms[sym];
  if (!s) return buildRippleModel(cm, "");
  if (!(cm.inn[sym] ?? []).length && !cm.routeOf.has(sym)) {
    const importers = cm.files[s.f]?.imp.length ?? 0;
    return buildRippleModel(cm, s.path, { kind: s.k === "method" ? "method" : importers ? "imported" : "none", sym, importers });
  }
  const floors = Math.min(MAXL - 1, Math.max(1, Math.trunc(Number(opts.floors ?? STANDS_FLOORS)) || STANDS_FLOORS));
  const sd = standsData(cm, sym);
  const nodes = new Map<number, StreetBlock>();
  let uid = 0;
  const node = (x: number, parentNode: StreetBlock | null) => {
    const p = sd.parent.get(x);
    const b = mkBlock(cm, { s: x, l: p ? p.lines : [], t: p ? p.tag : null, v: p ? p.via : null }, "stands", sd.dist.get(x) ?? 0, false, `s${uid++}`, parentNode);
    b.err = false; // a caller on an error path still breaks if the function changes: never hidden here
    b.endpoint = cm.routeOf.get(x) ?? null;
    nodes.set(x, b);
    return b;
  };
  const root = node(sym, null);
  // BFS order, so the nearest floors are drawn first when a cap is reached
  for (const x of sd.order) {
    if (x === sym) continue;
    const p = sd.parent.get(x);
    const parentNode = p ? nodes.get(p.p) : undefined;
    if (!parentNode || (sd.dist.get(x) ?? 0) > floors) continue;
    if (parentNode.kids.length >= STANDS_MAX_KIDS || nodes.size >= STANDS_MAX_BLOCKS) continue;
    parentNode.kids.push(node(x, parentNode));
  }
  // every function not drawn is counted once, on the nearest drawn block it stands on: "+N more"
  // beyond the last floor, or "+N more" left out by the caps (its whole subtree with it)
  const anchor = new Map<number, { b: StreetBlock; beyond: boolean }>();
  let beyond = 0;
  let capped = 0;
  for (const x of sd.order) {
    if (x === sym || nodes.has(x)) continue;
    const far = (sd.dist.get(x) ?? 0) > floors;
    if (far) beyond++;
    else capped++;
    const p = sd.parent.get(x);
    const at = p ? nodes.get(p.p) : undefined;
    const a = at ? { b: at, beyond: far } : p ? anchor.get(p.p) : undefined;
    if (!a) continue;
    anchor.set(x, a);
    if (a.beyond) a.b.more += 1;
    else a.b.rest += 1;
  }
  const blocks: StreetItem[] = [];
  measure(cm, root, 0, NO_TOGGLES);
  place(root, 0, 0, blocks);
  const order: StreetBlock[] = [];
  walk(root, order);
  const floorList: { d: number; syms: number[] }[] = [];
  for (let d = 1; d <= Math.min(floors, sd.maxDepth); d++) floorList.push({ d, syms: sd.order.filter((x) => sd.dist.get(x) === d) });
  const selected = opts.selected && order.some((b) => b.key === opts.selected) ? opts.selected : null;
  return {
    kind: "stands",
    key: `stands|${sym}|${floors}`,
    calls: cm,
    target: sym,
    data: sd,
    floors,
    root,
    blocks,
    order,
    beyond,
    capped,
    floorList,
    selected,
    veil: !!opts.veil,
    parentOf: (b) => b.parent,
  };
}

/* ── the file ripple ─────────────────────────────────────────────────────────── */

/**
 * Towers are files grouped by stage (height = lines); rings are import distance from `path`
 * (who imports it, who imports them…). Rings 0–3 light up.
 */
export function buildRippleModel(cm: CallsModel, path: string, note: RippleNote | null = null): RippleModel {
  const fi = cm.fileIdx.get(path);
  const ring = new Map<number, number>();
  const towers: RippleTower[] = [];
  const plates: RipplePlate[] = [];
  const base = { kind: "ripple" as const, key: `ripple|${path}`, calls: cm, file: path, ring, towers, plates, note };
  if (fi === undefined) return { ...base, fileIndex: -1, rings: [], maxRing: 0 };
  ring.set(fi, 0);
  const q = [fi];
  for (let qi = 0; qi < q.length; qi++) {
    const f = q[qi];
    const r = ring.get(f) ?? 0;
    for (const g of cm.files[f].imp) {
      if (ring.has(g)) continue;
      ring.set(g, r + 1);
      q.push(g);
    }
  }
  const wanted = new Set<string>();
  for (const [f, r] of ring) if (r <= RIPPLE.MAX_RING) wanted.add(cm.files[f].stage);
  const stages = [...new Set([...cm.stageOrder, ...cm.files.map((f) => f.stage)])].filter((s) => wanted.has(s));
  const { CELL, TOWER, PER_PLATE, PLATE_GAP } = RIPPLE;
  let x = 0;
  for (const s of stages) {
    // the file first, then by ring, then the longest: a plate that overflows never drops the file
    const rank = (i: number) => ring.get(i) ?? Number.MAX_SAFE_INTEGER;
    const fs = cm.files
      .filter((f) => f.stage === s)
      .sort((a, b) => rank(a.i) - rank(b.i) || b.n - a.n || a.i - b.i);
    const shown = fs.slice(0, PER_PLATE);
    const cols = Math.max(2, Math.ceil(Math.sqrt(shown.length)));
    const rows = Math.ceil(shown.length / cols);
    const pw = cols * CELL + 0.6;
    const pd = rows * CELL + 0.6;
    plates.push({ stage: s, x0: x, x1: x + pw, y0: 0, y1: pd, hidden: fs.length - shown.length });
    shown.forEach((f, k) => {
      towers.push({
        key: `f${f.i}`,
        file: f.i,
        ring: ring.get(f.i) ?? null,
        stage: s,
        x0: x + 0.3 + (k % cols) * CELL + (CELL - TOWER) / 2,
        w: TOWER,
        y0: 0.3 + Math.floor(k / cols) * CELL + (CELL - TOWER) / 2,
        d: TOWER,
        z: 5,
        h: 10 + Math.sqrt(f.n || 1) * 1.6,
      });
    });
    x += pw + PLATE_GAP;
  }
  const byRing = new Map<number, number[]>();
  let maxRing = 0;
  for (const [f, r] of ring) {
    maxRing = Math.max(maxRing, r);
    if (r === 0) continue;
    const list = byRing.get(r) ?? [];
    list.push(f);
    byRing.set(r, list);
  }
  const rings = [...byRing].sort((a, b) => a[0] - b[0]).map(([r, files]) => ({ r, files }));
  return { ...base, fileIndex: fi, rings, maxRing: Math.min(RIPPLE.MAX_RING, maxRing) };
}
