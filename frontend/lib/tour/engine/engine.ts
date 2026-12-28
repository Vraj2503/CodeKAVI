/**
 * The tour scene engine: one SVG inside a host element, a camera on its viewBox, one
 * requestAnimationFrame loop that idles when nothing moves, map scenes (ELK, cached by key),
 * the street / stands / ripple depth views over the map, a minimap, pointer and keyboard input.
 *
 * Framework-free. Safe to import during SSR: nothing touches `document` or `window` until
 * `createTourEngine()` runs, and ELK is imported on the first map layout.
 */
import { clearEl, itemAt, setAttrs, svgEl, svgText } from "./dom";
import { bboxOf, boxInside, clamp, EASE, iso, lerp, r2, unionBox } from "./geometry";
import { bestSpot, boxOf, buildScene, PILL_FONT, PILL_H, PILL_TEXT_MAX, specShape, specSignature, type Link, type MapScene } from "./layout";
import { createOverviewLabels } from "./overview";
import {
  buildDefs,
  defIds,
  entityAria,
  fsClass,
  lodClass,
  pill,
  pillParts,
  renderMap,
  ringPath,
  TEXT_SIZES,
  url,
  type LinkEls,
  type MapLayers,
  type RenderedMap,
} from "./render";
import { callText, DEPTH } from "./street/model";
import { applyDepthState, depthPill, drawDepth, isReadable, itemGeom, packetSpot, type DepthLayers, type DrawnDepth, type DrawnItem } from "./street/render";
import { fitW, fontsReady, textW } from "./text";
import type {
  Box,
  Camera,
  DepthModel,
  DepthShowOptions,
  EngineMode,
  EngineOptions,
  FlowSpec,
  FocusOptions,
  IdSet,
  Insets,
  Pt,
  RingTone,
  SceneSpec,
  SelectEvent,
  ShowOptions,
  StreetBlock,
  StreetModel,
  TourEngine,
  TourEvents,
  VisualState,
} from "./types";

const DEFAULT_INSETS: Insets = { top: 24, right: 24, bottom: 24, left: 24 };
/** Camera fit tween (DESIGN.md: 300–500 ms). */
const CAM_MS = 440;
/** Scene swap fade. */
const FADE_MS = 200;
/**
 * Map entrance: stagger × index, then each block lands in ENTER_MS. A big scene shares
 * ENTER_SPREAD between its blocks (and LINK_SPREAD between its links), so the whole entrance
 * stays short (DESIGN.md: ≤ 60 ms × index).
 */
const ENTER_STAGGER = 45;
const ENTER_MS = 420;
const ENTER_SPREAD = 900;
const LINK_STAGGER = 22;
const LINK_SPREAD = 600;
/** Packet speed, px per second, and the most packets alive at once. */
const SPEED = 150;
const MAX_PACKETS = 30;
const Z_MIN = 0.25;
const Z_MAX = 3;
const FIT_MIN = 0.2;
const FIT_MAX = 2.4;
const MM_W = 172;
const MM_H = 96;
/** Text whose on-screen size would drop under this is hidden (DESIGN.md's type floor). */
const TYPE_FLOOR = 10;
const RING_TONES = new Set<RingTone>(["right", "wrong", "pick", "miss"]);

interface Tween {
  t0: number;
  dur: number;
  update: (p: number) => void;
  done?: () => void;
  dead?: boolean;
}
interface CamTween {
  from: Camera;
  to: Camera;
  t0: number;
  dur: number;
  ease: (progress: number) => number;
}
interface FlowStep {
  l: Link;
  dir: 1 | -1;
}
interface Flow {
  route: FlowStep[];
  rate: number;
  bounce: boolean;
  acc: number;
}
interface Packet {
  f: Flow;
  seg: number;
  d: number;
  back: boolean;
  dwell: number;
  el: SVGGElement;
  kind: string | null;
}
interface Minimap {
  svg: SVGSVGElement;
  k: number;
  ox: number;
  oy: number;
  cam: SVGRectElement | null;
  nodes: Map<string, SVGPathElement>;
  links: Map<string, SVGPolylineElement>;
  onClick: (ev: MouseEvent) => void;
}
interface FocusMemo {
  ids: IdSet | "all";
  maxZoom: number | undefined;
}
interface Drag {
  id: number;
  x: number;
  y: number;
  moved: boolean;
  item: Element | null;
  rectW: number;
}

type Listeners = { [K in keyof TourEvents]: Set<(e: TourEvents[K]) => void> };

let engines = 0;

const toSet = (v: IdSet | null | undefined): Set<string> => new Set<string>(v ?? []);
/** A stub (`n4~gap`) belongs to its block. */
const blockKeyOf = (key: string) => {
  const i = key.indexOf("~");
  return i < 0 ? key : key.slice(0, i);
};

function mergeInsets(base: Insets, next: Partial<Insets> | null | undefined): Insets {
  const out = { ...base };
  if (!next) return out;
  for (const k of ["top", "right", "bottom", "left"] as const) {
    const v = next[k];
    if (typeof v === "number" && Number.isFinite(v)) out[k] = Math.max(0, v);
  }
  return out;
}

/**
 * Create an engine inside `host` (an empty element the chrome sizes). The engine owns
 * everything inside it and makes the host the scene's single tab stop.
 */
export function createTourEngine(host: HTMLElement, opts: EngineOptions = {}): TourEngine {
  const doc = host.ownerDocument;
  const view = doc.defaultView;
  if (!view) throw new Error("createTourEngine: the host must belong to a document with a window");
  const win: Window & typeof globalThis = view;
  const ids = defIds(`ts${++engines}`);
  const mq = typeof win.matchMedia === "function" ? win.matchMedia("(prefers-reduced-motion: reduce)") : null;
  let reducedFromOS = opts.reduced === undefined;
  let reduced = opts.reduced ?? !!mq?.matches;
  let packetsOn = opts.packets ?? true;
  let insets = mergeInsets(DEFAULT_INSETS, opts.insets);
  let destroyed = false;

  /* ── host, svg, layers ───────────────────────────────────────────────────── */

  const prevAttrs = { role: host.getAttribute("role"), tabindex: host.getAttribute("tabindex"), label: host.getAttribute("aria-label") };
  host.classList.add("ts-host");
  host.classList.toggle("ts-reduced", reduced);
  if (prevAttrs.role === null) host.setAttribute("role", "group");
  if (prevAttrs.tabindex === null) host.setAttribute("tabindex", "0");
  host.setAttribute("aria-label", opts.label ?? prevAttrs.label ?? "Tour map");

  const svg = svgEl(doc, "svg", { class: "ts-scene", width: "100%", height: "100%" }, host);
  const defs = buildDefs(doc, svg, ids);
  svgEl(doc, "rect", { class: "ts-grid", x: -8000, y: -8000, width: 16000, height: 16000, fill: url(ids.grid), mask: url(ids.mask), "aria-hidden": "true" }, svg);
  const mapRoot = svgEl(doc, "g", { class: "ts-map" }, svg);
  const layer = (parent: SVGGElement, name: string) => svgEl(doc, "g", { class: `ts-l-${name}` }, parent);
  const L: MapLayers = {
    floor: layer(mapRoot, "floor"),
    trail: layer(mapRoot, "trail"),
    links: layer(mapRoot, "links"),
    packets: layer(mapRoot, "packets"),
    ents: layer(mapRoot, "ents"),
    xray: layer(mapRoot, "xray"),
    labels: layer(mapRoot, "labels"),
  };
  const depthRoot = svgEl(doc, "g", { class: "ts-depth" }, svg);
  const DL: DepthLayers = { root: depthRoot, floor: layer(depthRoot, "floor"), ents: layer(depthRoot, "ents"), top: layer(depthRoot, "top"), pills: layer(depthRoot, "pills") };
  const drawOverview = createOverviewLabels(doc, svg);

  /* ── state ───────────────────────────────────────────────────────────────── */

  let mode: EngineMode | null = null;
  let map: RenderedMap | null = null;
  const cache = new Map<string, MapScene>();
  let visuals: VisualState = {};
  let visualsSeq = 0;
  let shownLabelRects: Box[] = [];
  let depth: DrawnDepth | null = null;
  let selectedEntity: string | null = null;
  let mapToken = 0;
  let depthToken = 0;
  let fadeTween: Tween | null = null;
  let hopTween: Tween | null = null;

  let sizeKnown = false;
  let size = { w: 800, h: 560 };
  const measure = () => {
    const w = host.clientWidth;
    const h = host.clientHeight;
    if (w > 0 && h > 0) {
      size = { w, h };
      sizeKnown = true;
    }
  };
  measure();

  let cam: Camera | null = null;
  let camTween: CamTween | null = null;
  let userCam = false;
  let lastFocus: FocusMemo | null = null;

  let tweens: Tween[] = [];
  let flows: Flow[] = [];
  let packets: Packet[] = [];
  let rafId = 0;
  let lastT = 0;
  let onScreen = true;

  let mm: Minimap | null = null;
  let mmStage: string | null = null;
  let focusKey: string | null = null;
  let focusRing: SVGPathElement | null = null;
  let hoverEl: Element | null = null;
  /**
   * Focus came to the scene from a click or tap, not Tab: ← and → are then left to the chrome
   * (they step the tour) until a key starts moving between blocks.
   */
  let byPointer = false;
  let focusingByPointer = false;
  /** The flows asked for, resolved again when the same map is redrawn with new words. */
  let flowSpecs: readonly FlowSpec[] = [];

  const listeners: Listeners = { select: new Set(), camera: new Set(), hover: new Set(), open: new Set() };
  function emit<K extends keyof TourEvents>(type: K, e: TourEvents[K]): void {
    for (const cb of [...(listeners[type] as Set<(e: TourEvents[K]) => void>)]) {
      try {
        cb(e);
      } catch (err) {
        console.error(err);
      }
    }
  }

  const now = () => win.performance.now();
  let fonts: Promise<void> | null = null;
  const fontsOnce = () => (fonts ??= fontsReady());

  /* ── camera ──────────────────────────────────────────────────────────────── */

  const safeSize = () => ({ aw: Math.max(80, size.w - insets.left - insets.right), ah: Math.max(80, size.h - insets.top - insets.bottom) });
  /** Screen point (px from the canvas origin) at the centre of the uncovered area. */
  const safeMid = (): Pt => {
    const { aw, ah } = safeSize();
    return [insets.left + aw / 2, insets.top + ah / 2];
  };
  /** The camera that puts scene point (px, py) at the centre of the uncovered area, at zoom z. */
  const camAt = (px: number, py: number, z: number): Camera => {
    const [sx, sy] = safeMid();
    return { x: px - sx / z, y: py - sy / z, w: size.w / z, h: size.h / z, z };
  };
  const safeCenter = (c: Camera): Pt => {
    const [sx, sy] = safeMid();
    return [c.x + sx / c.z, c.y + sy / c.z];
  };
  /** The part of the camera's view the chrome doesn't cover, in scene units. */
  const safeRect = (c: Camera) => ({
    x: c.x + insets.left / c.z,
    y: c.y + insets.top / c.z,
    w: Math.max(1, c.w - (insets.left + insets.right) / c.z),
    h: Math.max(1, c.h - (insets.top + insets.bottom) / c.z),
  });

  function fitCam(box: Box, maxZoom = 1.2): Camera {
    const { aw, ah } = safeSize();
    const bw = Math.max(60, box[2] - box[0]);
    const bh = Math.max(60, box[3] - box[1]);
    let z = Math.min(aw / bw, ah / bh, maxZoom);
    z = clamp(Math.floor(z * 20 + 1e-6) / 20, FIT_MIN, FIT_MAX);
    return camAt((box[0] + box[2]) / 2, (box[1] + box[3]) / 2, z);
  }

  function applyCam(c: Camera): void {
    cam = c;
    svg.setAttribute("viewBox", `${r2(c.x)} ${r2(c.y)} ${r2(Math.max(1, c.w))} ${r2(Math.max(1, c.h))}`);
    setAttrs(defs.fade, { cx: r2(c.x + c.w / 2), cy: r2(c.y + c.h / 2), r: r2(Math.max(c.w, c.h) * 0.62) });
    for (const s of TEXT_SIZES) svg.classList.toggle(lodClass(s), s * c.z < TYPE_FLOOR - 1e-3);
    updateOverview();
    drawMinimapCam();
  }

  function updateOverview(): void {
    const isMap = mode === "map";
    const z = cam ? size.w / cam.w : 1;
    const overview = !!cam && mode !== null && z * (isMap ? PILL_FONT : 10) < TYPE_FLOOR;
    svg.classList.toggle("ts-overview", overview);
    if (!cam || !overview) {
      drawOverview(null);
      return;
    }
    const hovered = hoverEl?.getAttribute("data-id");
    if (isMap && map) {
      const active = toSet(visuals.active);
      const ghost = toSet(visuals.ghost);
      drawOverview({ ...cam, z }, map.P.ents.filter((e) => !ghost.has(e.id)).map((e) => ({
        id: e.id, kind: "entity", label: e.label, box: e.bbox,
        priority: e.id === selectedEntity || e.id === focusKey || e.id === hovered ? 2 : active.has(e.id) ? 1 : 0,
      })));
    } else if (depth) {
      const model = depth.model;
      const current = model.kind === "street" ? model.current.key
        : model.kind === "stands" ? model.selected ?? model.root.key
        : model.towers.find((tower) => tower.ring === 0)?.key;
      const veiled = DL.root.classList.contains("ts-veil");
      drawOverview({ ...cam, z }, depth.list.filter((it) =>
        !it.isStub && !it.el.classList.contains("ts-ahead") && (!veiled || it.el.classList.contains("ts-l0")),
      ).map((it) => ({
        id: it.key, kind: it.path ? "tower" : "block",
        label: it.path?.split("/").pop() ?? it.hover, box: bboxOf(it.geom.sil),
        priority: it.key === focusKey || it.key === hovered ? 2 : it.key === current ? 1 : 0,
      })));
    }
  }

  function moveCam(target: Camera, animate: boolean, resizing = false): void {
    if (!cam || !animate || reduced) {
      camTween = null;
      applyCam(target);
      return;
    }
    camTween = {
      from: { ...cam }, to: target, t0: now(),
      dur: resizing ? 220 : CAM_MS,
      ease: resizing ? EASE.out : EASE.inOut,
    };
    kick();
  }

  const emitCamera = () => {
    if (cam && !destroyed) emit("camera", { ...cam });
  };

  /* ── the loop ────────────────────────────────────────────────────────────── */

  const packetsRunning = () => flows.length > 0 && mode === "map" && packetsOn && !reduced && onScreen && !doc.hidden;

  function kick(): void {
    if (rafId || destroyed || doc.hidden) return;
    lastT = now();
    rafId = win.requestAnimationFrame(loop);
  }

  function loop(t: number): void {
    rafId = 0;
    if (destroyed) return;
    const dt = Math.min(0.05, Math.max(0, (t - lastT) / 1000));
    lastT = t;
    if (camTween) {
      const ct = camTween;
      const p = clamp((t - ct.t0) / ct.dur, 0, 1);
      const k = ct.ease(p);
      applyCam({ x: lerp(ct.from.x, ct.to.x, k), y: lerp(ct.from.y, ct.to.y, k), w: lerp(ct.from.w, ct.to.w, k), h: lerp(ct.from.h, ct.to.h, k), z: lerp(ct.from.z, ct.to.z, k) });
      if (p >= 1 && camTween === ct) camTween = null;
    }
    if (tweens.length) {
      const list = tweens;
      tweens = [];
      const keep: Tween[] = [];
      for (const tw of list) {
        if (tw.dead) continue;
        const p = tw.dur > 0 ? (t - tw.t0) / tw.dur : t >= tw.t0 ? 1 : -1;
        if (p < 0) {
          keep.push(tw);
          continue;
        }
        tw.update(clamp(p, 0, 1));
        if (p >= 1) tw.done?.();
        else keep.push(tw);
      }
      tweens = keep.concat(tweens); // plus any started by the callbacks above
    }
    const running = packetsRunning();
    if (running) stepPackets(dt);
    // a callback above may already have re-armed the loop through kick()
    if (!rafId && !doc.hidden && (camTween || tweens.length || running)) rafId = win.requestAnimationFrame(loop);
  }

  function tween(dur: number, update: (p: number) => void, done?: () => void, delay = 0): Tween {
    const tw: Tween = { t0: now() + delay, dur, update, done };
    tweens.push(tw);
    kick();
    return tw;
  }
  const noop = () => {};
  /** Run `fn` after `ms`, on the loop (so destroy and reduced motion settle it too). */
  const later = (ms: number, fn: () => void) => tween(0, noop, fn, ms);
  const wait = (ms: number) =>
    new Promise<void>((res) => {
      later(ms, () => res());
    });
  const cancel = (tw: Tween | null) => {
    if (tw) tw.dead = true;
  };

  /** Jump every running tween to its end. */
  function finishTweens(): void {
    for (let round = 0; round < 8 && (tweens.length || camTween); round++) {
      const list = tweens;
      tweens = [];
      for (const tw of list) {
        if (tw.dead) continue;
        tw.update(1);
        tw.done?.();
      }
      if (camTween) {
        const to = camTween.to;
        camTween = null;
        applyCam(to);
      }
    }
  }

  /* ── packets ─────────────────────────────────────────────────────────────── */

  function packetShape(el: SVGGElement, kind: string): void {
    clearEl(el);
    if (kind === "db") svgEl(doc, "rect", { class: "ts-s", x: -4, y: -4, width: 8, height: 8, rx: 2 }, el);
    else if (kind === "event") svgEl(doc, "rect", { class: "ts-s", x: -3.6, y: -3.6, width: 7.2, height: 7.2, rx: 1, transform: "rotate(45)" }, el);
    else svgEl(doc, "circle", { class: "ts-s", r: kind === "internal" || kind === "import" ? 3.2 : 4 }, el);
  }

  function clearPackets(): void {
    for (const p of packets) p.el.remove();
    packets = [];
  }

  function setFlowsInternal(list: Flow[]): void {
    flows = list;
    clearPackets();
    if (flows.length) kick();
  }

  function resolveFlows(specs: readonly FlowSpec[]): Flow[] {
    if (!map) return [];
    const P = map.P;
    const out: Flow[] = [];
    for (const f of specs) {
      const path = f && Array.isArray(f.path) ? f.path : [];
      const route: FlowStep[] = [];
      for (let i = 1; i < path.length; i++) {
        const a = path[i - 1];
        const b = path[i];
        const fwd = P.links.find((x) => x.from === a && x.to === b);
        const rev = fwd ? undefined : P.links.find((x) => x.from === b && x.to === a);
        if (fwd) route.push({ l: fwd, dir: 1 });
        else if (rev) route.push({ l: rev, dir: -1 });
        else break;
      }
      if (!route.length) continue;
      const rate = typeof f.rate === "number" && Number.isFinite(f.rate) ? clamp(f.rate, 0, 10) : 0.6;
      const acc = typeof f.acc === "number" && Number.isFinite(f.acc) ? clamp(f.acc, 0, 1) : 0.75;
      out.push({ route, rate, bounce: f.bounce ?? (route.length === 1 && route[0].l.both), acc });
    }
    return out;
  }

  function spawn(f: Flow): void {
    if (packets.length >= MAX_PACKETS) return;
    const el = svgEl(doc, "g", { class: "ts-pkt", "aria-hidden": "true" }, L.packets);
    const pk: Packet = { f, seg: 0, d: 0, back: false, dwell: 0, el, kind: null };
    setKind(pk);
    packets.push(pk);
  }

  function setKind(pk: Packet): void {
    const stp = pk.f.route[pk.seg];
    const k = pk.back && stp.l.both ? stp.l.backType : stp.l.type;
    if (k !== pk.kind) {
      pk.kind = k;
      packetShape(pk.el, k);
    }
    pk.el.classList.toggle("ts-back", pk.back);
  }

  function sampleAt(l: Link, d: number): Pt {
    const s = l.samples;
    if (!s.length) return [0, 0];
    const i = clamp(d / 3, 0, s.length - 1);
    const i0 = Math.floor(i);
    const i1 = Math.min(s.length - 1, i0 + 1);
    const t = i - i0;
    return [lerp(s[i0][0], s[i1][0], t), lerp(s[i0][1], s[i1][1], t)];
  }

  function stepPackets(dt: number): void {
    for (const f of flows) {
      f.acc += dt * f.rate;
      while (f.acc >= 1) {
        f.acc -= 1;
        spawn(f);
      }
    }
    const keep: Packet[] = [];
    for (const pk of packets) {
      if (pk.dwell > 0) {
        pk.dwell -= dt;
        if (pk.dwell > 0) {
          keep.push(pk);
          continue;
        }
        pk.el.style.opacity = "";
        setKind(pk);
      }
      const stp = pk.f.route[pk.seg];
      const l = stp.l;
      if (!l.samples.length) {
        pk.el.remove();
        continue;
      }
      const forward = (stp.dir === 1) !== pk.back;
      const g0 = forward ? (l.both ? 9 : 0) : 9;
      const g1 = forward ? 9 : l.both ? 9 : 0;
      const span = Math.max(4, l.len - g0 - g1);
      pk.d += SPEED * dt;
      if (pk.d >= span) {
        if (!pk.back && pk.seg < pk.f.route.length - 1) {
          pk.seg += 1;
          pk.d = 0;
          pk.dwell = 0.14;
          pk.el.style.opacity = "0";
          keep.push(pk);
          continue;
        }
        if (pk.f.bounce && !pk.back) {
          pk.back = true;
          pk.d = 0;
          pk.dwell = 0.22;
          keep.push(pk);
          continue;
        }
        if (pk.back && pk.seg > 0) {
          pk.seg -= 1;
          pk.d = 0;
          pk.dwell = 0.14;
          pk.el.style.opacity = "0";
          keep.push(pk);
          continue;
        }
        const [x, y] = sampleAt(l, forward ? l.len - g1 : g1);
        const ring = svgEl(doc, "circle", { class: "ts-pop", cx: r2(x), cy: r2(y), r: 4.2, "aria-hidden": "true" }, L.packets);
        later(480, () => ring.remove());
        pk.el.remove();
        continue;
      }
      const [x, y] = sampleAt(l, forward ? g0 + pk.d : l.len - g0 - pk.d);
      pk.el.setAttribute("transform", `translate(${r2(x)} ${r2(y)})`);
      keep.push(pk);
    }
    packets = keep;
  }

  /* ── map scenes ──────────────────────────────────────────────────────────── */

  function applyLinkMarkers(l: Link, rec: LinkEls): void {
    if (!rec.el.hasAttribute("marker-end")) return; // still drawing in
    const sig = rec.el.classList.contains("ts-route");
    rec.el.setAttribute("marker-end", url(sig ? ids.arrowSig : ids.arrow));
    if (l.both) rec.el.setAttribute("marker-start", url(sig ? ids.arrowSig : ids.arrow));
  }

  function drawLink(R: RenderedMap, l: Link, delay: number, dur: number): void {
    const rec = R.links.get(l.id);
    if (!rec) return;
    const el = rec.el;
    const solid = l.type !== "event" && l.type !== "file";
    el.removeAttribute("marker-end");
    el.removeAttribute("marker-start");
    if (solid) {
      el.setAttribute("pathLength", "1");
      el.style.strokeDasharray = "1 1";
      el.style.strokeDashoffset = "1";
    } else el.style.strokeOpacity = "0";
    rec.xray.style.opacity = "0";
    tween(
      dur,
      (p) => {
        const k = EASE.out(p);
        if (solid) el.style.strokeDashoffset = String(r2(1 - k));
        else el.style.strokeOpacity = String(r2(k));
      },
      () => {
        el.removeAttribute("pathLength");
        el.style.strokeDasharray = "";
        el.style.strokeDashoffset = "";
        el.style.strokeOpacity = "";
        rec.xray.style.opacity = "";
        el.setAttribute("marker-end", url(ids.arrow));
        if (l.both) el.setAttribute("marker-start", url(ids.arrow));
        applyLinkMarkers(l, rec);
      },
      delay,
    );
  }

  /** Blocks drop in one after another (≤ 45 ms apart, 420 ms each), then the links draw. */
  function mapEntrance(R: RenderedMap, delay = 40): void {
    if (reduced) return;
    const ents = [...R.P.ents].sort((a, b) => a.u - b.u || a.v - b.v);
    const landed = new Map<string, number>();
    const step = Math.min(ENTER_STAGGER, ENTER_SPREAD / Math.max(1, ents.length));
    ents.forEach((e, i) => {
      const rec = R.ents.get(e.id);
      if (!rec) return;
      const d = delay + i * step;
      const inner = rec.pill ? (rec.pill.firstElementChild as SVGGElement | null) : null;
      rec.lift.setAttribute("transform", "translate(0 -80)");
      rec.lift.style.opacity = "0";
      rec.shadow.style.opacity = "0";
      if (inner) inner.style.opacity = "0";
      tween(
        ENTER_MS,
        (p) => {
          const lift = 80 * (1 - EASE.back(p));
          rec.lift.setAttribute("transform", `translate(0 ${r2(-lift)})`);
          rec.lift.style.opacity = String(r2(clamp(p / 0.35, 0, 1)));
          rec.shadow.style.opacity = String(r2(clamp(1 - Math.abs(lift) / 80, 0, 1)));
          if (inner) inner.style.opacity = String(r2(clamp((p - 0.6) / 0.4, 0, 1)));
        },
        () => {
          rec.lift.removeAttribute("transform");
          rec.lift.style.opacity = "";
          rec.shadow.style.opacity = "";
          if (inner) inner.style.opacity = "";
        },
        d,
      );
      landed.set(e.id, d + ENTER_MS * 0.8);
    });
    let n = 0;
    const linkStep = Math.min(LINK_STAGGER, LINK_SPREAD / Math.max(1, R.P.links.length));
    for (const l of R.P.links) {
      const start = Math.max(landed.get(l.from) ?? delay, landed.get(l.to) ?? delay) + 30 + n++ * linkStep;
      drawLink(R, l, start, 320);
    }
  }

  /** Every class the map draws, from the visual state (the mockup's `visuals()`). */
  function applyVisuals(): void {
    const R = map;
    if (!R) return;
    const P = R.P;
    const v = visuals;
    const ghost = toSet(v.ghost);
    const active = toSet(v.active);
    const visited = toSet(v.visited);
    const dim = toSet(v.dim);
    const trail = toSet(v.trail);
    const hot = toSet(v.hot);
    const route = toSet(v.route);
    const showLabels = toSet(v.showLabels);
    const xray = v.xray ?? true;
    const badges = new Map<string, string>();
    for (const b of v.badges ?? []) if (b && P.byId.has(b.id)) badges.set(b.id, String(b.text));
    const waypoints = new Map<string, string>();
    for (const w of v.waypoints ?? []) if (w && P.byId.has(w.id)) waypoints.set(w.id, String(w.n));
    // the link labels on show, in words, for the entities they join (pills are aria-hidden)
    const says = new Map<string, string[]>();
    const say = (id: string, text: string) => {
      const list = says.get(id);
      if (list) list.push(text);
      else says.set(id, [text]);
    };
    for (const l of P.links) {
      if (!showLabels.has(l.id) || !(l.label || l.back)) continue;
      const a = P.byId.get(l.from);
      const b = P.byId.get(l.to);
      if (!a || !b) continue;
      const what = l.label ? `${l.label} ` : "";
      const back = l.back ? `, ${l.back} back` : "";
      say(a.id, `${what}to ${b.label}${back}`);
      say(b.id, `${what}from ${a.label}${back}`);
    }

    for (const e of P.ents) {
      const rec = R.ents.get(e.id);
      if (!rec) continue;
      const c = rec.el.classList;
      c.toggle("ts-ghost", ghost.has(e.id));
      c.toggle("ts-active", active.has(e.id));
      c.toggle("ts-visited", visited.has(e.id));
      c.toggle("ts-dim", dim.has(e.id));
      rec.pill?.classList.toggle("ts-off", ghost.has(e.id));
      let aria = entityAria(e);
      const badge = badges.get(e.id);
      if (badge) aria += `, ${badge}`;
      const wp = waypoints.get(e.id);
      if (wp) aria += `, stop ${wp}`;
      const words = says.get(e.id);
      if (words) aria += `, ${words.join("; ")}`;
      rec.el.setAttribute("aria-label", aria);
      // the one entity the screen is about (the stop, the step, the question's stage)
      if (active.size === 1 && active.has(e.id)) rec.el.setAttribute("aria-current", "true");
      else rec.el.removeAttribute("aria-current");
    }
    for (const l of P.links) {
      const rec = R.links.get(l.id);
      if (!rec) continue;
      const g = ghost.has(l.from) || ghost.has(l.to);
      const isDim = !g && (dim.has(l.from) || dim.has(l.to)) && !hot.has(l.id) && !route.has(l.id);
      const c = rec.el.classList;
      c.toggle("ts-ghost", g);
      c.toggle("ts-dim", isDim);
      c.toggle("ts-hot", hot.has(l.id));
      c.toggle("ts-route", route.has(l.id));
      rec.trail.classList.toggle("ts-on", trail.has(l.id));
      rec.xray.classList.toggle("ts-off", !xray || g || isDim);
      applyLinkMarkers(l, rec);
    }

    // floor rings: the active stop, and predict-prompt answers
    for (const n of [...L.floor.querySelectorAll(".ts-ring")]) n.remove();
    for (const id of active) {
      const e = P.byId.get(id);
      if (e) svgEl(doc, "path", { class: `ts-ring${reduced ? "" : " ts-pulse"}`, d: ringPath(e), "aria-hidden": "true" }, L.floor);
    }
    for (const r of v.rings ?? []) {
      const e = r ? P.byId.get(r.id) : undefined;
      if (e && RING_TONES.has(r.tone)) svgEl(doc, "path", { class: `ts-ring ts-ring-${r.tone}`, d: ringPath(e), "aria-hidden": "true" }, L.floor);
    }

    // badges, waypoints, then labels for the links that matter now, placed among what is visible
    const visibleEnts = P.ents.filter((e) => !ghost.has(e.id));
    const obstacles: Box[] = visibleEnts.map((e) => [e.bbox[0] - 2, e.bbox[1] - 2, e.bbox[2] + 2, e.bbox[3] + 2]);
    const placed: Box[] = [];
    for (const e of visibleEnts) if (e.pill) placed.push([e.pill.x - e.pill.w / 2, e.pill.y - PILL_H / 2, e.pill.x + e.pill.w / 2, e.pill.y + PILL_H / 2 + 2]);
    clearEl(R.marks);
    shownLabelRects = [];
    for (const [id, full] of badges) {
      const e = P.byId.get(id);
      if (!e) continue;
      const text = fitW(full, PILL_TEXT_MAX, PILL_FONT, 600);
      const w = textW(text, PILL_FONT, 600) + 18;
      const x = e.base[0];
      const y = e.topY - PILL_H * 0.75 - (e.pill ? PILL_H + 6 : 0);
      pill(doc, R.marks, x, y, w, text, "ts-tone-chg");
      placed.push([x - w / 2, y - PILL_H / 2, x + w / 2, y + PILL_H / 2 + 2]);
    }
    for (const [id, n] of waypoints) {
      const e = P.byId.get(id);
      if (!e) continue;
      const g = svgEl(doc, "g", { class: `ts-wp ${fsClass(11)}`, transform: `translate(${r2(e.bbox[0] + 4)} ${r2(e.topY + 6)})`, "aria-hidden": "true" }, R.marks);
      svgEl(doc, "circle", { r: 10 }, g);
      svgText(doc, { y: 3.8 }, n, g);
    }
    const visLinks = P.links.filter((l) => !ghost.has(l.from) && !ghost.has(l.to));
    for (const l of P.links) {
      const rec = R.links.get(l.id);
      if (!rec) continue;
      if (!showLabels.has(l.id) || !(l.label || l.back)) {
        rec.label.classList.add("ts-off");
        continue;
      }
      const imp = l.type === "import";
      const fs = imp ? PILL_FONT * 0.95 : PILL_FONT;
      const wt = imp ? 500 : 600;
      const fam = imp ? "mono" : "sans";
      const text = fitW(l.back ? `${l.label} ⇄ ${l.back}` : l.label, PILL_TEXT_MAX, fs, wt, fam);
      const w = textW(text, fs, wt, fam) + 16;
      const spot = bestSpot(l, w, PILL_H, obstacles, placed, visLinks, !v.strictLabels);
      if (v.strictLabels && spot.cost >= 1000) {
        rec.label.classList.add("ts-off");
        continue;
      }
      clearEl(rec.label);
      pillParts(doc, rec.label, w, text, fs);
      rec.label.setAttribute("transform", `translate(${r2(spot.x)} ${r2(spot.y)})`);
      rec.label.classList.remove("ts-off");
      placed.push(spot.rect);
      shownLabelRects.push(spot.rect);
    }
    if (focusKey && mode === "map") drawFocusRing(focusKey);
    syncMinimap();
    updateOverview();
  }

  async function showMap(spec: SceneSpec, o: ShowOptions = {}): Promise<boolean> {
    if (destroyed) return false;
    const token = ++mapToken;
    const depthAt = depthToken;
    const visualsAt = visualsSeq;
    // a fade still running belongs to a superseded call: end it (its call then returns false)
    if (fadeTween) {
      const fading = fadeTween;
      fadeTween = null;
      fading.dead = true;
      fading.done?.();
    }
    mapRoot.style.opacity = "";
    const sig = specSignature(spec);
    if (map && map.P.signature === sig) {
      if (mode !== "map") leaveDepth();
      return false;
    }
    // the same entities and links with new words (the prose arrived): redrawn in place, without
    // the fade or the entrance, the camera kept, and a street or stack left open
    const relabel = !!map && specShape(map.P.spec) === specShape(spec);
    const anim = (o.animate ?? true) && !reduced && !relabel;
    if (map && mode === "map" && anim) {
      await new Promise<void>((res) => {
        fadeTween = tween(
          FADE_MS,
          (p) => {
            mapRoot.style.opacity = String(r2(1 - p));
          },
          () => res(),
        );
      });
      if (token !== mapToken || destroyed) return false;
    }
    let P = cache.get(spec.key);
    try {
      if (!P || P.signature !== sig) {
        await fontsOnce(); // blocks are sized from their labels: measure the real faces
        P = await buildScene(spec);
        if (destroyed) return false;
        // a plain layout (ELK failed) isn't kept: the next showing tries ELK again
        if (P.plain) cache.delete(spec.key);
        else cache.set(spec.key, P);
      }
    } catch (err) {
      if (token === mapToken) mapRoot.style.opacity = "";
      throw err;
    }
    if (token !== mapToken) return false;
    const inDepth = mode !== null && mode !== "map";
    // a street opened meanwhile, or new words for the map under one: load it underneath, for the minimap
    const underDepth = inDepth && (relabel || depthToken !== depthAt);
    if (!underDepth) finishTweens();
    const refocus = relabel && mode === "map" ? focusKey : null;
    setFlowsInternal([]);
    if (!relabel) flowSpecs = [];
    fadeTween = null;
    if (mode === "map" || mode === null) clearFocus();
    if (!relabel) selectedEntity = null;
    map = renderMap(doc, L, P, ids);
    mapRoot.style.opacity = "";
    if (visualsSeq === visualsAt && !relabel) visuals = {};
    applyVisuals();
    drawMinimap();
    if (relabel) setFlowsInternal(resolveFlows(flowSpecs));
    if (underDepth) return false;
    if (relabel) {
      // the blocks may have moved a little with their new sizes: keep the last focus in view, and
      // the keyboard on the entity it was on
      if (!userCam && lastFocus) focus(lastFocus.ids, { maxZoom: lastFocus.maxZoom, keep: true });
      if (refocus && host.contains(doc.activeElement)) setFocus(refocus);
      return false;
    }
    if (inDepth) leaveDepth();
    mode = "map";
    userCam = false;
    lastFocus = null;
    applyCam(fitCam(boxOf(P), 1.2));
    if (anim) mapEntrance(map);
    return true;
  }

  /* ── depth views (street, stands, ripple) ────────────────────────────────── */

  function leaveDepth(): void {
    mode = "map";
    svg.classList.remove("ts-depth-on");
    removeHoverPill();
    cancel(hopTween);
    hopTween = null;
    mmStage = null;
    mm?.svg.classList.remove("ts-mm-locked");
    clearFocus();
    syncMinimap();
    drawMinimapCam();
    updateOverview();
  }

  function enterDepth(kind: EngineMode): void {
    if (mode === "map" || mode === null) {
      setFlowsInternal([]);
      flowSpecs = [];
    }
    if (mode !== kind) clearFocus();
    mode = kind;
    svg.classList.add("ts-depth-on");
    mm?.svg.classList.add("ts-mm-locked");
  }

  function markStage(model: DepthModel): void {
    const cm = model.calls;
    if (model.kind === "street") mmStage = cm.syms[model.current.sym]?.stage ?? null;
    else if (model.kind === "stands") mmStage = cm.syms[model.target]?.stage ?? null;
    else mmStage = model.fileIndex >= 0 ? (cm.files[model.fileIndex]?.stage ?? null) : null;
    syncMinimap();
    updateOverview();
  }

  /** Keep a street block in view; a caller is followed at its own step, not its middle. */
  function followBlock(b: StreetBlock, animate: boolean): void {
    if (!cam) return;
    const p = packetSpot(b);
    const box: Box = b.visibleKids.length ? [p[0] - 140, p[1] - 110, p[0] + 140, p[1] + 60] : bboxOf(itemGeom(b).sil);
    const s = safeRect(cam);
    const m = 48 / cam.z;
    const inView = box[0] >= s.x + m && box[2] <= s.x + s.w - m && box[1] >= s.y + m * 1.2 && box[3] <= s.y + s.h - m;
    // names are 10 px: never follow below zoom 1, where they would drop under the type floor
    if (inView && cam.z >= 0.999) return;
    moveCam(camAt((box[0] + box[2]) / 2, (box[1] + box[3]) / 2 - 20, clamp(cam.z < 1 ? 1.05 : cam.z, 1, 1.3)), animate);
  }

  function streetStep(d: DrawnDepth, model: StreetModel, animate: boolean, follow: boolean): void {
    const cur = model.current;
    const to = packetSpot(cur);
    const from = d.pktAt && d.pktKey !== null && d.pktKey !== cur.key ? d.pktAt : null;
    d.pktAt = to;
    d.pktKey = cur.key;
    const pkt = d.packet;
    if (pkt) {
      pkt.removeAttribute("visibility");
      cancel(hopTween);
      hopTween = null;
      const put = (x: number, y: number) => pkt.setAttribute("transform", `translate(${r2(x)} ${r2(y)})`);
      if (!animate || reduced || !from) put(to[0], to[1]);
      else {
        const a = from;
        hopTween = tween(520, (p) => {
          const k = EASE.inOut(p);
          put(lerp(a[0], to[0], k), lerp(a[1], to[1], k) - Math.sin(Math.PI * p) * 26);
        });
      }
    }
    d.curPill?.remove();
    d.curPill = depthPill(doc, DL, d, cur.key, callText(model.calls, cur.sym) + (cur.rep ? " · same as above" : ""), "ts-cur-pill");
    if (follow) followBlock(cur, animate);
    markStage(model);
  }

  /** Blocks rise into place, lowest floor first (≤ 14 ms apart, 360 ms each); `skip` stays put. */
  function depthEntrance(d: DrawnDepth, skip?: (it: DrawnItem) => boolean): number {
    const list = skip ? d.list.filter((it) => !skip(it)) : d.list;
    if (reduced || !list.length) return 0;
    const step = Math.min(14, 900 / list.length);
    list.forEach((it, i) => {
      const lift = it.lift;
      if (!lift) return;
      const shadow = it.el.querySelector<SVGElement>(".ts-shadow");
      lift.setAttribute("transform", "translate(0 -40)");
      lift.style.opacity = "0";
      if (shadow) shadow.style.opacity = "0";
      tween(
        360,
        (p) => {
          lift.setAttribute("transform", `translate(0 ${r2(-40 * (1 - EASE.back(p)))})`);
          const o = String(r2(clamp(p / 0.4, 0, 1)));
          lift.style.opacity = o;
          if (shadow) shadow.style.opacity = o;
        },
        () => {
          lift.removeAttribute("transform");
          lift.style.opacity = "";
          if (shadow) shadow.style.opacity = "";
        },
        i * step,
      );
    });
    return list.length * step + 360;
  }

  /** A ring spreading out from a stack's slab: everything above stands on it. */
  function rippleUp(d: DrawnDepth): void {
    if (reduced || d.model.kind !== "stands") return;
    const root = d.model.root;
    const ring = svgEl(doc, "ellipse", { class: "ts-ripple", cx: 0, cy: 0, rx: 0, ry: 0, opacity: 0, "aria-hidden": "true" }, DL.floor);
    const c = iso(root.x0 + root.w / 2, DEPTH / 2, 0);
    tween(
      1400,
      (p) => {
        const r = 30 + p * root.w * 16;
        setAttrs(ring, { cx: r2(c[0]), cy: r2(c[1]), rx: r2(r), ry: r2(r * 0.5), opacity: r2(1 - p) });
      },
      () => ring.remove(),
      250,
    );
  }

  /** The file lights first, then the files that import it, ring by ring. */
  function rippleRings(d: DrawnDepth, animate: boolean): void {
    const m = d.model;
    if (m.kind !== "ripple") return;
    const towers = new Map(m.towers.map((t) => [t.key, t]));
    for (const it of d.list) it.el.classList.add("ts-dim");
    const show = (r: number) => {
      for (const it of d.list) {
        const t = towers.get(it.key);
        if (t && t.ring != null && t.ring <= r) {
          it.el.classList.remove("ts-dim");
          it.el.classList.add(`ts-r${Math.min(t.ring, 3)}`);
        }
      }
    };
    const target = m.towers.find((t) => t.ring === 0);
    const targetPill = () => {
      if (!target || depth !== d) return;
      d.curPill?.remove();
      d.curPill = depthPill(doc, DL, d, target.key, m.file, "ts-cur-pill");
    };
    if (!animate) {
      show(m.maxRing);
      targetPill();
      return;
    }
    for (let r = 0; r <= m.maxRing; r++) later(300 + r * 650, () => depth === d && show(r));
    later(350, targetPill);
  }

  async function showDepth(model: DepthModel, o: DepthShowOptions = {}): Promise<void> {
    if (destroyed || !model) return;
    const token = ++depthToken;
    const animOpt = o.animate ?? true;
    const anim = animOpt && !reduced;
    const follow = o.follow ?? true;
    if (follow === "always") userCam = false;
    const shouldFollow = () => follow !== false && !userCam;

    // same layout, still on screen: only classes, the packet and the camera move
    if (depth && depth.key === model.key && depth.kind === model.kind && mode === model.kind) {
      const d = depth;
      // a graded pick lifts the veil: then the full stack rises (spec §8)
      const unveil = d.model.kind === "stands" && d.model.veil && model.kind === "stands" && !model.veil;
      enterDepth(model.kind);
      applyDepthState(d, model, DL);
      // the keyboard can't stay on a block that is hidden now (a predict prompt began)
      const focused = focusKey ? d.items.get(focusKey) : undefined;
      if (focused && !isReadable(focused)) clearFocus();
      if (model.kind === "street") streetStep(d, model, anim, shouldFollow());
      else markStage(model);
      if (unveil && anim) riseUp(d);
      return;
    }

    const prev = depth;
    finishTweens();
    removeHoverPill();
    cancel(hopTween);
    hopTween = null;
    enterDepth(model.kind);
    clearFocus();
    const d = drawDepth(doc, DL, model, ids);
    depth = d;
    applyDepthState(d, model, DL);
    userCam = false;
    lastFocus = null;

    if (model.kind === "street") {
      const sameRoute = !!prev && prev.model.kind === "street" && prev.model.route.r === model.route.r;
      if (sameRoute || !animOpt) {
        // an unfold or error toggle, or a restore: no overview, no entrance
        if (!cam) applyCam(fitCam(d.box, 1.05));
        streetStep(d, model, false, follow !== false);
        return;
      }
      // overview first, then the camera settles on the current block
      applyCam(fitCam(d.box, 1.05));
      const t = anim ? depthEntrance(d) : 0;
      streetStep(d, model, false, false);
      await wait(Math.max(300, t));
      if (token !== depthToken || destroyed || depth !== d || d.model.kind !== "street") return;
      if (shouldFollow()) followBlock(d.model.current, anim);
      return;
    }
    applyCam(fitCam(d.box, 1.15));
    markStage(model);
    let t = 0;
    if (model.kind === "stands") {
      if (!model.veil) {
        if (anim) t = depthEntrance(d);
        rippleUp(d);
      }
    } else rippleRings(d, anim);
    if (t) await wait(t);
  }

  function pulse(key: string): void {
    const it = depth?.items.get(blockKeyOf(key));
    if (!it) return;
    it.el.classList.add("ts-pulse");
    later(4600, () => it.el.classList.remove("ts-pulse"));
  }

  /** The stack above the foundation rises, then a ring spreads up it. Nothing under reduced motion. */
  function riseUp(d: DrawnDepth): void {
    if (reduced) return;
    depthEntrance(d, (it) => it.el.classList.contains("ts-l0"));
    rippleUp(d);
  }

  function rise(): void {
    const d = depth;
    const m = d?.model;
    if (!d || !m || m.kind !== "stands" || mode !== "stands" || !m.veil) return;
    applyDepthState(d, { ...m, veil: false }, DL);
    updateOverview();
    riseUp(d);
  }

  /* ── minimap ─────────────────────────────────────────────────────────────── */

  function drawMinimap(): void {
    const m = mm;
    if (!m) return;
    clearEl(m.svg);
    m.nodes.clear();
    m.links.clear();
    m.cam = null;
    m.k = 0;
    if (!map) return;
    const P = map.P;
    const box = boxOf(P);
    const pad = 10;
    const bw = Math.max(1, box[2] - box[0]);
    const bh = Math.max(1, box[3] - box[1]);
    const k = Math.min((MM_W - pad * 2) / bw, (MM_H - pad * 2) / bh);
    const ox = (MM_W - bw * k) / 2 - box[0] * k;
    const oy = (MM_H - bh * k) / 2 - box[1] * k;
    Object.assign(m, { k, ox, oy });
    const tx = (p: Pt) => `${r2(p[0] * k + ox)},${r2(p[1] * k + oy)}`;
    for (const l of P.links) m.links.set(l.id, svgEl(doc, "polyline", { class: "ts-mm-link", points: l.pts.map(tx).join(" ") }, m.svg));
    for (const e of P.ents) {
      const x = e.base[0] * k + ox;
      const y = e.base[1] * k + oy;
      const r = Math.max(2.4, e.s * 1.25);
      m.nodes.set(e.id, svgEl(doc, "path", { class: "ts-mm-node", d: `M${r2(x)},${r2(y - r * 0.55)} L${r2(x + r)},${r2(y)} L${r2(x)},${r2(y + r * 0.55)} L${r2(x - r)},${r2(y)} Z` }, m.svg));
    }
    m.cam = svgEl(doc, "rect", { class: "ts-mm-cam", x: 0, y: 0, width: 10, height: 10, rx: 2 }, m.svg);
    syncMinimap();
    drawMinimapCam();
  }

  function drawMinimapCam(): void {
    const m = mm;
    if (!m || !m.cam || !cam || !m.k || mode !== "map") return;
    const x = cam.x * m.k + m.ox;
    const y = cam.y * m.k + m.oy;
    const w = cam.w * m.k;
    const h = cam.h * m.k;
    const cx = clamp(x, 1, MM_W - 1);
    const cy = clamp(y, 1, MM_H - 1);
    setAttrs(m.cam, { x: r2(cx), y: r2(cy), width: r2(Math.max(6, Math.min(MM_W - 1, x + w) - cx)), height: r2(Math.max(6, Math.min(MM_H - 1, y + h) - cy)) });
    m.cam.classList.toggle("ts-all", x <= 2 && y <= 2 && x + w >= MM_W - 2 && y + h >= MM_H - 2);
  }

  function syncMinimap(): void {
    const m = mm;
    if (!m || !map) return;
    if (mode !== null && mode !== "map") {
      for (const [id, n] of m.nodes) n.setAttribute("class", "ts-mm-node" + (mmStage && id === mmStage ? " ts-a" : mmStage ? " ts-g" : ""));
      for (const n of m.links.values()) n.setAttribute("class", "ts-mm-link");
      return;
    }
    for (const [id, n] of m.nodes) {
      const c = map.ents.get(id)?.el.classList;
      n.setAttribute("class", "ts-mm-node" + (c?.contains("ts-active") ? " ts-a" : c?.contains("ts-ghost") ? " ts-g" : c?.contains("ts-visited") ? " ts-v" : ""));
    }
    for (const [id, n] of m.links) n.setAttribute("class", "ts-mm-link" + (map.links.get(id)?.trail.classList.contains("ts-on") ? " ts-t" : ""));
  }

  function detachMinimap(): void {
    if (!mm) return;
    mm.svg.removeEventListener("click", mm.onClick);
    mm.svg.remove();
    mm = null;
  }

  function attachMinimap(el: HTMLElement): () => void {
    detachMinimap();
    const s = svgEl(doc, "svg", { class: "ts-minimap", viewBox: `0 0 ${MM_W} ${MM_H}`, preserveAspectRatio: "xMidYMid meet", "aria-hidden": "true", focusable: "false" }, el);
    if (mode !== null && mode !== "map") s.classList.add("ts-mm-locked");
    const m: Minimap = {
      svg: s,
      k: 0,
      ox: 0,
      oy: 0,
      cam: null,
      nodes: new Map(),
      links: new Map(),
      onClick: (ev) => {
        if (mode !== "map" || !cam || !m.k) return;
        const rect = s.getBoundingClientRect();
        if (!rect.width || !rect.height) return;
        const sc = Math.min(rect.width / MM_W, rect.height / MM_H);
        const vx = (ev.clientX - rect.left - (rect.width - MM_W * sc) / 2) / sc;
        const vy = (ev.clientY - rect.top - (rect.height - MM_H * sc) / 2) / sc;
        const target = camAt((vx - m.ox) / m.k, (vy - m.oy) / m.k, cam.z);
        userCam = true;
        moveCam(target, true);
        emit("camera", { ...target });
      },
    };
    s.addEventListener("click", m.onClick);
    mm = m;
    drawMinimap();
    if (mode !== null && mode !== "map") syncMinimap();
    return () => {
      if (mm === m) detachMinimap();
    };
  }

  /* ── focus, spotlight, zoom ──────────────────────────────────────────────── */

  function focus(target: IdSet | "all", o: FocusOptions = {}, resizing = false): void {
    if (destroyed) return;
    const anim = (o.animate ?? true) && !reduced;
    if (mode === "map" && map) {
      const P = map.P;
      let box: Box;
      if (target === "all") box = unionBox([boxOf(P), ...shownLabelRects]) ?? boxOf(P);
      else {
        const set = toSet(target);
        box = P.ents.some((e) => set.has(e.id)) ? boxOf(P, set) : boxOf(P);
      }
      const next = fitCam(box, o.maxZoom ?? 1.2);
      lastFocus = { ids: target, maxZoom: o.maxZoom };
      const keep = !!o.keep && !!cam && boxInside(box, safeRect(cam), 28 / cam.z) && Math.abs(cam.z - next.z) / next.z < 0.14;
      userCam = false;
      if (!keep) moveCam(next, anim, resizing);
      return;
    }
    const d = depth;
    if (d && mode !== null && mode !== "map") {
      let box = d.box;
      if (target !== "all") {
        const boxes: Box[] = [];
        for (const k of toSet(target)) {
          const it = d.items.get(k) ?? d.items.get(blockKeyOf(k));
          if (it) boxes.push(bboxOf(it.geom.sil));
        }
        box = unionBox(boxes) ?? d.box;
      }
      lastFocus = { ids: target, maxZoom: o.maxZoom };
      userCam = false;
      moveCam(fitCam(box, o.maxZoom ?? (d.kind === "street" ? 1.05 : 1.15)), anim);
    }
  }

  function recenter(): void {
    if (destroyed || !cam) return;
    userCam = false;
    if (mode === "map") {
      focus(lastFocus?.ids ?? "all", { animate: true, maxZoom: lastFocus?.maxZoom });
      return;
    }
    if (depth) {
      lastFocus = null;
      moveCam(fitCam(depth.box, depth.kind === "street" ? 1.05 : 1.15), true);
    }
  }

  function zoomBy(k: number): void {
    if (destroyed || !cam || !(k > 0) || !Number.isFinite(k)) return;
    const [cx, cy] = safeCenter(cam);
    const target = camAt(cx, cy, clamp(cam.z * k, Z_MIN, Z_MAX));
    userCam = true;
    moveCam(target, true);
    emit("camera", { ...target });
  }

  /** Zoom by `k` keeping the scene point under (clientX, clientY) still. */
  function zoomAt(clientX: number, clientY: number, k: number): void {
    if (!cam) return;
    const rect = svg.getBoundingClientRect();
    const fx = rect.width ? (clientX - rect.left) / rect.width : 0.5;
    const fy = rect.height ? (clientY - rect.top) / rect.height : 0.5;
    const z = clamp(cam.z * k, Z_MIN, Z_MAX);
    const px = cam.x + fx * cam.w;
    const py = cam.y + fy * cam.h;
    const w = size.w / z;
    const h = size.h / z;
    camTween = null;
    applyCam({ x: px - fx * w, y: py - fy * h, w, h, z });
  }

  function spotlight(id: string): void {
    if (destroyed || reduced || mode !== "map" || !map) return;
    const e = map.P.byId.get(id);
    if (!e) return;
    const p = svgEl(doc, "path", { class: "ts-spot", d: ringPath(e, 0.7, 8), "aria-hidden": "true" }, L.floor);
    later(1400, () => p.remove());
  }

  /* ── keyboard: one tab stop, arrows move a focus ring ────────────────────── */

  function readingKeys(): string[] {
    if (mode === "map") return map ? map.reading : [];
    const d = depth;
    if (!d || d.model.kind === "ripple") return [];
    // steps not reached yet and a veiled stack are skipped, as a screen reader skips them
    return d.model.order.filter((b) => {
      const it = d.items.get(b.key);
      return !!it && isReadable(it);
    }).map((b) => b.key);
  }

  function elementFor(key: string): SVGGElement | null {
    if (mode === "map") return map?.ents.get(key)?.el ?? null;
    return depth?.items.get(key)?.el ?? null;
  }

  function itemBox(key: string): Box | null {
    if (mode === "map") return map?.P.byId.get(key)?.bbox ?? null;
    const it = depth?.items.get(key);
    return it ? bboxOf(it.geom.sil) : null;
  }

  function drawFocusRing(key: string): void {
    focusRing?.remove();
    focusRing = null;
    const e = map?.P.byId.get(key);
    if (e) focusRing = svgEl(doc, "path", { class: "ts-focusring", d: ringPath(e, 1.05, 10), "aria-hidden": "true" }, L.floor);
  }

  function setFocus(key: string | null): void {
    if (focusKey) elementFor(focusKey)?.classList.remove("ts-focused");
    focusRing?.remove();
    focusRing = null;
    focusKey = null;
    if (!key) {
      updateOverview();
      return;
    }
    const el = elementFor(key);
    if (!el) return;
    focusKey = key;
    el.classList.add("ts-focused");
    updateOverview();
    if (mode === "map") drawFocusRing(key);
    try {
      el.focus({ preventScroll: true });
    } catch {
      /* focus() on SVG is missing in very old engines */
    }
    const box = itemBox(key);
    if (box && cam) {
      const s = safeRect(cam);
      if (!boxInside(box, s, 24 / cam.z)) {
        const target = camAt((box[0] + box[2]) / 2, (box[1] + box[3]) / 2, cam.z);
        userCam = true;
        moveCam(target, true);
        emit("camera", { ...target });
      }
    }
  }

  /** Drop the keyboard focus ring (the drawing it pointed at is going). Keeps DOM focus in the host. */
  function clearFocus(): void {
    const active = doc.activeElement;
    if (active && active !== host && svg.contains(active)) {
      try {
        host.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
    }
    setFocus(null);
  }

  function startIndex(keys: string[]): number {
    const m = depth?.model;
    if (mode === "street" && m && m.kind === "street") return Math.max(0, keys.indexOf(m.current.key));
    if (mode === "stands" && m && m.kind === "stands" && m.selected) return Math.max(0, keys.indexOf(m.selected));
    return 0;
  }

  function eventFor(el: Element, via: "pointer" | "keyboard"): SelectEvent | null {
    const kind = el.getAttribute("data-kind");
    const id = el.getAttribute("data-id");
    if (!id) return null;
    if (kind === "entity") return { kind: "entity", id, via };
    if (kind === "block") {
      const key = blockKeyOf(id);
      const sym = depth?.items.get(key)?.sym;
      return sym == null ? { kind: "block", id: key, via } : { kind: "block", id: key, sym, via };
    }
    if (kind === "tower") {
      const path = depth?.items.get(id)?.path;
      return path == null ? { kind: "block", id, via } : { kind: "block", id, path, via };
    }
    return null;
  }

  function onKeyDown(ev: KeyboardEvent): void {
    if (ev.defaultPrevented || ev.altKey || ev.ctrlKey || ev.metaKey || destroyed) return;
    const t = ev.target;
    if (t instanceof Node && t !== host && !svg.contains(t)) return;
    const k = ev.key;
    if (k === "Tab") {
      // one tab stop: Shift+Tab from a block leaves the scene instead of landing on the host
      if (ev.shiftKey && t !== host) {
        try {
          host.focus({ preventScroll: true });
        } catch {
          /* ignore */
        }
      }
      return;
    }
    if (k === "ArrowRight" || k === "ArrowDown" || k === "ArrowLeft" || k === "ArrowUp" || k === "Home" || k === "End") {
      // after a click on the scene ← and → stay the tour's keys (the chrome steps the tour);
      // Tab into the scene, or ↑ ↓ Home End, and arrows move between the blocks
      if (byPointer && !focusKey && (k === "ArrowLeft" || k === "ArrowRight")) return;
      const keys = readingKeys();
      if (!keys.length) return;
      ev.preventDefault();
      byPointer = false;
      let i = focusKey ? keys.indexOf(focusKey) : -1;
      if (k === "Home") i = 0;
      else if (k === "End") i = keys.length - 1;
      else if (i < 0) i = startIndex(keys);
      else if (k === "ArrowRight" || k === "ArrowDown") i = (i + 1) % keys.length;
      else i = (i - 1 + keys.length) % keys.length;
      setFocus(keys[i]);
      return;
    }
    if (k === "Enter" || k === " " || k === "Spacebar") {
      const el = focusKey ? elementFor(focusKey) : null;
      if (!el) return;
      ev.preventDefault();
      const e = eventFor(el, "keyboard");
      if (e) emit("select", e);
      return;
    }
    if (k === "+" || k === "=") {
      ev.preventDefault();
      zoomBy(1.25);
    } else if (k === "-" || k === "_") {
      ev.preventDefault();
      zoomBy(0.8);
    } else if (k === "0") {
      ev.preventDefault();
      recenter();
    }
  }

  function onFocusOut(ev: FocusEvent): void {
    const to = ev.relatedTarget;
    if (to instanceof Node && host.contains(to)) return;
    setFocus(null);
  }

  function onFocusIn(ev: FocusEvent): void {
    const from = ev.relatedTarget;
    if (from instanceof Node && host.contains(from)) return; // moving inside the scene
    if (!focusingByPointer) byPointer = false; // came in by Tab (or a script): arrows move between blocks
  }

  /* ── pointer: drag pans, wheel and pinch zoom, click selects ─────────────── */

  const pointers = new Map<number, { x: number; y: number }>();
  let drag: Drag | null = null;
  let pinch: { d: number; mx: number; my: number } | null = null;
  let gesture = false;
  let wheelTimer = 0;

  function onPointerDown(ev: PointerEvent): void {
    if (ev.pointerType === "mouse" && ev.button !== 0) return;
    pointers.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
    if (pointers.size === 1) {
      gesture = false;
      drag = { id: ev.pointerId, x: ev.clientX, y: ev.clientY, moved: false, item: itemAt(ev.target, svg), rectW: svg.getBoundingClientRect().width };
    } else if (pointers.size === 2) {
      drag = null;
      gesture = true;
      svg.classList.remove("ts-grabbing");
      const [a, b] = [...pointers.values()];
      pinch = { d: Math.hypot(a.x - b.x, a.y - b.y), mx: (a.x + b.x) / 2, my: (a.y + b.y) / 2 };
      for (const id of pointers.keys()) {
        try {
          svg.setPointerCapture(id);
        } catch {
          /* the pointer may already be gone */
        }
      }
    }
  }

  function onPointerMove(ev: PointerEvent): void {
    const p = pointers.get(ev.pointerId);
    if (!p) return;
    p.x = ev.clientX;
    p.y = ev.clientY;
    if (pinch && pointers.size >= 2 && cam) {
      const [a, b] = [...pointers.values()];
      const d = Math.hypot(a.x - b.x, a.y - b.y);
      const mx = (a.x + b.x) / 2;
      const my = (a.y + b.y) / 2;
      const rect = svg.getBoundingClientRect();
      if (rect.width && rect.height) {
        const sx = cam.x + ((pinch.mx - rect.left) / rect.width) * cam.w;
        const sy = cam.y + ((pinch.my - rect.top) / rect.height) * cam.h;
        const z = clamp(cam.z * (d / Math.max(1, pinch.d)), Z_MIN, Z_MAX);
        const w = size.w / z;
        const h = size.h / z;
        camTween = null;
        applyCam({ x: sx - ((mx - rect.left) / rect.width) * w, y: sy - ((my - rect.top) / rect.height) * h, w, h, z });
        userCam = true;
      }
      pinch = { d, mx, my };
      return;
    }
    if (!drag || drag.id !== ev.pointerId || !cam) return;
    const dx = ev.clientX - drag.x;
    const dy = ev.clientY - drag.y;
    if (!drag.moved) {
      if (Math.hypot(dx, dy) < 4) return;
      drag.moved = true;
      try {
        svg.setPointerCapture(ev.pointerId);
      } catch {
        /* ignore */
      }
      svg.classList.add("ts-grabbing");
      removeHoverPill();
    }
    const upx = drag.rectW ? cam.w / drag.rectW : 1 / cam.z;
    camTween = null;
    applyCam({ ...cam, x: cam.x - dx * upx, y: cam.y - dy * upx });
    drag.x = ev.clientX;
    drag.y = ev.clientY;
    userCam = true;
  }

  function onPointerUp(ev: PointerEvent): void {
    if (!pointers.has(ev.pointerId)) return;
    pointers.delete(ev.pointerId);
    if (pinch) {
      if (pointers.size < 2) {
        pinch = null;
        emitCamera();
      }
      return;
    }
    const d = drag;
    if (!d || d.id !== ev.pointerId) return;
    drag = null;
    svg.classList.remove("ts-grabbing");
    if (d.moved) {
      emitCamera();
      return;
    }
    if (gesture || ev.type === "pointercancel" || !d.item || d.item.getAttribute("data-kind") === "tower") return;
    const e = eventFor(d.item, "pointer");
    if (e) {
      if (e.kind === "entity") selectedEntity = e.id;
      updateOverview();
      emit("select", e);
    }
  }

  function onWheel(ev: WheelEvent): void {
    if (!cam || destroyed) return;
    ev.preventDefault();
    let dy = ev.deltaY;
    if (ev.deltaMode === 1) dy *= 16;
    else if (ev.deltaMode === 2) dy *= size.h;
    zoomAt(ev.clientX, ev.clientY, clamp(Math.exp(-dy * (ev.ctrlKey ? 0.01 : 0.0022)), 0.5, 2));
    userCam = true;
    win.clearTimeout(wheelTimer);
    wheelTimer = win.setTimeout(emitCamera, 150);
  }

  function onMouseDown(ev: MouseEvent): void {
    if (ev.button !== 0) return;
    ev.preventDefault(); // no text selection while dragging; keyboard focus goes to the host instead
    byPointer = true;
    if (focusKey) clearFocus(); // a click ends moving between blocks by keyboard
    const a = doc.activeElement;
    if (a !== host && !(a && host.contains(a))) {
      focusingByPointer = true;
      try {
        host.focus({ preventScroll: true });
      } catch {
        /* ignore */
      } finally {
        focusingByPointer = false;
      }
    }
  }

  function onDblClick(ev: MouseEvent): void {
    const it = itemAt(ev.target, svg);
    if (!it || it.getAttribute("data-kind") !== "entity") return;
    const e = eventFor(it, "pointer");
    if (e) emit("open", e);
  }

  function removeHoverPill(): void {
    if (depth?.hoverPill) {
      depth.hoverPill.remove();
      depth.hoverPill = null;
    }
  }

  function showHoverPill(el: Element): void {
    removeHoverPill();
    const d = depth;
    if (!d || mode === null || mode === "map") return;
    if (el.classList.contains("ts-ahead") || (DL.root.classList.contains("ts-veil") && !el.classList.contains("ts-l0"))) return;
    const id = el.getAttribute("data-id");
    const it = id ? d.items.get(id) : undefined;
    if (!id || !it) return;
    d.hoverPill = depthPill(doc, DL, d, id, it.hover, "ts-hover-pill");
  }

  function onPointerOver(ev: PointerEvent): void {
    if (ev.pointerType !== "mouse" || drag?.moved) return;
    const it = itemAt(ev.target, svg);
    if (!it || it === hoverEl || it.hasAttribute("data-label-for")) return;
    hoverEl = it;
    showHoverPill(it);
    updateOverview();
    const e = eventFor(it, "pointer");
    if (e) emit("hover", e);
  }

  function onPointerOut(ev: PointerEvent): void {
    if (ev.pointerType !== "mouse") return;
    const it = itemAt(ev.target, svg);
    if (!it || it !== hoverEl) return;
    if (itemAt(ev.relatedTarget, svg) === it) return;
    hoverEl = null;
    removeHoverPill();
    updateOverview();
    emit("hover", null);
  }

  svg.addEventListener("pointerdown", onPointerDown);
  svg.addEventListener("pointermove", onPointerMove);
  svg.addEventListener("pointerup", onPointerUp);
  svg.addEventListener("pointercancel", onPointerUp);
  svg.addEventListener("pointerover", onPointerOver);
  svg.addEventListener("pointerout", onPointerOut);
  svg.addEventListener("wheel", onWheel, { passive: false });
  svg.addEventListener("mousedown", onMouseDown);
  svg.addEventListener("dblclick", onDblClick);
  host.addEventListener("keydown", onKeyDown);
  host.addEventListener("focusout", onFocusOut);
  host.addEventListener("focusin", onFocusIn);

  /* ── size, visibility, motion preference ─────────────────────────────────── */

  function onResize(): void {
    if (destroyed) return;
    const w = host.clientWidth;
    const h = host.clientHeight;
    if (!w || !h) return; // collapsed or hidden: keep everything as it is
    if (sizeKnown && w === size.w && h === size.h) return;
    const firstReal = !sizeKnown;
    const old = cam;
    const previousTarget = userCam && camTween ? camTween.to : old;
    const center = previousTarget ? safeCenter(previousTarget) : null;
    size = { w, h };
    sizeKnown = true;
    if (!old || !previousTarget || !center) return;
    camTween = null;
    // Set the new viewport dimensions at the current zoom before easing to the new fit.
    // This prevents the SVG from scaling the old viewBox to the new host size.
    applyCam({ ...old, w: w / old.z, h: h / old.z });
    const animate = !firstReal;
    if (userCam && !firstReal) {
      moveCam(camAt(center[0], center[1], previousTarget.z), animate, true);
      return;
    }
    if (mode === "map" && map) {
      if (lastFocus) focus(lastFocus.ids, { animate, maxZoom: lastFocus.maxZoom }, true);
      else moveCam(fitCam(boxOf(map.P), 1.2), animate, true);
    } else if (depth && depth.model.kind === "street") {
      followBlock(depth.model.current, animate);
    } else if (depth) moveCam(fitCam(depth.box, 1.15), animate, true);
  }
  const ro =
    typeof win.ResizeObserver === "function"
      ? new win.ResizeObserver(onResize)
      : null;
  ro?.observe(host);

  const io =
    typeof win.IntersectionObserver === "function"
      ? new win.IntersectionObserver((entries) => {
          onScreen = entries.some((e) => e.isIntersecting);
          if (onScreen) kick();
        })
      : null;
  io?.observe(host);

  const onVisibility = () => {
    if (!doc.hidden) kick();
  };
  doc.addEventListener("visibilitychange", onVisibility);

  function setReduced(v: boolean): void {
    if (v === reduced) return;
    reduced = v;
    host.classList.toggle("ts-reduced", v);
    if (v) {
      finishTweens();
      clearPackets();
    }
    applyVisuals();
    kick();
  }
  const onMotionPref = () => {
    if (reducedFromOS && mq) setReduced(mq.matches);
  };
  mq?.addEventListener?.("change", onMotionPref);

  /* ── the public surface ──────────────────────────────────────────────────── */

  function destroy(): void {
    if (destroyed) return;
    finishTweens(); // settles pending showDepth / showMap waits
    destroyed = true;
    if (rafId) win.cancelAnimationFrame(rafId);
    rafId = 0;
    win.clearTimeout(wheelTimer);
    ro?.disconnect();
    io?.disconnect();
    doc.removeEventListener("visibilitychange", onVisibility);
    mq?.removeEventListener?.("change", onMotionPref);
    host.removeEventListener("keydown", onKeyDown);
    host.removeEventListener("focusout", onFocusOut);
    host.removeEventListener("focusin", onFocusIn);
    svg.removeEventListener("pointerdown", onPointerDown);
    svg.removeEventListener("pointermove", onPointerMove);
    svg.removeEventListener("pointerup", onPointerUp);
    svg.removeEventListener("pointercancel", onPointerUp);
    svg.removeEventListener("pointerover", onPointerOver);
    svg.removeEventListener("pointerout", onPointerOut);
    svg.removeEventListener("wheel", onWheel);
    svg.removeEventListener("mousedown", onMouseDown);
    svg.removeEventListener("dblclick", onDblClick);
    detachMinimap();
    svg.remove();
    host.classList.remove("ts-host", "ts-reduced");
    if (prevAttrs.role === null) host.removeAttribute("role");
    if (prevAttrs.tabindex === null) host.removeAttribute("tabindex");
    if (prevAttrs.label === null) host.removeAttribute("aria-label");
    else host.setAttribute("aria-label", prevAttrs.label);
    for (const set of Object.values(listeners)) set.clear();
    tweens = [];
    flows = [];
    packets = [];
    map = null;
    depth = null;
    cache.clear();
  }

  return {
    get mode() {
      return mode;
    },
    get camera() {
      return cam ? { ...cam } : null;
    },
    showMap,
    setVisuals(v: VisualState) {
      visuals = v ?? {};
      visualsSeq++;
      applyVisuals();
    },
    linkId(from: string, to: string) {
      return map?.P.links.find((l) => (l.from === from && l.to === to) || (l.from === to && l.to === from))?.id ?? null;
    },
    setFlows(list: readonly FlowSpec[]) {
      if (destroyed) return;
      flowSpecs = list ?? [];
      setFlowsInternal(resolveFlows(flowSpecs));
    },
    focus,
    spotlight,
    zoomBy,
    recenter,
    setInsets(i: Partial<Insets>) {
      insets = mergeInsets(insets, i);
    },
    setOptions(o: { reduced?: boolean; packets?: boolean }) {
      if (destroyed || !o) return;
      if (o.reduced !== undefined) {
        reducedFromOS = false;
        setReduced(!!o.reduced);
      }
      if (o.packets !== undefined) {
        packetsOn = !!o.packets;
        if (!packetsOn) clearPackets();
        else kick();
      }
    },
    showDepth,
    pulse,
    rise,
    attachMinimap,
    on<K extends keyof TourEvents>(type: K, cb: (e: TourEvents[K]) => void) {
      const set = listeners[type] as Set<(e: TourEvents[K]) => void>;
      set.add(cb);
      return () => {
        set.delete(cb);
      };
    },
    destroy,
  };
}
