/**
 * A convolutional network as slabs, in the style of PlotNeuralNet: a slab's
 * face is as tall as the picture it gives, its depth as wide, and its
 * thickness follows the number of channels.
 *
 * Reads left to right. A layer with the normalization and activation after it
 * is one slab with bands. A block is one slab too, with an arc for its skip and
 * an add if it has them. When all of it doesn't fit on one line, a run of
 * identical blocks or layers is drawn once with a count, and what still
 * doesn't fit goes on the next line.
 *
 * shortcut: draws a chain of layers and blocks; a network that branches any
 * other way (U-Net, Inception) needs the plan's Step 4.
 */
import { evaluate, type Step } from "../engine";
import { textWidth } from "../font/metrics";
import type { Category, NNModel } from "../ir";
import { plain } from "../layers";
import {
  activationTones,
  cant,
  dot,
  exact,
  INK,
  legend,
  paragraph,
  plus,
  polygon,
  sizes,
  SMALL,
  swatch,
  titleOf,
  tones,
  WIDTH,
  words,
  type Item,
  type Key,
  type Mark,
  type Path,
  type Point,
  type Scene,
  type Wire,
} from "../scene";
import { across, args, called, columnsOf, columnText, holder, inWords, layerText, MAIN, parametersIn, shapeOf, stepText, units, type Column, type Drawn, type Unit } from "./units";

const MARGIN = 6;
/** What each row of the table says. The first is the part's name. */
const ROWS = ["", "operation", "channels", "output size", "parameters"];
const LABELS = Math.max(...ROWS.map((r) => textWidth(r, SMALL)));
const LINE = 11;
const ADD = 3.4; // radius of ⊕
const LEAD = 8; // from a slab or add to the next: room for the skip to leave
const GAP = 3.2; // from a block's slab to its add
const BAR = 3.4; // from ⊕ to the far side of the activation after it
const TURN = 9; // room at the end of a line, and the start of the next, for the link between them
const slope = { x: 0.3, y: 0.3 };

interface Size {
  w: number;
  h: number;
  d: number;
}
type Spot = Size & { x: number };

/** Where everything goes: slabs, adds and the middle of each column, and which line it's on. */
interface Placed {
  columns: Column[];
  rows: string[][];
  spots: Map<Drawn | null, Spot>;
  adds: Map<Drawn, number>;
  centers: number[];
  lineOf: number[];
}

/** A plain list of numbers, as a linear layer gives, is that many channels of a 1×1 picture. */
function sizeOf(shape: (number | null)[], g: number): Size {
  const [channels, height, width] = shape.length === 4 ? shape.slice(1) : [shape.at(-1) ?? 1, 1, 1];
  return {
    w: 4 * Math.cbrt(channels ?? 1) * g,
    h: Math.max(11, 112 * Math.sqrt((height ?? 1) / 224)) * g,
    d: Math.max(9, 112 * Math.sqrt((width ?? 1) / 224)) * g,
  };
}

const capital = (text: string) => text[0].toUpperCase() + text.slice(1);

export function slabs(model: NNModel, settings: Record<string, number> = {}): Scene {
  const run = evaluate(model, settings);
  const turns = run.steps.map((s, i) => run.steps.slice(0, i).filter((o) => o.module === s.module && o.op === s.op).length);
  const { units: all, hidden } = units(run, turns);
  /** A step's own name: its module, its operation and which time it runs. */
  const part = (i: number) => [run.steps[i].module, plain(run.steps[i].op), turns[i] + 1].join("|");
  const held = new Map(all.map((unit) => [unit.id, parametersIn(run, unit)]));
  if (all.reduce((n, u) => n + held.get(u.id)!, 0) !== run.total) cant("where all of its parameters are");
  const inputShape = run.inputs[0] ?? [];
  const shapeAt = (unit: Drawn | null) => (unit ? shapeOf(run, unit)! : inputShape);

  // ── Where everything goes ──
  const rowsOf = (column: Column): string[] => {
    if (!column.units.length) return [];
    const shape = shapeAt(column.units[0]);
    const total = column.units.flatMap((u) => u.like).reduce((n, u) => n + held.get(u.id)!, 0);
    return [
      column.name,
      columnText(run, column),
      String(shape[1] ?? "?"),
      shape.length === 4 ? sizes([1, shape[2], shape[3]]) : "–",
      total ? exact(total) : "–",
    ];
  };

  /** Lays the columns out at one scale, on so many lines at most. Null if they don't fit. */
  function place(columns: Column[], rows: string[][], g: number, most: number): Placed | null {
    const spots = new Map<Drawn | null, Spot>();
    const adds = new Map<Drawn, number>();
    const centers: number[] = [];
    const lineOf: number[] = [];
    const edge = WIDTH - MARGIN - (most > 1 ? TURN : 0);
    let [line, x, captionEnd] = [0, MARGIN, MARGIN];
    for (const [c, column] of columns.entries()) {
      // The input stands over the row labels, with its name and size above it.
      const wide = c ? Math.max(...rows[c].map((r, i) => textWidth(r, SMALL, i ? 400 : 600))) : LABELS;
      const lay = () => {
        const start = x + (c ? LEAD + 3 : 0);
        let at = start;
        const slots = (column.units.length ? column.units : [null]).map((unit, i) => {
          if (i) at += LEAD;
          const spot = { x: at, ...sizeOf(shapeAt(unit), g) };
          at += spot.w + spot.d * slope.x;
          if (unit?.add === undefined) return { unit, spot };
          const add = at + GAP + ADD;
          at += GAP + 2 * ADD + (unit.after.length ? BAR : 0);
          return { unit, spot, add };
        });
        // Move the whole column over if its words would touch the last one's.
        const shift = Math.max(0, captionEnd + wide / 2 - (start + at) / 2);
        return { slots, shift, center: (start + at) / 2 + shift, end: at + shift };
      };
      const fits = ({ end, center }: ReturnType<typeof lay>) => Math.max(end, center + wide / 2) <= edge;
      let laid = lay();
      if (!fits(laid)) {
        line++;
        [x, captionEnd] = [MARGIN + LABELS + TURN, MARGIN + LABELS + 6];
        laid = lay();
        if (line === most || !fits(laid)) return null;
      }
      for (const { unit, spot, add } of laid.slots) {
        spots.set(unit, { ...spot, x: spot.x + laid.shift });
        if (unit && add !== undefined) adds.set(unit, add + laid.shift);
      }
      centers.push(laid.center);
      lineOf.push(line);
      [x, captionEnd] = [laid.end, laid.center + wide / 2 + 6];
    }
    return { columns, rows, spots, adds, centers, lineOf };
  }

  /** The largest it can be drawn, or null when that's too small. */
  function largest(columns: Column[], most: number, least: number, high: number): Placed | null {
    const rows = columns.map(rowsOf);
    let low = 0.2;
    let best = place(columns, rows, low, most);
    for (let i = 0; best && i < 24; i++) {
      const middle = (low + high) / 2;
      const placed = place(columns, rows, middle, most);
      if (placed) [best, low] = [placed, middle];
      else high = middle;
    }
    return low < least ? null : best;
  }
  // Everything on one line if it's big enough to read, then with counts, then on more lines.
  const short = columnsOf(run, all, true);
  const placed = largest(columnsOf(run, all, false), 1, 0.44, 1.2) ?? largest(short, 1, 0.3, 1.2) ?? largest(short, 2, 0.4, 0.8) ?? largest(short, 3, 0.2, 0.8);
  if (!placed) cant(`${short.length - 1} parts on one page`);
  const { columns, spots, adds, centers, lineOf } = placed;
  const drawn = columns.flatMap((c) => c.units);

  // ── The lines, from top to bottom ──
  /** How far an arc, what's written on it and a count reach above a slab. */
  const reach = (unit: Drawn | null) => {
    if (!unit) return 0;
    const count = unit.like.length > 1 ? 10 : 0;
    return unit.add === undefined ? count : (unit.shortcut.length ? 24 : unit.quiet.length ? 19 : 10) + count;
  };
  const lines = Array.from({ length: lineOf.at(-1)! + 1 }, (_, l) => {
    const on = columns.filter((_, c) => lineOf[c] === l).flatMap((c) => (c.units.length ? c.units : [null]));
    const up = (u: Drawn | null) => spots.get(u)!.h / 2 + spots.get(u)!.d * slope.y;
    const high = Math.max(...on.map((u) => up(u) + reach(u)));
    // The title is above the first line, with the input's name; the link between lines is above the others.
    return { above: l ? high + 15 : Math.max(56 + Math.max(...on.map(up)), 33 + high), below: Math.max(...on.map((u) => spots.get(u)!.h / 2)) + 16, mid: 0, top: 0 };
  });
  let y = 0;
  for (const line of lines) {
    line.mid = y + line.above;
    line.top = line.mid + line.below;
    y = line.top + (ROWS.length - 1) * LINE + 3;
  }
  const lineOfUnit = new Map(columns.flatMap((column, c) => column.units.map((u): [Drawn, number] => [u, lineOf[c]])));

  // ── Drawing ──
  const around: Mark[] = [];
  const items: Item[] = [];
  const wires: Wire[] = [];

  function slab(x: number, y: number, s: Size, bands: { category: Category; act: boolean; part?: string }[]): Path[] {
    const [dx, dy] = [s.d * slope.x, s.d * slope.y];
    const [top, bottom] = [y - s.h / 2, y + s.h / 2];
    const weights = bands.map((b) => (b.act || b.category === "norm" ? 1 : 3));
    const share = s.w / weights.reduce((a, b) => a + b, 0);
    const marks: Path[] = [];
    let left = x;
    bands.forEach((band, i) => {
      const right = left + share * weights[i];
      const color = band.act ? activationTones(band.category) : tones(band.category);
      marks.push(
        { kind: "path", d: polygon([[left, top], [right, top], [right, bottom], [left, bottom]]), fill: color.front, part: band.part },
        { kind: "path", d: polygon([[left, top], [right, top], [right + dx, top - dy], [left + dx, top - dy]]), fill: color.top },
      );
      left = right;
    });
    const { side, edge } = tones(bands[0].category);
    const front: Point[] = [[x, top], [left, top], [left, bottom], [x, bottom]];
    marks.push(
      { kind: "path", d: polygon([[left, top], [left + dx, top - dy], [left + dx, bottom - dy], [left, bottom]]), fill: side },
      { kind: "path", d: `${polygon(front)}M${x} ${top}L${x + dx} ${top - dy}H${left + dx}L${left} ${top}M${left + dx} ${top - dy}V${bottom - dy}L${left} ${bottom}`, stroke: edge, width: 0.6 },
    );
    return marks;
  }
  /** What a slab mostly is, which its activations take their color from. */
  const mainOf = (steps: number[]) => (steps.map((i) => run.steps[i]).find((s) => MAIN.includes(s.node.category)) ?? run.steps[steps[0]]).node.category;
  const sideText = ({ shortcut }: Unit) => layerText(shortcut.map((i) => run.steps[i]).find((s) => MAIN.includes(s.node.category)) ?? run.steps[shortcut[0]]);
  const bandsOf = (steps: number[]) => {
    const main = mainOf(steps);
    return steps.map((i) => {
      const { category } = run.steps[i].node;
      return { category: category === "act" ? main : category, act: category === "act", part: part(i) };
    });
  };

  const start = spots.get(null)!;
  const above = lines[0].mid - start.h / 2 - start.d * slope.y;
  items.push({
    id: "in:0",
    label: `${model.inputs[0].name}, the input: ${sizes(inputShape)}`,
    marks: [
      ...slab(start.x, lines[0].mid, start, [{ category: "source", act: false, part: "in:0" }]),
      words(centers[0], above - 14, `input ${model.inputs[0].name}`, { anchor: "middle", weight: 600 }),
      words(centers[0], above - 4, sizes(inputShape), { anchor: "middle" }),
    ],
  });
  /** The link to the next slab, from the middle of the last thing drawn. */
  let from: Point[] = [[start.x + start.w + start.d * slope.x, lines[0].mid]];
  let line = 0;
  for (const unit of drawn) {
    const spot = spots.get(unit)!;
    if (lineOfUnit.get(unit) !== line) {
      // Around the table and back to the left.
      const [right, left, turn] = [WIDTH - MARGIN - 1, spot.x - LEAD - 5, lines[line].top + (ROWS.length - 1) * LINE + 9];
      line++;
      from.push([right, lines[line - 1].mid], [right, turn], [left, turn], [left, lines[line].mid]);
    }
    const { mid } = lines[line];
    const [dx, dy] = [spot.d * slope.x, spot.d * slope.y];
    const total = held.get(unit.id)!;
    const more = unit.like.length > 1 ? `, and ${unit.like.length - 1} more just like it up to ${unit.like.at(-1)!.id}` : "";
    items.push({
      id: unit.id,
      label: `${unit.id}${more}: ${unit.body.map((i) => run.steps[i].op).join(", ")}; gives ${sizes(shapeAt(unit))}; ${total ? `${exact(total)} parameters${more && " each"}` : "no parameters"}`,
      marks: slab(spot.x, mid, spot, bandsOf(unit.body)),
    });
    wires.push({ points: [...from, [spot.x, mid]], residual: false, arrow: true });
    const end: Point = [spot.x + spot.w + dx, mid];
    /** "×5", over whatever is highest above the slab. */
    const count = (x: number, y: number) => more && around.push(words(x, y, `×${unit.like.length}`, { anchor: "middle", weight: 600 }));
    if (unit.add === undefined) {
      count(spot.x + (spot.w + dx) / 2, mid - spot.h / 2 - dy - 4);
      from = [end];
      continue;
    }
    const x = adds.get(unit)!;
    const marks: Path[] = plus(x, mid, ADD, part(unit.add));
    if (unit.after.length) {
      // The activation after the add: a dark bar on its far side.
      const [near, far] = [x + ADD + 1.2, x + ADD + BAR];
      marks.push({ kind: "path", d: polygon([[near, mid - ADD], [far, mid - ADD], [far, mid + ADD], [near, mid + ADD]]), fill: activationTones("conv").front, stroke: activationTones("conv").edge, width: 0.4, part: part(unit.after[0]) });
    }
    items.push({ id: `${unit.id}.add`, label: `${unit.id}: adds the skip${unit.after.length ? `, then ${called(run.steps[unit.after[0]])}` : ""}`, marks });
    wires.push({ points: [end, [x - ADD, mid]], residual: false, arrow: false }); // too short for an arrowhead
    const lane = mid - spot.h / 2 - dy - 9;
    const leave = spot.x - LEAD + 2;
    const middle = (leave + x) / 2;
    around.push(dot(leave, mid));
    if (unit.shortcut.length) {
      const small = { w: 5, h: 7, d: 5 };
      items.push({
        id: `${unit.id}.shortcut`,
        label: `${unit.id}: its skip goes through ${unit.shortcut.map((i) => run.steps[i].op).join(", ")}`,
        marks: [
          ...slab(middle - small.w / 2, lane, small, bandsOf(unit.shortcut)),
          words(middle, lane - 8, sideText(unit), { anchor: "middle", fill: INK.quiet }),
        ],
      });
      wires.push(
        { points: [...from, [leave, mid], [leave, lane], [middle - small.w / 2, lane]], residual: true, arrow: false },
        { points: [[middle + small.w / 2 + small.d * slope.x, lane], [x, lane], [x, mid - ADD]], residual: true, arrow: true },
      );
      count(middle, lane - 18);
    } else {
      wires.push({ points: [...from, [leave, mid], [leave, lane], [x, lane], [x, mid - ADD]], residual: true, arrow: true });
      const quiet = [...new Set(unit.quiet.map((i) => called(run.steps[i])))].join(", ");
      if (quiet) around.push(words(middle, lane - 3, quiet, { anchor: "middle", fill: INK.quiet }));
      count(middle, lane - (quiet ? 13 : 3));
    }
    from = [[x + ADD + (unit.after.length ? BAR : 0), mid]];
  }

  // ── The table ──
  columns.forEach((column, c) => {
    const { top } = lines[lineOf[c]];
    placed.rows[c].forEach((text, r) => {
      const item = column.units.length ? items.find((i) => i.id === column.units[0].id)! : items[0];
      item.marks.push(words(centers[c], top + r * LINE, text, { anchor: "middle", weight: r ? 400 : 600, fill: r === 1 ? INK.quiet : INK.text }));
    });
    if (column.units.length > 1) {
      const last = column.units.at(-1)!;
      const [first, spot] = [spots.get(column.units[0])!, spots.get(last)!];
      const right = adds.has(last) ? adds.get(last)! + ADD + BAR : spot.x + spot.w + spot.d * slope.x;
      const y = top - 10;
      around.push({ kind: "path", d: `M${first.x} ${y - 2.5}V${y}H${right}V${y - 2.5}`, stroke: INK.quiet, width: 0.6 });
    }
  });
  for (const { top } of lines) ROWS.forEach((text, r) => text && around.push(words(MARGIN, top + r * LINE, text, { fill: INK.quiet })));

  const outcome = run.links.find((l) => l.to === "out:0")!;
  const output = typeof outcome.from === "number" ? run.steps[outcome.from].outputs[outcome.output] : null;
  const [name, how] = titleOf(model);
  around.unshift(
    words(MARGIN, 14, name, { size: 11, weight: 600 }),
    words(MARGIN + textWidth(name, 11, 600) + 5, 14, how, { size: 9, fill: INK.quiet }),
    words(MARGIN, 26, `${exact(run.total)} parameters · ${sizes(inputShape)} in, ${sizes(output)} out`, { fill: INK.quiet }),
  );

  // ── The legend: a key for each color used, in the order they first appear ──
  const NAMES: Partial<Record<Category, string>> = { conv: "Convolution", pool: "Pooling", dense: "Linear" };
  const colored = (steps: number[], main: Category) => steps.map((i) => ({ step: run.steps[i], main }));
  const used = drawn.flatMap((u) => [...colored(u.body, mainOf(u.body)), ...(u.shortcut.length ? colored(u.shortcut, mainOf(u.shortcut)) : []), ...colored(u.after, "conv")]);
  const uses = (test: (d: { step: Step; main: Category }) => boolean) => [...new Set(used.filter(test).map((d) => called(d.step)))].join(", ");
  const keys = new Map<string, Key>();
  const mains = [...new Set(used.filter((d) => d.step.node.category === "act").map((d) => d.main))];
  for (const { step, main } of used) {
    const { category } = step.node;
    if (category === "act") {
      const color = activationTones(main);
      const text = uses((d) => d.step.node.category === "act" && d.main === main);
      keys.set(`act ${main}`, { text: main === mains[0] ? text : `${text} after ${(NAMES[main] ?? "norm").toLowerCase()}`, draw: swatch(color.front, color.edge) });
    } else keys.set(category, { text: NAMES[category] ?? capital(uses((d) => d.step.node.category === category)), draw: swatch(tones(category).front, tones(category).edge) });
  }
  if (all.some((u) => u.add !== undefined)) keys.set("add", { text: "Adds the skip back", draw: (x, y) => plus(x + 3.5, y - 2.5, 3.5) });
  const shown = legend([...keys.values()], MARGIN, lines.at(-1)!.top + ROWS.length * LINE + 6, WIDTH - 2 * MARGIN);

  // ── What the drawing can't say ──
  const strided = (steps: number[]) => steps.map((i) => run.steps[i]).find((s) => s.node.category === "conv" && (args(s)("stride") ?? 1) !== 1);
  const turned = all.filter((u) => u.shortcut.length && strided(u.body));
  const halved = [...placed.rows.map((r) => r[1] ?? ""), ...all.filter((u) => u.shortcut.length).map(sideText)].some((text) => text.endsWith(", /2"));
  // "The first block of layer2 does this": only where it's the first, and its skip is one convolution that does it too.
  const matched = turned.filter((u) => strided(u.shortcut)).map((u) => across(args(strided(u.shortcut)!)("kernel_size")));
  const first = turned.every((u) => columns.some((c) => c.units[0]?.id === u.id && c.name === holder(u.id)));
  const most = Math.max(...drawn.map((u) => u.like.length));
  const facts = [
    blockText(all.filter((u) => u.block)),
    most > 1 && `×${most} means ${most} like that in a row, each with its own weights.`,
    halved && "/2 is a stride of 2, which halves height and width.",
    halved && first && turned.length > 0 && matched.length === turned.length && new Set(matched).size === 1 &&
      `The first block of ${inWords(turned.map((u) => holder(u.id)))} does this, so its skip needs a ${matched[0]} convolution to match.`,
    `A slab's height and depth follow the square root of its output's height and width, and its thickness the cube root of its channels${all.some((u) => u.shortcut.length) ? "; slabs on skips aren't to scale" : ""}.`,
    hidden.length > 0 && `Not drawn: ${[...new Set(hidden.map((i) => called(run.steps[i])))].join(", ")}.`,
    model.inputs[0].shape!.some((v) => v.src === "inferred") && `The input size is assumed, from ${model.inputs[0].basis.split("; ").at(-1)!.split(" on line")[0]} in the code.`,
  ].filter(Boolean);
  const notes = paragraph(facts.join(" "), MARGIN, shown.bottom + 12, WIDTH - 2 * MARGIN);
  around.push(...shown.marks, ...notes.marks);

  /** What's in the blocks. Most have the same layers; one or two that don't are named. */
  function blockText(blocks: Unit[]): string {
    if (!blocks.length) return "";
    const inside = (unit: Unit) => inWords(unit.body.map((i) => stepText(run.steps[i])));
    const kinds = new Map<string, Unit[]>();
    for (const b of blocks) kinds.set(inside(b), [...(kinds.get(inside(b)) ?? []), b]);
    const [[usual], ...others] = [...kinds].sort((a, b) => b[1].length - a[1].length);
    const skips = blocks.filter((b) => b.add !== undefined);
    const ends = new Set(skips.map((b) => b.after.map((i) => called(run.steps[i])).join()));
    if (others.length > 2 || ends.size > 1) return skips.length === blocks.length ? "Each block adds its input back through a skip." : cant("blocks this different from each other");
    const [end] = ends;
    const back = (which: string) => `adds its input back through ${which} skip${end ? ` and ends with ${end}` : ""}.`;
    /** The columns they fill, or their own names. */
    const named = (which: Unit[]) => {
      const names = columns.flatMap(({ name, units: on }) => {
        const mine = on.flatMap((u) => u.like).filter((u) => which.some((w) => w.id === u.id));
        return mine.length === on.flatMap((u) => u.like).length ? [name] : mine.map((u) => u.id);
      });
      return `${inWords(names.filter(Boolean))} ${which.length > 1 ? "run" : "runs"}`;
    };
    if (skips.length === blocks.length && !others.length) return `Each block runs ${usual}, then ${back("a")}`;
    const runs = others.length ? [`Most blocks run ${usual}`, ...others.map(([what, which]) => `${named(which)} ${what}`)].join("; ") : `Each block runs ${usual}`;
    return `${runs}.${skips.length === blocks.length ? ` Each then ${back("a")}` : skips.length ? ` One with an arc then ${back("that")}` : ""}`;
  }

  return {
    title: [name, how].filter(Boolean).join(" "),
    about: `${all.length} parts from left to right, ${exact(run.total)} parameters. ${facts.join(" ")}`,
    height: Math.ceil(notes.bottom + MARGIN),
    items,
    wires,
    around,
  };
}
