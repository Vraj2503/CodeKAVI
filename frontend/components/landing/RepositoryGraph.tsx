"use client";

import { useEffect, useRef } from "react";

/* ── the hero graph ─────────────────────────────────────────
   The files are Starlette's real module layout, and the dashed
   nodes are the two imports that do not resolve inside the
   project — the picture shows a real dependency graph, not a
   decorative mesh. */

type GraphNode = {
  id: number;
  name: string;
  u: number;
  v: number;
  role: string;
  ghost: boolean;
  key: boolean;
  ph: number;
  x: number;
  y: number;
};

const GRAPH_SOURCE: [string, number, number, string, number?, number?][] = [
  ["applications.py", 0.6, 0.12, "entry_point", 0, 1],
  ["routing.py", 0.8, 0.3, "core_module", 0, 1],
  ["middleware/errors.py", 0.93, 0.1, "shared_utility"],
  ["requests.py", 0.6, 0.52, "core_module", 0, 1],
  ["responses.py", 0.82, 0.62, "core_module", 0, 1],
  ["datastructures.py", 0.34, 0.9, "shared_utility"],
  ["_utils.py", 0.96, 0.8, "shared_utility"],
  ["background.py", 0.08, 0.12, "shared_utility"],
  ["concurrency.py", 0.3, 0.14, "shared_utility"],
  ["endpoints.py", 0.67, 0.3, "core_module"],
  ["websockets.py", 0.5, 0.74, "core_module"],
  ["middleware/base.py", 0.76, 0.08, "shared_utility"],
  ["staticfiles.py", 0.05, 0.84, "core_module"],
  ["templating.py", 0.12, 0.92, "shared_utility"],
  ["exceptions.py", 0.52, 0.3, "core_module"],
  ["config.py", 0.06, 0.7, "config"],
  ["types.py", 0.9, 0.92, "shared_utility"],
  ["status.py", 0.7, 0.94, "shared_utility"],
  ["starlette._exceptions", 0.92, 0.46, "unresolved", 1, 1],
  ["itsdangerous", 0.7, 0.76, "unresolved", 1, 1],
];

const GRAPH_EDGES: [number, number, number?][] = [
  [0, 1],
  [0, 2],
  [0, 11],
  [1, 3],
  [1, 4],
  [1, 6],
  [1, 9],
  [1, 14],
  [2, 4],
  [3, 5],
  [4, 5],
  [7, 8],
  [8, 14],
  [3, 10],
  [10, 17],
  [12, 13],
  [12, 15],
  [12, 5],
  [4, 16],
  [9, 3],
  [1, 18, 1],
  [4, 19, 1],
];

export function RepositoryGraph({ decorative = false }: { decorative?: boolean }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const cv = canvasRef.current;
    const hero = cv?.parentElement;
    const text = hero?.querySelector(".hero__text");
    if (!cv || !hero) return;
    const ctx = cv.getContext("2d");
    if (!ctx) return;

    const root = cv.closest<HTMLElement>(".lp, .db") ?? document.documentElement;
    const css = getComputedStyle(root);
    const accent = css.getPropertyValue("--acc").trim();
    const amber = css.getPropertyValue("--amb").trim();
    const ink = css.getPropertyValue("--ink").trim();
    const paper = css.getPropertyValue("--paper").trim();
    const mono = css.getPropertyValue("--mono").trim();

    const nodes: GraphNode[] = GRAPH_SOURCE.map((n, i) => ({
      id: i,
      name: n[0],
      u: n[1],
      v: n[2],
      role: n[3],
      ghost: n[4] === 1,
      key: n[5] === 1,
      ph: i * 1.7,
      x: 0,
      y: 0,
    }));
    const edges = GRAPH_EDGES.map((e, i) => ({
      a: nodes[e[0]],
      b: nodes[e[1]],
      open: Boolean(e[2]),
      t: i * 0.13,
    }));

    const calm = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const startedAt = performance.now();

    let width = 0;
    let height = 0;
    let scale = 1;
    let narrow = false;
    let box = { x: 0, y: 0, w: 0, h: 0 };
    let pointerX = -999;
    let pointerY = -999;
    let hot: GraphNode | null = null;
    let running = false;
    let frame = 0;

    function size() {
      const dpr = window.devicePixelRatio || 1;
      const rect = cv!.getBoundingClientRect();
      width = rect.width;
      height = rect.height;
      cv!.width = width * dpr;
      cv!.height = height * dpr;
      ctx!.setTransform(dpr, 0, 0, dpr, 0, 0);
      narrow = width < 820;
      scale = Math.max(0.9, Math.min(1.35, width / 1100));
      box = { x: width * 0.05, y: height * 0.1, w: width * 0.9, h: height * 0.82 };
    }

    function place(t: number) {
      for (const node of nodes) {
        let x = box.x + node.u * box.w + Math.sin(t * 0.0005 + node.ph) * 16;
        let y =
          box.y +
          (narrow && text ? 0.48 + node.v * 0.52 : node.v) * box.h +
          Math.cos(t * 0.0004 + node.ph * 1.3) * 16;
        const dx = pointerX - x;
        const dy = pointerY - y;
        const d = Math.hypot(dx, dy);
        if (d < 170 * scale) {
          const push = (1 - d / (170 * scale)) * 16;
          x += (dx / d) * push;
          y += (dy / d) * push;
        }
        node.x = x;
        node.y = y;
      }
    }

    function draw(now: number) {
      const t = now - startedAt;
      place(t);
      ctx!.clearRect(0, 0, width, height);

      const canvasRect = cv!.getBoundingClientRect();
      const textRect = text?.getBoundingClientRect();
      const keep = textRect ? {
        l: textRect.left - canvasRect.left - 30,
        r: textRect.right - canvasRect.left + 30,
        t: textRect.top - canvasRect.top - 30,
        b: textRect.bottom - canvasRect.top + 30,
      } : { l: 0, r: 0, t: 0, b: 0 };
      const covered = (x: number, y: number) =>
        x > keep.l && x < keep.r && y > keep.t && y < keep.b;

      hot = null;
      let best = 38 * scale;
      for (const node of nodes) {
        const d = Math.hypot(node.x - pointerX, node.y - pointerY);
        if (d < best) {
          best = d;
          hot = node;
        }
      }

      for (const edge of edges) {
        const lit =
          hot !== null && (edge.a === hot || edge.b === hot);
        const dim =
          covered(edge.a.x, edge.a.y) ||
          covered(edge.b.x, edge.b.y) ||
          covered((edge.a.x + edge.b.x) / 2, (edge.a.y + edge.b.y) / 2);

        ctx!.save();
        ctx!.lineWidth = (lit ? 2.2 : 1.2) * Math.min(scale, 1.2);
        ctx!.strokeStyle = edge.open ? amber : accent;
        ctx!.globalAlpha = hot && !lit ? 0.2 : lit ? 1 : dim ? 0.14 : 0.55;
        if (edge.open) ctx!.setLineDash([5, 5]);
        const cx = (edge.a.x + edge.b.x) / 2;
        const cy = (edge.a.y + edge.b.y) / 2 - 18;
        ctx!.beginPath();
        ctx!.moveTo(edge.a.x, edge.a.y);
        ctx!.quadraticCurveTo(cx, cy, edge.b.x, edge.b.y);
        ctx!.stroke();
        ctx!.restore();

        if (!edge.open) {
          const p = (t * 0.00022 + edge.t) % 1;
          const q = 1 - p;
          const px = q * q * edge.a.x + 2 * q * p * cx + p * p * edge.b.x;
          const py = q * q * edge.a.y + 2 * q * p * cy + p * p * edge.b.y;
          ctx!.fillStyle = accent;
          ctx!.globalAlpha = lit ? 1 : dim ? 0.2 : 0.7;
          ctx!.beginPath();
          ctx!.arc(px, py, (lit ? 3.4 : 2.4) * scale, 0, 7);
          ctx!.fill();
          ctx!.globalAlpha = 1;
        }
      }

      const fontSize = Math.max(9, Math.round(9.5 * scale));
      ctx!.font = `500 ${fontSize}px ${mono}`;
      for (const node of nodes) {
        const isHot = node === hot;
        const r = (node.ghost ? 7 : isHot ? 11 : 8) * scale;
        const left = node.u > 0.68;
        const gap = r + 8;
        const labelWidth = ctx!.measureText(node.name).width;
        const labelLeft = left ? node.x - gap - labelWidth : node.x + gap;
        const labelRight = left ? node.x - gap : node.x + gap + labelWidth;
        const faded =
          (covered(node.x, node.y) ||
            (node.y + 4 > keep.t &&
              node.y - fontSize < keep.b &&
              labelRight > keep.l &&
              labelLeft < keep.r)) &&
          !isHot;
        const related = edges.some(
          (edge) =>
            (edge.a === hot && edge.b === node) ||
            (edge.b === hot && edge.a === node),
        );

        ctx!.globalAlpha = faded ? 0.22 : hot && !isHot && !related ? 0.35 : 1;
        ctx!.beginPath();
        ctx!.arc(node.x, node.y, r, 0, 7);
        ctx!.fillStyle = node.ghost
          ? paper
          : node.role === "entry_point"
            ? ink
            : accent;
        ctx!.fill();
        if (node.ghost) {
          ctx!.strokeStyle = amber;
          ctx!.lineWidth = 2;
          ctx!.setLineDash([3, 3]);
          ctx!.stroke();
          ctx!.setLineDash([]);
        }
        ctx!.fillStyle = ink;
        ctx!.textAlign = left ? "right" : "left";
        if (!faded && (!narrow || node.key || isHot)) {
          ctx!.fillText(node.name, node.x + (left ? -gap : gap), node.y + 4);
        }
        if (isHot) {
          ctx!.fillStyle = node.ghost ? amber : accent;
          ctx!.fillText(
            node.role.replace("_", " "),
            node.x + (left ? -gap : gap),
            node.y + 4 + fontSize + 4,
          );
        }
        ctx!.globalAlpha = 1;
      }
    }

    function loop(now: number) {
      draw(now);
      if (running) frame = requestAnimationFrame(loop);
    }

    function start() {
      if (running || calm) return;
      running = true;
      frame = requestAnimationFrame(loop);
    }

    function stop() {
      running = false;
      cancelAnimationFrame(frame);
    }

    const onResize = () => {
      size();
      if (calm) draw(startedAt);
    };

    const onPointer = (event: PointerEvent) => {
      const rect = cv!.getBoundingClientRect();
      pointerX = event.clientX - rect.left;
      pointerY = event.clientY - rect.top;
      if (calm) draw(startedAt);
    };

    const onLeave = (event: PointerEvent) => {
      if (event.pointerType === "touch") return;
      pointerX = -999;
      pointerY = -999;
      if (calm) draw(startedAt);
    };

    const observer = new IntersectionObserver(([entry]) => {
      if (entry.isIntersecting) start();
      else stop();
    });
    observer.observe(hero);

    size();
    if (calm) draw(startedAt);
    else start();

    window.addEventListener("resize", onResize);
    hero.addEventListener("pointermove", onPointer);
    hero.addEventListener("pointerdown", onPointer);
    hero.addEventListener("pointerleave", onLeave);

    return () => {
      stop();
      observer.disconnect();
      window.removeEventListener("resize", onResize);
      hero.removeEventListener("pointermove", onPointer);
      hero.removeEventListener("pointerdown", onPointer);
      hero.removeEventListener("pointerleave", onLeave);
    };
  }, []);
  return (
    <canvas
      id={decorative ? undefined : "graph"}
      ref={canvasRef}
      role={decorative ? undefined : "img"}
      aria-hidden={decorative || undefined}
      aria-label="Interactive graph showing how the files in a codebase connect to each other. Solid lines are connections, dashed lines point to code that is missing."
    />
  );
}
