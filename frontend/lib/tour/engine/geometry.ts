/**
 * Projection and plane geometry for the scene (pure, no DOM).
 *
 * Plan space is the ground: x and y in plan units, z in px up. `iso()` projects it 2:1:
 * one unit along x moves 14 px right and 7 px down, one unit along y 14 px right and 7 px up.
 */
import type { Box, Pt } from "./types";

export const UX = 14;
export const UY = 7;
/** Screen px per plan unit along either ground axis. */
export const UNIT = Math.hypot(UX, UY);

export const r2 = (v: number): number => Math.round(v * 100) / 100;
export const clamp = (v: number, a: number, b: number): number => Math.max(a, Math.min(b, v));
export const lerp = (a: number, b: number, t: number): number => a + (b - a) * t;

export const EASE = {
  inOut: (t: number): number => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2),
  out: (t: number): number => 1 - Math.pow(1 - t, 3),
  back: (t: number): number => {
    const c1 = 1.5;
    const c3 = c1 + 1;
    return 1 + c3 * Math.pow(t - 1, 3) + c1 * Math.pow(t - 1, 2);
  },
};

export function iso(x: number, y: number, z = 0): Pt {
  return [UX * (x + y), UY * (x - y) - z];
}

/** A closed path through `pts` with each corner rounded by `r` (one radius, or one per corner). */
export function roundPoly(pts: readonly Pt[], r: number | readonly number[]): string {
  const n = pts.length;
  let d = "";
  const rad = (i: number) => (typeof r === "number" ? r : (r[i] ?? 0));
  const cut = (a: Pt, b: Pt, k: number): Pt => {
    const dx = b[0] - a[0];
    const dy = b[1] - a[1];
    const L = Math.hypot(dx, dy) || 1;
    const t = Math.min(k, L / 2) / L;
    return [a[0] + dx * t, a[1] + dy * t];
  };
  for (let i = 0; i < n; i++) {
    const prev = pts[(i - 1 + n) % n];
    const cur = pts[i];
    const next = pts[(i + 1) % n];
    const a = cut(cur, prev, rad(i));
    const b = cut(cur, next, rad(i));
    d += `${i ? "L" : "M"}${r2(a[0])},${r2(a[1])} Q${r2(cur[0])},${r2(cur[1])} ${r2(b[0])},${r2(b[1])} `;
  }
  return d + "Z";
}

/** One rounded corner of a polyline: where the line leaves for the curve, and where it rejoins. */
interface Corner {
  a: Pt;
  c: Pt;
  b: Pt;
}

function corners(pts: readonly Pt[], r: number): Corner[] {
  const out: Corner[] = [];
  for (let i = 1; i < pts.length - 1; i++) {
    const [ax, ay] = pts[i - 1];
    const [bx, by] = pts[i];
    const [cx, cy] = pts[i + 1];
    const l1 = Math.hypot(bx - ax, by - ay);
    const l2 = Math.hypot(cx - bx, cy - by);
    if (l1 < 0.01 || l2 < 0.01) continue;
    const k = Math.min(r, l1 / 2, l2 / 2);
    out.push({
      a: [bx + ((ax - bx) / l1) * k, by + ((ay - by) / l1) * k],
      c: [bx, by],
      b: [bx + ((cx - bx) / l2) * k, by + ((cy - by) / l2) * k],
    });
  }
  return out;
}

/** An open path through `pts` with rounded corners (links). */
export function roundLine(pts: readonly Pt[], r = 9): string {
  if (!pts.length) return "";
  let d = `M${r2(pts[0][0])},${r2(pts[0][1])}`;
  for (const k of corners(pts, r)) {
    d += ` L${r2(k.a[0])},${r2(k.a[1])} Q${r2(k.c[0])},${r2(k.c[1])} ${r2(k.b[0])},${r2(k.b[1])}`;
  }
  const e = pts[pts.length - 1];
  return d + ` L${r2(e[0])},${r2(e[1])}`;
}

/**
 * Points every `step` px along the path `roundLine(pts, r)` draws, the last point included.
 * Packets ride on these, so nothing has to ask the DOM for `getPointAtLength`.
 */
export function roundLineSamples(pts: readonly Pt[], r = 9, step = 3): { samples: Pt[]; len: number } {
  if (pts.length < 2) return { samples: pts.length ? [[pts[0][0], pts[0][1]]] : [], len: 0 };
  // a dense polyline that follows the drawn path: straight runs plus 10-piece quadratic corners
  const dense: Pt[] = [[pts[0][0], pts[0][1]]];
  for (const k of corners(pts, r)) {
    dense.push(k.a);
    for (let i = 1; i <= 10; i++) {
      const t = i / 10;
      const u = 1 - t;
      dense.push([u * u * k.a[0] + 2 * u * t * k.c[0] + t * t * k.b[0], u * u * k.a[1] + 2 * u * t * k.c[1] + t * t * k.b[1]]);
    }
  }
  const last = pts[pts.length - 1];
  dense.push([last[0], last[1]]);
  const len = polyLen(dense);
  const samples: Pt[] = [];
  let seg = 1;
  let segStart = 0;
  for (let d = 0; d <= len; d += step) {
    while (seg < dense.length - 1 && segStart + dist(dense[seg - 1], dense[seg]) < d) {
      segStart += dist(dense[seg - 1], dense[seg]);
      seg++;
    }
    const a = dense[seg - 1];
    const b = dense[seg];
    const L = dist(a, b);
    const t = L ? clamp((d - segStart) / L, 0, 1) : 0;
    samples.push([lerp(a[0], b[0], t), lerp(a[1], b[1], t)]);
  }
  samples.push([last[0], last[1]]);
  return { samples, len };
}

const dist = (a: Pt, b: Pt): number => Math.hypot(b[0] - a[0], b[1] - a[1]);

/** Convex hull (monotone chain), counter-clockwise in screen coordinates. */
export function hull(points: readonly Pt[]): Pt[] {
  const p = points.map((q): Pt => [q[0], q[1]]).sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (p.length < 3) return p;
  const cross = (o: Pt, a: Pt, b: Pt) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lo: Pt[] = [];
  const up: Pt[] = [];
  for (const q of p) {
    while (lo.length >= 2 && cross(lo[lo.length - 2], lo[lo.length - 1], q) <= 0) lo.pop();
    lo.push(q);
  }
  for (let i = p.length - 1; i >= 0; i--) {
    const q = p[i];
    while (up.length >= 2 && cross(up[up.length - 2], up[up.length - 1], q) <= 0) up.pop();
    up.push(q);
  }
  return lo.slice(0, -1).concat(up.slice(0, -1));
}

/** Point in a convex polygon (on the edge counts as inside). */
export function inside(pt: Pt, poly: readonly Pt[]): boolean {
  let sign = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    const c = (b[0] - a[0]) * (pt[1] - a[1]) - (b[1] - a[1]) * (pt[0] - a[0]);
    if (Math.abs(c) < 1e-9) continue;
    const s = Math.sign(c);
    if (!sign) sign = s;
    else if (s !== sign) return false;
  }
  return true;
}

/** Trim the start of a polyline where it runs inside `poly`, leaving `gap` px clear of the edge. */
export function clipStart(pts: readonly Pt[], poly: readonly Pt[] | null | undefined, gap: number): Pt[] {
  const copy = pts.map((p): Pt => [p[0], p[1]]);
  if (!poly || copy.length < 2 || !inside(copy[0], poly)) return copy;
  for (let i = 0; i < copy.length - 1; i++) {
    const a = copy[i];
    const b = copy[i + 1];
    if (inside(b, poly)) continue;
    let lo = 0;
    let hi = 1;
    for (let k = 0; k < 26; k++) {
      const m = (lo + hi) / 2;
      if (inside([a[0] + (b[0] - a[0]) * m, a[1] + (b[1] - a[1]) * m], poly)) lo = m;
      else hi = m;
    }
    const L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1;
    const t = Math.min(1, hi + gap / L);
    return [[a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], ...copy.slice(i + 1)];
  }
  return copy;
}

export function clipEnd(pts: readonly Pt[], poly: readonly Pt[] | null | undefined, gap: number): Pt[] {
  return clipStart([...pts].reverse(), poly, gap).reverse();
}

export function bboxOf(pts: readonly Pt[]): Box {
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const [x, y] of pts) {
    x0 = Math.min(x0, x);
    y0 = Math.min(y0, y);
    x1 = Math.max(x1, x);
    y1 = Math.max(y1, y);
  }
  return [x0, y0, x1, y1];
}

/** Union of boxes; null when there are none. */
export function unionBox(boxes: readonly Box[]): Box | null {
  if (!boxes.length) return null;
  let [x0, y0, x1, y1] = boxes[0];
  for (const b of boxes) {
    x0 = Math.min(x0, b[0]);
    y0 = Math.min(y0, b[1]);
    x1 = Math.max(x1, b[2]);
    y1 = Math.max(y1, b[3]);
  }
  return [x0, y0, x1, y1];
}

/** Boxes overlap, with `pad` px of slack. */
export function hit(a: Box, b: Box, pad = 0): boolean {
  return a[0] < b[2] + pad && a[2] > b[0] - pad && a[1] < b[3] + pad && a[3] > b[1] - pad;
}

export function segHitsRect(p: Pt, q: Pt, r: Box): boolean {
  if (Math.max(p[0], q[0]) < r[0] || Math.min(p[0], q[0]) > r[2] || Math.max(p[1], q[1]) < r[1] || Math.min(p[1], q[1]) > r[3]) return false;
  for (let i = 0; i <= 8; i++) {
    const x = lerp(p[0], q[0], i / 8);
    const y = lerp(p[1], q[1], i / 8);
    if (x >= r[0] && x <= r[2] && y >= r[1] && y <= r[3]) return true;
  }
  return false;
}

export function polyLen(pts: readonly Pt[]): number {
  let L = 0;
  for (let i = 1; i < pts.length; i++) L += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
  return L;
}

/** The point `d` px along a polyline, and the unit direction of the segment it lies on. */
export function pointAlong(pts: readonly Pt[], d: number): { p: Pt; dir: Pt } {
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1];
    const b = pts[i];
    const L = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (d <= L || i === pts.length - 1) {
      const t = L ? clamp(d / L, 0, 1) : 0;
      return { p: [lerp(a[0], b[0], t), lerp(a[1], b[1], t)], dir: [(b[0] - a[0]) / (L || 1), (b[1] - a[1]) / (L || 1)] };
    }
    d -= L;
  }
  const last = pts[pts.length - 1];
  return { p: last ? [last[0], last[1]] : [0, 0], dir: [1, 0] };
}

/** True when box `b` sits inside the camera rect `c` with `m` units to spare. */
export function boxInside(b: Box, c: { x: number; y: number; w: number; h: number }, m: number): boolean {
  return b[0] >= c.x + m && b[1] >= c.y + m && b[2] <= c.x + c.w - m && b[3] <= c.y + c.h - m;
}
