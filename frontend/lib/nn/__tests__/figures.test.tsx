/**
 * Reads the finished figures back and compares them with PyTorch.
 *
 * Nothing here looks at the record, the engine or the views' own data. A link
 * is whatever a drawn line touches at each end, and a number is whatever the
 * text says; both are checked against backend/rune/nn/bench/pytorch_answers.py.
 */
import { readFileSync } from "node:fs";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it } from "vitest";
import { NNSceneSvg } from "@/components/nn/NNSceneSvg";
import nanogpt from "../__fixtures__/bench/nanogpt.json";
import patterns from "../__fixtures__/bench/patterns.json";
import resnet18 from "../__fixtures__/bench/resnet18.json";
import nanogptAnswers from "../__fixtures__/pytorch/nanogpt.json";
import patternAnswers from "../__fixtures__/pytorch/patterns.json";
import resnet18Answers from "../__fixtures__/pytorch/resnet18.json";
import type { Answers } from "../compare";
import { figure as draw } from "../figure";
import { textWidth } from "../font/metrics";
import type { NNModel } from "../ir";
import { plain } from "../layers";

// ── Reading an SVG ─────────────────────────────────────────────────────

type Point = [number, number];
interface Box {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}
interface Text extends Box {
  text: string;
  size: number;
  fill: string;
  /** The item it belongs to, or undefined for a title, a legend or a note. */
  item?: string;
}
interface Item extends Box {
  id: string;
  texts: string[];
  /** The steps its shapes stand for, in the order drawn, with their colors. */
  parts: { name: string; fill: string }[];
}

/** Where a path goes, corner by corner. */
function corners(d: string): Point[] {
  const points: Point[] = [];
  let [x, y] = [0, 0];
  for (const [, command, rest] of d.matchAll(/([MLHVQhvaZ])([^MLHVQhvaZ]*)/g)) {
    const n = (rest.match(/-?[\d.]+/g) ?? []).map(Number);
    if (command === "M" || command === "L") for (let i = 0; i < n.length; i += 2) points.push(([x, y] = [n[i], n[i + 1]]));
    else if (command === "H") points.push(([x, y] = [n[0], y]));
    else if (command === "V") points.push(([x, y] = [x, n[0]]));
    else if (command === "h") points.push(([x, y] = [x + n[0], y]));
    else if (command === "v") points.push(([x, y] = [x, y + n[0]]));
    else if (command === "Q") points.push(([x, y] = [n[2], n[3]]));
    else if (command === "a") for (let i = 0; i < n.length; i += 7) points.push(([x, y] = [x + n[i + 5], y + n[i + 6]]));
  }
  return points;
}
const around = (points: Point[]): Box => {
  const [xs, ys] = [points.map((p) => p[0]), points.map((p) => p[1])];
  return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
};
/** A circle's path has only its two ends, so its box is filled out to be square. */
const shapeBox = (el: Element): Box => {
  const box = around(corners(el.getAttribute("d")!));
  const half = (box.x1 - box.x0) / 2;
  return el.getAttribute("d")!.includes("0 1 0") ? { ...box, y0: box.y0 - half, y1: box.y1 + half } : box;
};
const union = (boxes: Box[]) => around(boxes.flatMap((b): Point[] => [[b.x0, b.y0], [b.x1, b.y1]]));
const touches = (b: Box, [x, y]: Point, by = 0.7) => x >= b.x0 - by && x <= b.x1 + by && y >= b.y0 - by && y <= b.y1 + by;
const overlap = (a: Box, b: Box, by = 0) => a.x0 < b.x1 - by && b.x0 < a.x1 - by && a.y0 < b.y1 - by && b.y0 < a.y1 - by;

function readFigure(markup: string) {
  const svg = new DOMParser().parseFromString(markup, "image/svg+xml").documentElement;
  const all = (selector: string, from: Element = svg) => [...from.querySelectorAll(selector)];
  const texts = all("text").map((t): Text => {
    const [x, y, size] = ["x", "y", "font-size"].map((a) => Number(t.getAttribute(a)));
    const wide = textWidth(t.textContent!, size, Number(t.getAttribute("font-weight")) as 400 | 600);
    const left = { start: x, middle: x - wide / 2, end: x - wide }[t.getAttribute("text-anchor")!]!;
    // From the top of a capital to the bottom of a "g".
    return { text: t.textContent!, size, fill: t.getAttribute("fill")!, item: t.closest("[data-item]")?.getAttribute("data-item") ?? undefined, x0: left, x1: left + wide, y0: y - 0.68 * size, y1: y + 0.2 * size };
  });
  const items = all("[data-item]").map((g): Item => ({
    id: g.getAttribute("data-item")!,
    ...union(all("path", g).map(shapeBox)),
    texts: all("text", g).map((t) => t.textContent!),
    parts: all("path[data-part]", g).map((p) => ({ name: p.getAttribute("data-part")!, fill: p.getAttribute("fill")! })),
  }));
  /** The item at a point; the smallest, when one is inside another. */
  const at = (p: Point) => {
    const found = items.filter((i) => touches(i, p)).sort((a, b) => (a.x1 - a.x0) * (a.y1 - a.y0) - (b.x1 - b.x0) * (b.y1 - b.y0));
    return found[0]?.id ?? "nothing";
  };
  const wires = all("path[data-wire]").map((w) => {
    const points = corners(w.getAttribute("d")!);
    return { points, from: at(points[0]), to: at(points.at(-1)!), residual: w.getAttribute("data-wire") === "residual" };
  });
  /** Every filled shape, back to front: what text can sit on. */
  const fills = all("path").filter((p) => !p.closest("marker") && (p.getAttribute("fill") ?? "none") !== "none").map((p) => ({ ...shapeBox(p), fill: p.getAttribute("fill")! }));
  return { svg, all, texts, items, wires, fills };
}
type Figure = ReturnType<typeof readFigure>;

/** The color beside a word in the legend. */
function legendColor(figure: Figure, word: string): string {
  const label = figure.texts.find((t) => t.text === word)!;
  return figure.fills.find((b) => b.x1 < label.x0 && label.x0 - b.x1 < 6 && b.y0 < label.y1 && b.y1 > label.y0)!.fill;
}

// ── What PyTorch says, as the figures would write it ───────────────────

const answers = { ...patternAnswers, nanogpt: nanogptAnswers, resnet18: resnet18Answers } as unknown as Record<string, Answers>;
const records = { ...patterns, nanogpt, resnet18 } as unknown as Record<string, NNModel>;
/** The models the app draws, out of those above; it shows its older view for the rest. */
const SLABS = ["resnet18", "from_a_table", "named_layers", "bottlenecks", "functional_cnn", "padded_skips", "pre_activation", "deep_bottlenecks", "long_run", "separable"];
const GRAPHS = ["nanogpt", "hand_attention", "soft_attention"];
const comma = (n: number) => n.toLocaleString("en-US");
const short = (n: number) => (n >= 10_000 ? comma(n) : String(n));
const shape = (s: number[]) => s.slice(1).map(short).join("×");
const numbers = (s: number[]) => s.reduce((a, b) => a * b, 1);
const held = (a: Answers, inside: (name: string) => boolean) =>
  Object.entries(a.tensors).filter(([name]) => inside(name)).reduce((n, [, s]) => n + numbers(s), 0);
/** PyTorch's steps, named by module, operation and turn: "layer1.0.relu|relu|2". */
const named = (a: Answers) =>
  a.ops.map(([module, op], i) => {
    const turn = a.ops.slice(0, i).filter(([m, o]) => m === module && o === op).length;
    return { module, op: op.replace(/_$/, ""), turn, name: [module, plain(op), turn + 1].join("|") };
  });
/** Links between groups of steps, each once, leaving out those inside a group. */
const lifted = (links: Answers["links"], group: (end: number | string) => string | null) =>
  new Set(links.map(([from, , to]) => [group(from), group(to)]).filter(([a, b]) => a !== null && b !== null && a !== b).map(([a, b]) => `${a} → ${b}`));
const drawn = (figure: Figure, only: (w: Figure["wires"][number]) => boolean = () => true) => figure.wires.filter(only).map((w) => `${w.from} → ${w.to}`);

// ── The rules for any figure ───────────────────────────────────────────

const luminance = (hex: string) =>
  [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4)).reduce((sum, c, i) => sum + c * [0.2126, 0.7152, 0.0722][i], 0);
const contrast = (a: string, b: string) => {
  const [dark, light] = [luminance(a), luminance(b)].sort((p, q) => p - q);
  return (light + 0.05) / (dark + 0.05);
};
/** How light a color prints in grayscale, from 0 to 100. */
const lightness = (hex: string) => {
  const y = luminance(hex);
  return y > 0.008856 ? 116 * Math.cbrt(y) - 16 : 903.3 * y;
};

const figures: Record<string, Figure> = {};
const refused: Record<string, string> = {};
beforeAll(async () => {
  for (const [name, record] of Object.entries(records)) {
    try {
      figures[name] = readFigure(renderToStaticMarkup(<NNSceneSvg scene={await draw(record)} />));
    } catch (e) {
      refused[name] = (e as Error).message;
    }
  }
});

it("draws exactly these models, and says why not for the rest", () => {
  expect(Object.keys(figures).sort()).toEqual([...SLABS, ...GRAPHS].sort());
  for (const why of Object.values(refused)) expect(why).toMatch(/^(This view can't draw .+ yet|The code doesn't say how big .+ is)$/);
});

it("refuses a model that wasn't read in full, and one whose sizes aren't all known", async () => {
  await expect(draw({ ...records.resnet18, gaps: ["net.py:4: the code doesn't say what `load()` holds"] })).rejects.toThrow("It wasn't read in full: net.py:4");
  const unsized = structuredClone(records.resnet18);
  unsized.symbols["input.H"].value = { src: "unknown" };
  unsized.inputs[0].shape![2] = { src: "unknown", expr: { sym: "input.H" } };
  await expect(draw(unsized)).rejects.toThrow("The code doesn't say how big conv1 › Conv2d is");
});

it("refuses a figure that would leave a link or a weight out", async () => {
  const skipped = structuredClone(records.resnet18);
  skipped.nodes[""].flow!.find((e) => e.dst === "avgpool")!.src = "layer3";
  await expect(draw(skipped)).rejects.toThrow("what feeds");
  const twice = structuredClone(records.nanogpt);
  twice.nodes[""].flow!.push({ src: "transformer.ln_f", dst: "@out:1" });
  await expect(draw(twice)).rejects.toThrow("more than one input or output");
});

describe.each([...SLABS, ...GRAPHS])("%s, as drawn", (name) => {
  it("prints 7 inches wide with no text under 8 points", () => {
    const { svg, texts } = figures[name];
    expect(svg.getAttribute("width")).toBe("7in");
    expect(svg.getAttribute("viewBox")).toMatch(/^0 0 504 /); // 504 points: one unit is one point
    expect(Math.min(...texts.map((t) => t.size))).toBeGreaterThanOrEqual(8);
  });

  it("keeps everything on the page, with no text over text, lines or other parts", () => {
    const { svg, texts, items, wires, all } = figures[name];
    const height = Number(svg.getAttribute("viewBox")!.split(" ")[3]);
    const page = { x0: 0, y0: 0, x1: 504, y1: height };
    for (const b of [...texts, ...items]) expect([b.x0 >= page.x0, b.y0 >= page.y0, b.x1 <= page.x1, b.y1 <= page.y1]).not.toContain(false);
    const clashes: string[] = [];
    texts.forEach((t, i) => {
      for (const o of texts.slice(i + 1)) if (overlap(t, o)) clashes.push(`"${t.text}" over "${o.text}"`);
      for (const item of items) if (item.id !== t.item && overlap(t, item)) clashes.push(`"${t.text}" over ${item.id}`);
      for (const w of [...wires.map((w) => w.points), ...all("path[stroke-dasharray]").map((p) => corners(p.getAttribute("d")!))]) {
        for (let k = 1; k < w.length; k++) if (overlap(t, around([w[k - 1], w[k]]), -0.3)) clashes.push(`"${t.text}" over a line`);
      }
    });
    expect(clashes).toEqual([]);
  });

  it("has text at 4.5:1 or better on whatever is behind it", () => {
    const { texts, fills } = figures[name];
    const seen = new Set<string>();
    for (const t of texts) {
      const behind = fills.filter((f) => f.x0 <= t.x0 && f.x1 >= t.x1 && f.y0 <= t.y0 && f.y1 >= t.y1).at(-1)?.fill ?? "#fdfdfb";
      expect(contrast(t.fill, behind), `"${t.text}" on ${behind}`).toBeGreaterThanOrEqual(4.5);
      seen.add(behind);
    }
    // The graph writes on tinted nodes and a gray frame; the slabs are written under, on paper.
    if (GRAPHS.includes(name)) expect(seen.size).toBeGreaterThanOrEqual(7);
    else expect(seen.size).toBe(1);
  });
});

describe.each(SLABS)("%s's slabs, read back", (name) => {
  const a = answers[name];
  const steps = named(a);
  const read = () => {
    const figure = figures[name];
    const spot = new Map(figure.items.flatMap((i) => i.parts.map((p): [string, string] => [p.name, i.id])));
    const drawnIn = (i: number) => spot.get(steps[i].name) ?? null;
    /** What each "×5" is written over: the slab right below it. */
    const counts = figure.texts.filter((t) => /^×\d+$/.test(t.text)).map((t) => {
      const x = (t.x0 + t.x1) / 2;
      const below = figure.items.filter((i) => !/\.(add|shortcut)$/.test(i.id) && i.x0 - 8 <= x && x <= i.x1 + 8 && i.y0 > t.y0).sort((p, q) => p.y0 - q.y0 || Math.abs((p.x0 + p.x1) / 2 - x) - Math.abs((q.x0 + q.x1) / 2 - x));
      return { id: below[0].id, times: Number(t.text.slice(1)) };
    });
    // A step PyTorch runs in the third block of a ×5 is the same step of the one that's drawn.
    const turn = new Map<number, { step: number; id: string; copy: number; times: number }>();
    for (const { id, times } of counts) {
      const own = steps.map((_, i) => i).filter((i) => [id, `${id}.add`, `${id}.shortcut`].includes(drawnIn(i) ?? ""));
      const next = steps.findIndex((s, i) => i > own.at(-1)! && s.op === steps[own[0]].op);
      const period = next - own[0];
      for (let copy = 0; copy < times; copy++) {
        for (let k = 0; k < period; k++) {
          const at = own[0] + copy * period + k;
          expect([steps[at].op, a.ops[at][2]], `${steps[at].name} is the same as in ${id}`).toEqual([steps[own[0] + k].op, a.ops[own[0] + k][2]]);
          turn.set(at, { step: own[0] + k, id, copy, times });
        }
      }
    }
    const item = (end: number | string) => (typeof end === "number" ? drawnIn(turn.get(end)?.step ?? end) : (spot.get(end) ?? null));
    /** What a link comes from, looking past steps that aren't drawn. */
    const through = (end: number | string): number | string => {
      if (typeof end !== "number" || item(end)) return end;
      const before = a.links.filter((l) => l[2] === end);
      expect(before, `what feeds ${steps[end].name}`).toHaveLength(1);
      return through(before[0][0]);
    };
    const past = (links: Answers["links"]) => links.filter((l) => item(l[2])).map((l): Answers["links"][number] => [through(l[0]), l[1], l[2], l[3]]);
    const copyOf = (end: number | string) => (typeof end === "number" ? turn.get(end) : undefined);
    /** Links as drawn: from outside into the first copy, and out of the last one. Between copies there's no line. */
    const lift = (links: Answers["links"]) =>
      lifted(past(links).filter(([from, , to]) => {
        const [p, q] = [copyOf(from), copyOf(to)];
        return p?.id === q?.id ? (p?.copy ?? 0) === (q?.copy ?? 0) && !p?.copy : (!p || p.copy === p.times - 1) && !q?.copy;
      }), item);
    /** The links that end in one copy, with whatever feeds it from outside called "in". */
    const within = (links: Answers["links"], id: string, copy: number) =>
      new Set(past(links).filter(([, , to]) => copyOf(to)?.id === id && copyOf(to)?.copy === copy).map(([from, , to]) => {
        const p = copyOf(from);
        return [p?.id === id && p.copy === copy ? item(from) : "in", item(to)];
      }).filter(([p, q]) => p !== q).map(([p, q]) => `${p} → ${q}`));
    return { figure, item, lift, within, counts, turn, words: figure.texts.map((t) => t.text).join(" ") };
  };

  it("draws every step once, counts it with one just like it, or names it as not drawn", () => {
    const { figure, item, words } = read();
    const parts = figure.items.flatMap((i) => i.parts.map((p) => p.name));
    expect(new Set(parts).size).toBe(parts.length);
    expect(parts.filter((p) => p !== "in:0" && !steps.some((s) => s.name === p))).toEqual([]);
    const said = plain(words.match(/Not drawn: ([^.]*)\./)?.[1] ?? "");
    for (const [i, s] of steps.entries()) if (!item(i)) expect(said, s.name).toContain(plain(s.op));
  });

  it("has exactly PyTorch's links and residual links", () => {
    const { figure, lift } = read();
    const lines = drawn(figure);
    expect(lines.filter((l) => l.includes("nothing"))).toEqual([]);
    expect(new Set(lines).size).toBe(lines.length);
    expect(new Set(lines)).toEqual(lift(a.links));
    expect(new Set(drawn(figure, (w) => w.residual && w.to.endsWith(".add")))).toEqual(lift(a.residual));
  });

  it("counts only blocks that PyTorch links the same way, one after another", () => {
    const { figure, within, counts } = read();
    if (["deep_bottlenecks", "long_run", "separable"].includes(name)) expect(counts.length).toBeGreaterThan(1);
    for (const { id, times } of counts) {
      const mine = figure.wires.filter((w) => w.to === id || w.to.startsWith(`${id}.`)).map((w) => `${w.from === id || w.from.startsWith(`${id}.`) ? w.from : "in"} → ${w.to}`);
      for (let copy = 0; copy < times; copy++) expect(within(a.links, id, copy), `${id}, copy ${copy + 1} of ${times}`).toEqual(new Set(mine));
    }
  });

  it("gives PyTorch's sizes in its table, and counts every weight once", () => {
    const { figure } = read();
    const columns = figure.items.map((item, i) => ({ item, i })).filter(({ item }) => item.texts.length === 5);
    let total = 0;
    columns.forEach(({ item, i }, c) => {
      const last = figure.items.slice(i, columns[c + 1]?.i).flatMap((o) => o.parts.map((p) => ({ ...p, side: o.id.endsWith(".shortcut") }))).filter((p) => !p.side).at(-1)!;
      const out = a.ops[steps.findIndex((s) => s.name === last.name)][2][0];
      expect(item.texts.slice(2, 4), item.id).toEqual([String(out[1]), out.length === 4 ? `${out[2]}×${out[3]}` : "–"]);
      total += item.texts[4] === "–" ? 0 : Number(item.texts[4].replaceAll(",", ""));
    });
    expect(total).toBe(a.total);
    expect(figure.texts.map((t) => t.text)).toContain(`${comma(a.total)} parameters · ${shape(a.inputs[0])} in, ${shape(a.outputs[""][0][0])} out`);
  });

  it("has a key for every color, naming what it's used for", () => {
    const { figure } = read();
    const NAMES: [RegExp, RegExp][] = [[/conv/, /Convolution/], [/pool/, /Pooling/], [/linear/, /Linear/], [/batchnorm/, /Batch norm/], [/groupnorm/, /Group norm/]];
    for (const part of figure.items.flatMap((i) => i.parts)) {
      if (part.name === "in:0" || part.name.includes("|add|")) continue;
      const op = part.name.split("|")[1];
      const swatch = figure.fills.find((f) => f.fill === part.fill && Math.abs(f.x1 - f.x0 - 7) < 0.1 && Math.abs(f.y1 - f.y0 - 7) < 0.1);
      expect(swatch, `${part.name} in ${part.fill}`).toBeDefined();
      const key = figure.texts.find((t) => t.x0 > swatch!.x1 && t.x0 - swatch!.x1 < 6 && t.y0 < swatch!.y1 && t.y1 > swatch!.y0)!.text;
      const known = NAMES.find(([test]) => test.test(op));
      if (known) expect(key).toMatch(known[1]);
      else expect(plain(key)).toContain(op);
    }
  });
});

describe("ResNet-18's figure, read back", () => {
  const a = answers.resnet18;
  const steps = named(a);
  /** The item a step is drawn in, by the shape that stands for it. */
  const where = (figure: Figure) => {
    const spot = new Map(figure.items.flatMap((i) => i.parts.map((p): [string, string] => [p.name, i.id])));
    return (end: number | string) => (typeof end === "number" ? (spot.get(steps[end].name) ?? null) : (spot.get(end) ?? null));
  };

  it("draws every step once, in PyTorch's order, or says it isn't drawn", () => {
    const figure = figures.resnet18;
    const parts = figure.items.flatMap((i) => i.parts.map((p) => p.name)).filter((p) => p !== "in:0");
    expect(new Set(parts).size).toBe(parts.length);
    const missing = steps.filter((s) => !parts.includes(s.name));
    const words = figure.texts.map((t) => t.text).join(" ");
    expect(missing.map((s) => s.op)).toEqual(["flatten"]);
    expect(words).toContain("Not drawn: flatten.");
    for (const item of figure.items) {
      const order = item.parts.map((p) => steps.findIndex((s) => s.name === p.name));
      expect(order, item.id).toEqual([...order].sort((x, y) => x - y));
    }
  });

  it("colors every step as the legend says, and neighbors differ in grayscale", () => {
    const figure = figures.resnet18;
    const words: Record<string, string> = { Conv2d: "Convolution", BatchNorm2d: "Batch norm", ReLU: "ReLU", MaxPool2d: "Pooling", AdaptiveAvgPool2d: "Pooling", Linear: "Linear" };
    for (const item of figure.items) {
      for (const p of item.parts) {
        const op = steps.find((s) => s.name === p.name)?.op ?? "";
        if (words[op]) expect(p.fill, p.name).toBe(legendColor(figure, words[op]));
      }
      item.parts.slice(1).forEach((p, i) => {
        expect(Math.abs(lightness(p.fill) - lightness(item.parts[i].fill)), `${p.name} beside ${item.parts[i].name}`).toBeGreaterThan(10);
      });
    }
  });

  it("has exactly PyTorch's links, by where its lines start and end", () => {
    const figure = figures.resnet18;
    // Flatten isn't drawn, so what it links is linked directly.
    const hidden = steps.findIndex((s) => s.op === "flatten");
    const into = a.links.find((l) => l[2] === hidden)!;
    const links = a.links.filter((l) => l[2] !== hidden).map((l): Answers["links"][number] => (l[0] === hidden ? [into[0], into[1], l[2], l[3]] : l));
    const lines = drawn(figure);
    expect(new Set(lines)).toEqual(lifted(links, where(figure)));
    expect(new Set(lines).size).toBe(lines.length);
    expect(lines.filter((l) => l.includes("nothing"))).toEqual([]);
    expect(lines).toHaveLength(31); // 1 in, 2 to layer1, 8 blocks × 3, 3 shortcuts, 1 to fc
  });

  it("has exactly PyTorch's 8 residual links", () => {
    const figure = figures.resnet18;
    const arriving = figure.wires.filter((w) => w.residual && w.to.endsWith(".add"));
    expect(new Set(arriving.map((w) => `${w.from} → ${w.to}`))).toEqual(lifted(a.residual, where(figure)));
    expect(arriving).toHaveLength(8);
  });

  it("says only what PyTorch says, in every line with a number", () => {
    const figure = figures.resnet18;
    const attr = (id: string, key: string) => a.attrs[id][key] as number[] | number;
    const pair = (v: number[] | number) => (Array.isArray(v) ? v : [v, v]);
    const window = (id: string) => `${pair(attr(id, "kernel_size")).join("×")}, /${pair(attr(id, "stride"))[0]}`;
    const column = (title: string, layers: string, out: number[], total: number) => [title, layers, String(out[1]), out.length === 4 ? `${out[2]}×${out[3]}` : "–", total ? comma(total) : "–"];
    const out = (id: string) => a.outputs[id][0][0];
    const total = (...ids: string[]) => held(a, (n) => ids.some((id) => n.startsWith(`${id}.`)));
    const blocks = (stage: string) => Object.keys(a.outputs).filter((n) => new RegExp(`^${stage}\\.\\d+$`).test(n)).length;
    const expected: Record<string, string[]> = {
      "in:0": ["input x", shape(a.inputs[0])],
      conv1: column("conv1", window("conv1"), out("conv1"), total("conv1", "bn1")),
      maxpool: column("maxpool", window("maxpool"), out("maxpool"), 0),
      avgpool: column("avgpool", "average", out("avgpool"), 0),
      fc: column("fc", "linear", out("fc"), total("fc")),
      ...Object.fromEntries(["layer1", "layer2", "layer3", "layer4"].map((s) => [`${s}.0`, column(s, `${blocks(s)} blocks`, out(s), total(s))])),
      ...Object.fromEntries(["layer2", "layer3", "layer4"].map((s) => [`${s}.0.shortcut`, [window(`${s}.0.downsample.0`)]])),
    };
    for (const item of figure.items) expect(item.texts, item.id).toEqual(expected[item.id] ?? []);
    const loose = figure.texts.filter((t) => !t.item).map((t) => t.text);
    expect(loose).toContain(`${comma(a.total)} parameters · ${shape(a.inputs[0])} in, ${out("fc")[1]} out`);
    // Nothing else outside the parts has a number, but the caption.
    const caption = loose.slice(loose.findIndex((t) => t.startsWith("Each block"))).join(" ");
    expect(loose.filter((t) => /\d/.test(t) && !caption.includes(t))).toHaveLength(2); // the line above, and "(resnet18)"
  });

  it("claims nothing in its caption that PyTorch doesn't bear out", () => {
    const attr = (id: string, key: string) => a.attrs[id][key] as number[];
    const inBlock = (id: string) => steps.filter((s) => s.module === id || s.module.startsWith(`${id}.`));
    const blocks = Object.keys(a.outputs).filter((n) => /^layer\d\.\d$/.test(n));
    const say = (s: { op: string; module: string }) => (s.op === "Conv2d" ? `a ${attr(s.module, "kernel_size").join("×")} convolution` : s.op === "BatchNorm2d" ? "batch norm" : s.op);
    // Every block runs the same steps, shortcut aside.
    const runs = blocks.map((b) => inBlock(b).filter((s) => !s.module.includes("downsample")).map(say));
    expect(runs).toHaveLength(8);
    for (const r of runs) expect(r).toEqual(runs[0]);
    const add = runs[0].indexOf("add");
    const before = runs[0].slice(0, add);
    // The blocks that halve the picture are the ones whose skip goes through a convolution, and they come first.
    const halving = blocks.filter((b) => attr(`${b}.conv1`, "stride")[0] === 2);
    expect(blocks.filter((b) => a.attrs[`${b}.downsample.0`])).toEqual(halving);
    expect(halving).toEqual(["layer2.0", "layer3.0", "layer4.0"]);
    for (const [k, b] of halving.entries()) {
      const [to, from] = [a.outputs[b][0][0], a.outputs[`layer${k + 1}`][0][0]];
      expect([to[2] * 2, to[3] * 2]).toEqual([from[2], from[3]]);
    }
    expect(readFileSync("../backend/rune/nn/bench/fixtures/resnet18/torchvision/models/resnet.py.txt", "utf8")).toContain("crop_size=224");
    const stages = halving.map((b) => b.split(".")[0]);
    const caption = figures.resnet18.texts.filter((t) => !t.item).map((t) => t.text).join(" ");
    expect(caption.slice(caption.indexOf("Each block"))).toBe(
      `Each block runs ${before.slice(0, -1).join(", ")} and ${before.at(-1)}, then adds its input back through a skip and ends with ${runs[0][add + 1]}. ` +
        "/2 is a stride of 2, which halves height and width. " +
        `The first block of ${stages.slice(0, -1).join(", ")} and ${stages.at(-1)} does this, so its skip needs a ${attr("layer2.0.downsample.0", "kernel_size").join("×")} convolution to match. ` +
        "A slab's height and depth follow the square root of its output's height and width, and its thickness the cube root of its channels; slabs on skips aren't to scale. " +
        `Not drawn: flatten. The input size is assumed, from crop_size=${a.inputs[0][2]} in the code.`,
    );
  });
});

/** For a figure of a stack, what's needed to find PyTorch's steps in it. */
function graphOf(name: string) {
  const a = answers[name];
  const steps = named(a);
  const { id: STACK } = Object.values(records[name].nodes).find((n) => n.repeat)!;
  const stack = STACK.replace(/\.0$/, "");
  const blockOf = (module: string) => (module.startsWith(`${stack}.`) ? module.slice(stack.length + 1).split(".")[0] : undefined);
  /** A step's module, as if it were in the block that's drawn. */
  const shown = (module: string) => (blockOf(module) ? module.replace(`${stack}.${blockOf(module)}`, STACK) : module);
  /** The item a step is drawn in: a node for its module, or for the step itself. */
  const itemFor = (figure: Figure, module: string, step: { op: string; turn: number }) => {
    const own = `${module ? `${module}.` : ""}${step.op}_${step.turn + 1}`;
    const ids = figure.items.map((i) => i.id);
    if (ids.includes(own)) return own;
    return ids.filter((id) => module === id || module.startsWith(`${id}.`)).sort((x, y) => y.length - x.length)[0] ?? null;
  };
  const edge = (end: number | string) => String(end).replace(/^(in|out):/, "@$1:");
  const inFrame = (id: string) => id.startsWith(`${STACK}.`);
  return { a, steps, STACK, blockOf, shown, itemFor, edge, inFrame };
}

describe.each(GRAPHS)("%s's graph, read back", (name) => {
  const { a, steps, STACK, blockOf, shown, itemFor, edge, inFrame } = graphOf(name);

  it("draws every step, or the module it's part of", () => {
    for (const s of steps) expect(itemFor(figures[name], shown(s.module), s), `${s.module} ${s.op}`).not.toBeNull();
  });

  it("has exactly PyTorch's links down the model", () => {
    const figure = figures[name];
    const group = (end: number | string) => {
      if (typeof end !== "number") return edge(end);
      const { module } = steps[end];
      return blockOf(module) ? STACK : itemFor(figure, module, steps[end]);
    };
    const lines = drawn(figure, (w) => !inFrame(w.from) && !inFrame(w.to));
    expect(new Set(lines)).toEqual(lifted(a.links, group));
    expect(new Set(lines).size).toBe(lines.length);
  });

  it("has exactly PyTorch's links inside each block", () => {
    const figure = figures[name];
    const lines = figure.wires.filter((w) => inFrame(w.from) || inFrame(w.to));
    const write = (ws: typeof lines) => new Set(ws.map((w) => `${inFrame(w.from) ? w.from : "in"} → ${inFrame(w.to) ? w.to : "out"}`));
    const blocks = [...new Set(steps.map((s) => blockOf(s.module)).filter(Boolean))];
    expect(blocks.length).toBeGreaterThan(1);
    for (const k of blocks) {
      const group = (side: "in" | "out") => (end: number | string) => {
        if (typeof end !== "number" || blockOf(steps[end].module) !== k) return side;
        return itemFor(figure, shown(steps[end].module), steps[end]);
      };
      const lift = (links: Answers["links"], ends = (...both: (number | string)[]) => both) => {
        const mine = links.filter(([from, , to]) => ends(from, to).some((e) => typeof e === "number" && blockOf(steps[e].module) === k));
        return new Set(mine.map(([from, , to]) => [group("in")(from), group("out")(to)]).filter(([x, y]) => x !== y).map(([x, y]) => `${x} → ${y}`));
      };
      expect(write(lines), `block ${k}`).toEqual(lift(a.links));
      expect(write(lines.filter((w) => w.residual)), `block ${k}'s skips`).toEqual(lift(a.residual, (_, to) => [to])); // the last add feeds the next block's skip
    }
    expect(lines.filter((w) => w.residual).length * blocks.length).toBe(a.residual.length);
  });

  it("names both skips", () => {
    const { texts, wires } = figures[name];
    expect(texts.filter((t) => t.text === "skip")).toHaveLength(wires.filter((w) => w.residual).length);
  });

  it("gives the heads PyTorch has, and counts every weight once", () => {
    const figure = figures[name];
    // Each head's mix of the values: batch, heads, tokens, width.
    const attention = figure.items.find((i) => i.texts[0] === "Attention")!;
    const inside = a.ops.filter(([module]) => module === attention.id);
    const mixed = (inside.find(([, op]) => op === "scaled_dot_product_attention") ?? inside.slice(inside.findIndex(([, op]) => plain(op) === "softmax") + 1).find(([, op]) => op === "matmul"))![2][0];
    expect(attention.texts[1]).toMatch(new RegExp(`, ${mixed[1]} heads of ${mixed[3]}$`));
    expect(mixed[1] * mixed[3]).toBe(a.outputs[STACK][0][0].at(-1));
    const texts = figure.texts.map((t) => t.text);
    const chart = texts.slice(texts.indexOf("Where the parameters are") + 1);
    const numbers = chart.filter((t, i) => /^[\d,]+$/.test(t) && /%$/.test(chart[i + 1] ?? ""));
    expect(numbers.reduce((n, t) => n + Number(t.replaceAll(",", "")), 0)).toBe(a.total);
  });
});

describe("nanoGPT's figure, read back", () => {
  const { a, steps, STACK } = graphOf("nanogpt");

  it("has the number of blocks, links and skips PyTorch has", () => {
    const { wires } = figures.nanogpt;
    const inFrame = (id: string) => id.startsWith(`${STACK}.`);
    const lines = wires.filter((w) => !inFrame(w.from) && !inFrame(w.to)).map((w) => `${w.from} → ${w.to}`);
    expect(lines).toHaveLength(10);
    expect(lines).toContain("arange_1 → transformer.wpe"); // positions, not the token ids
    expect(new Set(steps.map((s) => s.module.match(/^transformer\.h\.(\d+)/)?.[1]).filter(Boolean)).size).toBe(12);
    expect(a.residual).toHaveLength(2 * 12);
  });

  it("joins the two modules that share a weight, and no others", () => {
    const figure = figures.nanogpt;
    const label = figure.texts.filter((t) => t.text === "same weight");
    expect(label).toHaveLength(a.ties.length);
    const dashed = figure.all('path[stroke-dasharray="2.5 2"]').map((p) => corners(p.getAttribute("d")!));
    const ends = dashed.map((points) => [points[0], points.at(-1)!].map((p) => figure.items.find((i) => touches(i, p))?.id).sort());
    expect(ends).toEqual(a.ties.map((names) => names.map((n) => n.replace(/\.weight$/, "")).sort()));
  });

  it("says only what PyTorch says, in every line with a number", () => {
    const figure = figures.nanogpt;
    const weight = (id: string) => a.tensors[`${id}.weight`] ?? a.tensors[a.ties.find((t) => t.includes(`${id}.weight`))!.find((n) => a.tensors[n])!];
    const linear = (id: string) => [...weight(id)].reverse().map(short).join(" to ");
    const step = (module: string, op: string) => a.ops.find(([m, o]) => m === module && o === op)!;
    const attention = step(`${STACK}.attn`, "scaled_dot_product_attention")[2][0];
    expect(attention[1]).toBe(a.attrs[`${STACK}.attn`].n_head);
    const last3 = a.outputs["transformer.ln_f"][0][0];
    // Which embedding is for tokens and which for positions is a matter of what feeds each.
    const feeds = (id: string) => a.links.find((l) => typeof l[2] === "number" && a.ops[l[2]][0] === id)![0];
    expect(feeds("transformer.wte")).toBe("in:0");
    expect(a.ops[feeds("transformer.wpe") as number][1]).toBe("arange");
    // One score for each token there is, and only for the last position.
    const scores = a.outputs[""][0][0];
    expect(scores.at(-1)).toBe(weight("transformer.wte")[0]);
    expect(readFileSync("../backend/rune/nn/bench/fixtures/nanogpt/model.py.txt", "utf8")).toContain("self.lm_head(x[:, [-1], :])");
    const blocks = Object.keys(a.outputs).filter((n) => /^transformer\.h\.\d+$/.test(n)).length;
    const expected: Record<string, string[]> = {
      "@in:0": ["Input", `idx: ${a.inputs[0][1]} token ids`],
      arange_1: ["Positions", `0 to ${step("", "arange")[2][0][0] - 1}`],
      "transformer.wte": ["Token embedding", `wte: ${weight("transformer.wte").map(short).join(" × ")}`],
      "transformer.wpe": ["Position embedding", `wpe: ${weight("transformer.wpe").map(short).join(" × ")}`],
      "transformer.drop": ["Dropout", "drop"],
      [STACK]: [`${blocks} blocks`, "h: Block"],
      "transformer.ln_f": ["Layer norm", `ln_f: ${weight("transformer.ln_f")[0]}`],
      index_1: ["Keep the last position", `${shape(last3)} to ${shape(step("", "index")[2][0])}`],
      lm_head: ["Linear", `lm_head: ${linear("lm_head")}`],
      "@out:0": ["Output", `a score for each of ${short(scores.at(-1)!)} tokens`],
      [`${STACK}.ln_1`]: ["Layer norm", `ln_1: ${weight(`${STACK}.ln_1`)[0]}`],
      [`${STACK}.ln_2`]: ["Layer norm", `ln_2: ${weight(`${STACK}.ln_2`)[0]}`],
      [`${STACK}.attn`]: ["Attention", `attn: CausalSelfAttention, ${attention[1]} heads of ${attention[3]}`, `c_attn ${linear(`${STACK}.attn.c_attn`)}, c_proj ${linear(`${STACK}.attn.c_proj`)}`],
      [`${STACK}.mlp`]: ["MLP", `mlp: c_fc ${linear(`${STACK}.mlp.c_fc`)}, GELU, c_proj ${linear(`${STACK}.mlp.c_proj`)}`],
    };
    for (const item of figure.items) expect(item.texts, item.id).toEqual(expected[item.id] ?? []);

    const loose = figure.texts.filter((t) => !t.item && /\d/.test(t.text));
    // A size beside a line is what that line's source gives.
    const beside = loose.filter((t) => /^[\d,]+×[\d,]+$/.test(t.text));
    expect(beside).toHaveLength(5);
    for (const t of beside) {
      const wire = figure.wires.find((w) => Math.abs(t.x0 - w.points[0][0]) < 6 && w.points[0][1] < t.y1 && w.points[1][1] > t.y0)!;
      expect(t.text, wire.from).toBe(shape(a.outputs[wire.from][0][0]));
    }
    const share = (n: number) => (n / a.total < 0.0005 ? "<0.1%" : `${((100 * n) / a.total).toFixed(1)}%`);
    const rows = [
      [`${blocks} blocks`, held(a, (n) => n.startsWith("transformer.h."))],
      ["Token embedding, Linear", held(a, (n) => n.startsWith("transformer.wte."))], // they share it
      ["Position embedding", held(a, (n) => n.startsWith("transformer.wpe."))],
      ["Layer norm", held(a, (n) => n.startsWith("transformer.ln_f."))],
    ] as [string, number][];
    expect(rows.reduce((n, r) => n + r[1], 0)).toBe(a.total);
    const heading = figure.texts.findIndex((t) => t.text === "Where the parameters are");
    expect(figure.texts.slice(heading + 1, heading + 1 + 3 * rows.length).map((t) => t.text)).toEqual(rows.flatMap(([text, n]) => [text, comma(n), share(n)]));
    const seen = [...beside.map((t) => t.text), ...rows.flatMap(([text, n]) => [text, comma(n), share(n)])];
    expect(loose.map((t) => t.text).filter((t) => !seen.includes(t))).toEqual([
      `${comma(a.total)} parameters · ${a.inputs[0][1]} token ids in, ${shape(a.outputs[""][0][0])} out`,
      "One of the 12 blocks",
    ]);
  });
});
