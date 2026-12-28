/**
 * A transformer as a graph of its modules, top to bottom. A stack of identical
 * blocks is one node, and one of its blocks is opened up beside it, with the
 * skips around its attention and MLP.
 *
 * Each node leads with what it is, in words that don't need the code, and gives
 * the code's own name under it.
 *
 * shortcut: one stack, and parts it can name in full; a model with a stack
 * inside another part, two stacks (encoder and decoder) or a learned tensor
 * used directly (ViT's positions) is refused until those can be drawn.
 *
 * ELK places the nodes and routes the links (elkjs, as in the repository graph).
 */
import type { ElkExtendedEdge, ElkNode } from "elkjs/lib/elk-api";
import { evaluate, type Evaluation } from "../engine";
import { textWidth } from "../font/metrics";
import type { Category, Edge, NNModel, Node } from "../ir";
import { plain, type Shape } from "../layers";
import {
  box,
  cant,
  count,
  exact,
  INK,
  legend,
  line,
  paragraph,
  plus,
  sizes,
  SMALL,
  titleOf,
  tones,
  widest,
  WIDTH,
  words,
  type Item,
  type Key,
  type Mark,
  type Point,
  type Scene,
  type Wire,
} from "../scene";

const MARGIN = 6;
const NAME = 9; // the size of a node's first line
const LINE = 10.5;
const ADD = 4.2; // radius of ⊕
const SHEET = 3; // how far each sheet of a stack shows behind the last
const BAR = 36; // the least room for the longest bar of the chart

/** A node to draw. */
interface Box {
  id: string;
  category: Category;
  /** What it is, then its name in the code and its sizes. An add has none. */
  lines: string[];
  stack: boolean;
  w: number;
  h: number;
}

const base = (end: string) => end.split("#")[0];
const lastName = (id: string) => id.split(".").at(-1)!;
const holder = (id: string) => lastName(id.split(".").slice(0, -1).join("."));

/** What a module is, then its name and the sizes that define it. */
function describe(model: NNModel, run: Evaluation, id: string, node: Node): string[] {
  const name = lastName(id);
  const steps = [...run.steps.entries()].filter(([, s]) => s.module === id || s.module.startsWith(`${id}.`));
  const cls = node.cls ?? node.op ?? "";
  /** "768 to 3072": the last size going in and coming out. */
  const change = (index: number) => {
    const link = run.links.find((l) => l.to === index)!;
    const fed: Shape = typeof link.from === "number" ? run.steps[link.from].outputs[link.output] : run.inputs[0];
    return [fed, run.steps[index].outputs[0]].map((s) => count(s?.at(-1) ?? 0)).join(" to ");
  };
  const inner = steps
    .filter(([, s]) => s.node.category === "dense" || (s.node.category === "act" && s.op.toLowerCase() !== "softmax"))
    .map(([i, s]) => (s.node.category === "act" ? s.op : `${lastName(s.module)} ${change(i)}`))
    .join(", ");
  if (node.role === "attention") {
    // Softmax gives tokens by tokens. What it's multiplied by next gives the width of each head.
    const soft = steps.findIndex(([, s]) => plain(s.op) === "softmax");
    const mixed = steps.find(([, s]) => s.node.category === "attention") ?? steps.slice(soft + 1).find(([, s]) => ["matmul", "bmm", "einsum"].includes(plain(s.op)));
    const made = mixed?.[1].outputs[0];
    const [, heads, , each] = made?.length === 4 ? made : [];
    return ["Attention", heads && each ? `${name}: ${cls}, ${heads} heads of ${each}` : `${name}: ${cls}`, inner];
  }
  if (node.role === "mlp") return ["MLP", `${name}: ${inner}`];
  if (steps.length > 1) cant(`what's inside ${id}`);
  if (!steps.length) return [cls, name];
  const [[index, only]] = steps;
  const { category } = only.node;
  if (category === "embedding") {
    const from = run.links.find((l) => l.to === index)?.from;
    const source = typeof from === "number" ? run.steps[from].op : from?.startsWith("in:") && model.inputs[Number(from.slice(3))].dtype === "long" ? "tokens" : "";
    const kind = source === "tokens" ? "Token embedding" : source === "arange" ? "Position embedding" : "Embedding";
    const names = model.ties.find((t) => t.includes(`${id}.weight`)) ?? [`${id}.weight`];
    const table = names.map((n) => run.parameters.get(n)).find(Boolean);
    return [kind, table ? `${name}: ${table.map((d) => count(d ?? 0)).join(" × ")}` : name];
  }
  if (category === "dense") return ["Linear", `${name}: ${change(index)}`];
  if (category === "norm") return [plain(only.op) === "layernorm" ? "Layer norm" : cls, `${name}: ${count(only.outputs[0]?.at(-1) ?? 0)}`];
  return [cls, name];
}

/** The nodes one module's forward runs, and the links between them. */
function contents(model: NNModel, run: Evaluation, id: string): { boxes: Map<string, Box>; edges: Edge[] } {
  const boxes = new Map<string, Box>();
  const lines = (end: string, node: Node | undefined): string[] => {
    const port = Number(end.split(":")[1]);
    if (end.startsWith("@in")) {
      const { name, dtype } = model.inputs[port];
      return ["Input", `${name}: ${sizes(run.inputs[port])}${dtype === "long" ? " token ids" : ""}`];
    }
    if (end.startsWith("@out")) {
      const shape = run.outputs.get("")?.[0][port] ?? null;
      // As many numbers as there are tokens: that's a score for each.
      const tokens = Object.values(model.nodes).some((n) => n.category === "embedding" && n.kind === "layer" && run.parameters.get(`${n.id}.weight`)?.[0] === shape?.at(-1));
      return ["Output", tokens && shape?.at(-1) ? `a score for each of ${count(shape.at(-1)!)} tokens` : sizes(shape)];
    }
    if (!node || node.op === "add") return [];
    if (node.repeat) return [`${node.repeat.names.length} blocks`, `${holder(node.id)}: ${node.cls}`];
    if (node.kind !== "op") return describe(model, run, node.id, node);
    const index = run.steps.findIndex((s) => s.node === node);
    const made = run.steps[index].outputs[0];
    const fed = run.links.find((l) => l.to === index);
    if (!fed) return node.op === "arange" ? ["Positions", `0 to ${(made?.[0] ?? 1) - 1}`] : [node.op!, (made ?? []).join("×")];
    if (node.category === "merge") return [node.op!, `gives ${sizes(made)}`];
    const before = typeof fed.from === "number" ? run.steps[fed.from].outputs[fed.output] : run.inputs[0];
    const picked = node.args?.index?.v;
    const last = node.op === "index" && Array.isArray(picked) && picked.length === 1 && picked[0] === -1 && node.args?.dim?.v === 1;
    return [last ? "Keep the last position" : node.op!, `${sizes(before)} to ${sizes(made)}`];
  };
  const edges = model.nodes[id].flow ?? [];
  if (!edges.length) cant(`what's inside ${id || "the model"}`);
  const held = edges.find((e) => ["param", "buffer"].includes(model.nodes[base(e.src)]?.kind));
  if (held) cant(`${held.src}, which is used directly`);
  for (const end of edges.flatMap((e) => [e.src, e.dst])) {
    // Inside a block, what comes in and goes out are the ends of links, not nodes.
    if (boxes.has(end) || (end.startsWith("@") && id !== "")) continue;
    const node = model.nodes[base(end)];
    const text = lines(end, node);
    const sized = text.map((t, i) => ({ text: t, size: i ? SMALL : NAME, weight: (i ? 400 : 600) as 400 | 600 }));
    boxes.set(end, {
      id: end,
      category: node?.category ?? "source",
      lines: text,
      stack: Boolean(node?.repeat),
      w: text.length ? widest(sized) + 14 : 2 * ADD,
      h: text.length ? text.length * LINE + 6.5 : 2 * ADD,
    });
  }
  return { boxes, edges };
}

interface Placed {
  width: number;
  height: number;
  at: Map<string, Point>;
  wires: { edge: Edge; points: Point[] }[];
}

async function place(boxes: Map<string, Box>, edges: Edge[], gap: number): Promise<Placed> {
  const { default: ELK } = await import("elkjs/lib/elk.bundled.js");
  const skips = edges.some((e) => e.residual);
  const ends = new Set(edges.flatMap((e) => [e.src, e.dst]).filter((end) => !boxes.has(end)));
  /** Links run top to bottom, but a skip reaches its add from the left, and two equals from either side. */
  const side = (e: Edge) => {
    if (boxes.get(e.dst)?.category !== "merge") return "NORTH";
    if (edges.some((o) => o.dst === e.dst && o.residual)) return e.residual ? "WEST" : "NORTH";
    return e.dst_port ? "EAST" : "WEST";
  };
  const graph = await new ELK().layout({
    id: "graph",
    layoutOptions: {
      "elk.algorithm": "layered",
      "elk.direction": "DOWN",
      "elk.edgeRouting": "ORTHOGONAL",
      "elk.padding": "[top=0,left=0,bottom=0,right=0]",
      "elk.spacing.nodeNode": "12",
      "elk.spacing.edgeNode": "9",
      "elk.layered.spacing.nodeNodeBetweenLayers": String(gap),
      "elk.layered.spacing.edgeNodeBetweenLayers": "5",
      // With skips, the main path must stay straight; without, branches should meet in the middle.
      "elk.layered.nodePlacement.strategy": skips ? "NETWORK_SIMPLEX" : "BRANDES_KOEPF",
      "elk.layered.nodePlacement.bk.fixedAlignment": "BALANCED",
      "elk.layered.considerModelOrder.strategy": "NODES_AND_EDGES",
    },
    children: [
      ...[...boxes.values()].map((b): ElkNode => ({
        id: b.id,
        width: b.w,
        height: b.h + (b.stack ? 2 * SHEET : 0),
        layoutOptions: { "elk.portConstraints": "FIXED_SIDE" },
        ports: ["NORTH", "SOUTH", "EAST", "WEST"].map((s) => ({ id: `${b.id}|${s}`, layoutOptions: { "elk.port.side": s } })),
      })),
      ...[...ends].map((id): ElkNode => ({ id, width: 0.1, height: 0.1 })),
    ],
    edges: edges.map((e, i): ElkExtendedEdge => ({
      id: String(i),
      sources: [boxes.has(e.src) ? `${e.src}|SOUTH` : e.src],
      targets: [boxes.has(e.dst) ? `${e.dst}|${side(e)}` : e.dst],
      layoutOptions: { "elk.layered.priority.straightness": e.residual ? "0" : "10" },
    })),
  });
  return {
    width: graph.width!,
    height: graph.height!,
    at: new Map(graph.children!.map((c): [string, Point] => [c.id, [c.x!, c.y!]])),
    wires: graph.edges!.map((e) => {
      const [{ startPoint, bendPoints = [], endPoint }] = (e as ElkExtendedEdge).sections!;
      return { edge: edges[Number(e.id)], points: [startPoint, ...bendPoints, endPoint].map((p): Point => [p.x, p.y]) };
    }),
  };
}

export async function moduleGraph(model: NNModel, settings: Record<string, number> = {}): Promise<Scene> {
  const run = evaluate(model, settings);
  const items: Item[] = [];
  const wires: Wire[] = [];
  const around: Mark[] = [];

  function draw(boxes: Map<string, Box>, placed: Placed, [x0, y0]: Point) {
    for (const b of boxes.values()) {
      const [x, y] = placed.at.get(b.id)!.map((v, i) => v + [x0, y0][i]);
      const marks: Mark[] = [];
      if (!b.lines.length) marks.push(...plus(x + ADD, y + ADD, ADD));
      else {
        // A stack looks like the frame its block is opened in.
        const [fill, stroke] = b.stack ? [INK.frame, INK.quiet] : [tones(b.category).tint, tones(b.category).line];
        for (const k of b.stack ? [2, 1, 0] : [0]) {
          marks.push({ kind: "path", d: box(x + SHEET * k, y + SHEET * k, b.w, b.h, 4), fill, stroke, width: k ? 0.7 : 1 });
        }
        b.lines.forEach((text, i) =>
          marks.push(words(x + b.w / 2, y + 1 + (i + 1) * LINE, text, { size: i ? SMALL : NAME, weight: i ? 400 : 600, anchor: "middle", fill: i ? INK.quiet : INK.text })),
        );
      }
      items.push({ id: b.id, label: b.lines.join(", ") || "adds two tensors", marks });
    }
    for (const { edge, points } of placed.wires) {
      const moved = points.map(([x, y]): Point => [x0 + x, y0 + y]);
      wires.push({ points: moved, residual: edge.residual ?? false, arrow: true });
    }
  }

  // ── The whole model, down the left ──
  const top = 38;
  const main = contents(model, run, "");
  const stacks = [...main.boxes.values()].filter((b) => b.stack);
  if (stacks.length > 1) cant("more than one stack of blocks");
  if (model.inputs.length > 1 || (run.outputs.get("")?.[0].length ?? 0) > 1) cant("more than one input or output");
  const placed = await place(main.boxes, main.edges, 15);
  draw(main.boxes, placed, [MARGIN, top]);
  const spot = (id: string) => {
    const [x, y] = placed.at.get(id)!;
    const { w, h } = main.boxes.get(id)!;
    return { x: MARGIN + x, y: top + y, w, h };
  };
  // The size of what a module hands on, beside its link.
  wires.forEach(({ points: [[x, y], [x2, y2]] }, i) => {
    const node = model.nodes[base(main.edges[i].src)];
    const shape = node && node.kind !== "op" && run.outputs.get(node.id)?.[0]?.[0];
    if (shape && shape.length === 3 && Math.abs(x - x2) < 1) around.push(words(x + 4, (y + y2) / 2 + 1.6, sizes(shape), { fill: INK.quiet }));
  });

  // ── Weights two modules share ──
  for (const names of model.ties) {
    const [a, b] = names.map((n) => n.split(".").slice(0, -1).join(".")).filter((id) => main.boxes.has(id)).map(spot).sort((p, q) => p.y - q.y);
    if (!a || !b) continue;
    const x = a.x + 12;
    around.push(
      { kind: "path", d: line([[b.x, b.y + b.h / 2], [x, b.y + b.h / 2], [x, a.y + a.h]]), stroke: INK.quiet, width: 0.8, dash: "2.5 2" },
      words(x + 4, (a.y + a.h + b.y) / 2 + 3, "same weight", { fill: INK.quiet }),
    );
  }

  // ── What the right side needs room for: where the parameters are, and a block ──
  const rows: { text: string; total: number; category: Category; stack: boolean }[] = [];
  for (const b of main.boxes.values()) {
    if (b.id.startsWith("@")) continue;
    const held = b.stack ? `${b.id.split(".").slice(0, -1).join(".")}.` : `${b.id}.`;
    let total = 0;
    for (const [name, shape] of run.parameters) if (name.startsWith(held)) total += shape!.reduce<number>((n, d) => n * d!, 1);
    const shares = model.ties.filter((t) => t.some((n) => n.startsWith(held))).flatMap((t) => t.filter((n) => !n.startsWith(held)));
    const also = shares.map((n) => main.boxes.get(n.split(".").slice(0, -1).join("."))?.lines[0]).filter(Boolean);
    if (total) rows.push({ text: [b.lines[0], ...also].join(", "), total, category: b.category, stack: b.stack });
  }
  rows.sort((a, b) => b.total - a.total);
  if (!rows.length || rows.reduce((n, r) => n + r.total, 0) !== run.total) cant("where all of its parameters are");
  const wide = Math.max(...rows.map((r) => textWidth(r.text, SMALL)));
  const numbers = Math.max(...rows.map((r) => textWidth(exact(r.total), SMALL)));
  const share = (n: number) => (n / run.total < 0.0005 ? "<0.1%" : `${((100 * n) / run.total).toFixed(1)}%`);
  /** What a bar of the chart doesn't take: its label, its number and its share. */
  const beside = wide + numbers + textWidth("100.0%", SMALL) + 21;

  // ── One block of the stack, opened beside it ──
  const [stack] = stacks;
  let right = MARGIN + placed.width + 20;
  let bottom = top;
  if (stack) {
    const inner = contents(model, run, stack.id);
    if ([...inner.boxes.values()].some((b) => b.stack)) cant("a stack inside a block");
    const open = await place(inner.boxes, inner.edges, 14);
    const [pad, head] = [11, 20];
    right = Math.max(right, WIDTH - MARGIN - Math.max(open.width + 2 * pad, beside + BAR));
    const frame = { x: right, y: top, w: open.width + 2 * pad, h: open.height + head + 6 };
    if (frame.x + frame.w > WIDTH - MARGIN + 0.1) cant("something this wide");
    const { x, y, w, h } = spot(stack.id);
    around.push(
      // To the frame's title, not to whichever part happens to be level with the stack.
      { kind: "path", d: line([[x + w + 2 * SHEET, y + h / 2 + SHEET], [frame.x - 12, y + h / 2 + SHEET], [frame.x - 12, frame.y + 10], [frame.x, frame.y + 10]]), stroke: INK.quiet, width: 0.8, dash: "1 2.2" },
      { kind: "path", d: box(frame.x, frame.y, frame.w, frame.h, 6), fill: INK.frame, stroke: INK.quiet, width: 0.6 },
      words(frame.x + pad, frame.y + 13, `One of the ${model.nodes[stack.id].repeat!.names.length} blocks`, { size: NAME, weight: 600 }),
    );
    const before = wires.length;
    draw(inner.boxes, open, [frame.x + pad, frame.y + head]);
    for (const { points } of wires.slice(before).filter((w) => w.residual)) {
      const lane = points.findIndex(([px], i) => i > 0 && px === points[i - 1][0] && i > 1);
      if (lane > 0) around.push(words(points[lane][0] + 4, points[lane - 1][1] + 15, "skip", { fill: INK.quiet }));
    }
    bottom = frame.y + frame.h;
  }

  // ── Where the parameters are ──
  const end = WIDTH - MARGIN;
  const bar = { x: right + wide + 7, w: end - right - beside };
  if (bar.w < BAR - 0.1) cant("something this wide");
  around.push(words(right, bottom + 20, "Where the parameters are", { size: NAME, weight: 600 }));
  rows.forEach((r, i) => {
    const y = bottom + 33 + i * 12;
    const color = r.stack ? { front: INK.quiet } : tones(r.category);
    around.push(
      words(right, y, r.text),
      { kind: "path", d: box(bar.x, y - 5.6, Math.max(0.6, (bar.w * r.total) / run.total), 6), fill: color.front },
      words(end - textWidth("100.0%", SMALL) - 7, y, exact(r.total), { anchor: "end" }),
      words(end, y, share(r.total), { anchor: "end", fill: INK.quiet }),
    );
  });
  bottom = Math.max(top + placed.height, bottom + 33 + rows.length * 12);

  // ── Title, legend and notes ──
  const inOut = [`${sizes(run.inputs[0])}${model.inputs[0].dtype === "long" ? " token ids" : ""} in`, `${sizes(run.outputs.get("")?.[0][0] ?? null)} out`];
  const about = `${exact(run.total)} parameters · ${inOut.join(", ")}`;
  const [name, how] = titleOf(model);
  around.unshift(
    words(MARGIN, 14, name, { size: 11, weight: 600 }),
    words(MARGIN + textWidth(name, 11, 600) + 5, 14, how, { size: 9, fill: INK.quiet }),
    words(MARGIN, 26, about, { fill: INK.quiet }),
  );
  // Every node says what it is, so colors need no key.
  const keys: Key[] = [{ text: "Adds two tensors", draw: (x, y) => plus(x + 3.5, y - 2.5, 3.5) }];
  const shown = legend(keys, MARGIN, bottom + 16, WIDTH - 2 * MARGIN);
  const notes = paragraph("Names in gray are the code's. Sizes leave out the batch.", MARGIN, shown.bottom + 11, WIDTH - 2 * MARGIN);
  around.push(...shown.marks, ...notes.marks);
  return {
    title: [name, how].filter(Boolean).join(" "),
    about: `${about}. ${rows.map((r) => `${r.text}: ${exact(r.total)}`).join("; ")}.`,
    height: Math.ceil(notes.bottom + MARGIN),
    items,
    wires,
    around,
  };
}
