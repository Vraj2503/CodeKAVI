/**
 * What a figure is made of, before it's an SVG: shapes, words and links, in
 * points. A figure is 504 points wide, so at 7 inches its 8-point text prints
 * at 8 points.
 *
 * Colors are fixed, not the app's theme: a figure must look the same on
 * screen, on a slide and in print (components/viz/DESIGN.md §2).
 */
import { textWidth } from "./font/metrics";
import type { Category, NNModel } from "./ir";
import type { Shape } from "./layers";

export const WIDTH = 504;
/** The smallest text allowed in a figure. */
export const SMALL = 8;
export const FONT = "'Source Serif 4', 'Source Serif 4 Caption', Georgia, serif";

export const INK = {
  text: "#1b1e23",
  quiet: "#555b65",
  rule: "#c4c9d0",
  paper: "#fdfdfb",
  frame: "#f4f5f6",
};

/** The Studio palette. An activation has no hue of its own: it's a darker band of what it follows. */
const HUES: Partial<Record<Category, string>> = {
  conv: "#2a78d6",
  pool: "#eb6834",
  norm: "#eda100",
  dense: "#1baf7a",
  attention: "#e34948",
  embedding: "#e87ba4",
  dropout: "#aab0b7",
  merge: "#5d636c",
};
const GRAY = "#8e949c";

function mix(from: string, to: string, share: number): string {
  const parts = [1, 3, 5].map((i) => {
    const [a, b] = [from, to].map((c) => parseInt(c.slice(i, i + 2), 16));
    return Math.round(a + (b - a) * share).toString(16).padStart(2, "0");
  });
  return `#${parts.join("")}`;
}

export interface Tones {
  front: string;
  top: string;
  side: string;
  edge: string;
  tint: string;
  line: string;
}

export function tones(category: Category): Tones {
  const hue = HUES[category] ?? GRAY;
  return {
    front: mix(hue, "#ffffff", 0.42),
    top: mix(hue, "#ffffff", 0.66),
    side: mix(hue, "#ffffff", 0.18),
    edge: mix(hue, "#000000", 0.45),
    tint: mix(hue, "#ffffff", 0.86),
    line: mix(hue, "#000000", 0.12),
  };
}

/** The darker band an activation makes on the layer before it. */
export function activationTones(category: Category): Tones {
  const hue = mix(HUES[category] ?? GRAY, "#000000", 0.32);
  return { ...tones(category), front: mix(hue, "#ffffff", 0.24), top: mix(hue, "#ffffff", 0.5) };
}

/** Stops a figure that would leave something out, or say something untrue. The app then shows its older view. */
export function cant(what: string): never {
  throw new Error(`This view can't draw ${what} yet`);
}

/** "ResNet (resnet18)": a class, and which way of building it. */
export const titleOf = ({ name, configuration: { label } }: NNModel): [name: string, how: string] => [name, label === name ? "" : `(${label})`];

export type Point = [x: number, y: number];

export interface Path {
  kind: "path";
  d: string;
  fill?: string;
  stroke?: string;
  width?: number;
  dash?: string;
  opacity?: number;
  /** The step this shape stands for, as PyTorch names it: "layer1.0.conv1". */
  part?: string;
}

export interface Words {
  kind: "text";
  x: number;
  y: number;
  text: string;
  size: number;
  weight: 400 | 600;
  anchor: "start" | "middle" | "end";
  fill: string;
}

export type Mark = Path | Words;

/** One thing in the figure: a layer, a block, an add. `id` is the part it stands for. */
export interface Item {
  id: string;
  /** Said aloud in place of the drawing. */
  label: string;
  marks: Mark[];
}

/** Data going from one item to another, along straight runs. */
export interface Wire {
  points: Point[];
  residual: boolean;
  /** Left out where the line carries on into another. */
  arrow: boolean;
}

export interface Scene {
  title: string;
  about: string;
  height: number;
  items: Item[];
  wires: Wire[];
  /** Everything that isn't part of the model: the title, the legend, notes. */
  around: Mark[];
}

export const words = (
  x: number,
  y: number,
  text: string,
  options: Partial<Omit<Words, "kind" | "x" | "y" | "text">> = {},
): Words => ({ kind: "text", x, y, text, size: SMALL, weight: 400, anchor: "start", fill: INK.text, ...options });

export const widest = (lines: { text: string; size: number; weight: 400 | 600 }[]): number =>
  Math.max(...lines.map((l) => textWidth(l.text, l.size, l.weight)));

const round = (n: number) => Math.round(n * 100) / 100;
export const polygon = (points: Point[]) => `M${points.map(([x, y]) => `${round(x)} ${round(y)}`).join("L")}Z`;

/** A line through points with its corners rounded off. */
export function line(points: Point[], radius = 3): string {
  let d = `M${round(points[0][0])} ${round(points[0][1])}`;
  for (let i = 1; i < points.length; i++) {
    const [[ax, ay], [x, y], next] = [points[i - 1], points[i], points[i + 1]];
    if (!next) {
      d += `L${round(x)} ${round(y)}`;
      continue;
    }
    const toward = ([px, py]: Point): Point => {
      const far = Math.hypot(px - x, py - y) || 1;
      const step = Math.min(radius, far / 2) / far;
      return [x + (px - x) * step, y + (py - y) * step];
    };
    const [[bx, by], [cx, cy]] = [toward([ax, ay]), toward(next)];
    d += `L${round(bx)} ${round(by)}Q${round(x)} ${round(y)} ${round(cx)} ${round(cy)}`;
  }
  return d;
}

export const box = (x: number, y: number, w: number, h: number, r = 0): string =>
  r === 0
    ? polygon([[x, y], [x + w, y], [x + w, y + h], [x, y + h]])
    : `M${round(x + r)} ${round(y)}h${round(w - 2 * r)}a${r} ${r} 0 0 1 ${r} ${r}v${round(h - 2 * r)}a${r} ${r} 0 0 1 -${r} ${r}h-${round(w - 2 * r)}a${r} ${r} 0 0 1 -${r} -${r}v-${round(h - 2 * r)}a${r} ${r} 0 0 1 ${r} -${r}Z`;

/** Where a line splits in two. */
export const dot = (x: number, y: number): Path => ({ kind: "path", d: `M${round(x - 1.3)} ${round(y)}a1.3 1.3 0 1 0 2.6 0a1.3 1.3 0 1 0 -2.6 0Z`, fill: INK.quiet });

/** ⊕, where two tensors are added. */
export function plus(x: number, y: number, r: number, part?: string): Path[] {
  const arm = r * 0.55;
  return [
    { kind: "path", d: `M${round(x - r)} ${round(y)}a${r} ${r} 0 1 0 ${2 * r} 0a${r} ${r} 0 1 0 -${2 * r} 0Z`, fill: INK.paper, stroke: INK.quiet, width: 0.8, part },
    { kind: "path", d: `M${round(x - arm)} ${round(y)}H${round(x + arm)}M${round(x)} ${round(y - arm)}V${round(y + arm)}`, stroke: INK.quiet, width: 0.8 },
  ];
}

/** Sizes as people write them: 3×224×224, 1024×768, 50,304. The batch is left out. */
export const count = (n: number): string => (n >= 10_000 ? n.toLocaleString("en-US") : String(n));
export const exact = (n: number): string => n.toLocaleString("en-US");
export const sizes = (shape: Shape): string =>
  shape ? shape.slice(1).map((d) => (d === null ? "?" : count(d))).join("×") : "?";

export interface Key {
  text: string;
  draw: (x: number, y: number) => Path[];
}

export const swatch =
  (fill: string, edge: string) =>
  (x: number, y: number): Path[] => [{ kind: "path", d: box(x, y - 6, 7, 7), fill, stroke: edge, width: 0.6 }];

/** The legend, wrapping at the figure's width. Returns its marks and where it ends. */
export function legend(keys: Key[], x0: number, y0: number, width: number): { marks: Mark[]; bottom: number } {
  const marks: Mark[] = [];
  let [x, y] = [x0, y0];
  for (const key of keys) {
    const wide = 11 + textWidth(key.text, SMALL);
    if (x > x0 && x + wide > x0 + width) [x, y] = [x0, y + 12];
    marks.push(...key.draw(x, y), words(x + 11, y, key.text, { fill: INK.quiet }));
    x += wide + 12;
  }
  return { marks, bottom: y + 3 };
}

/** Notes under a figure, broken into lines that fit. */
export function paragraph(text: string, x: number, y: number, width: number): { marks: Mark[]; bottom: number } {
  const lines: string[] = [];
  for (const word of text.split(" ")) {
    const longer = lines.length ? `${lines[lines.length - 1]} ${word}` : word;
    if (lines.length && textWidth(longer, SMALL) <= width) lines[lines.length - 1] = longer;
    else lines.push(word);
  }
  return {
    marks: lines.map((l, i) => words(x, y + i * 10.5, l, { fill: INK.quiet })),
    bottom: y + (lines.length - 1) * 10.5 + 3,
  };
}
