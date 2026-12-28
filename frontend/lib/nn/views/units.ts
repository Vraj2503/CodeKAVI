/**
 * What gets a slab: sorts a network's steps into layers and blocks, checks that
 * they're linked the way slabs can show, and puts them into columns.
 *
 * Everything here refuses what it can't sort truthfully (`cant`), so that the
 * drawing in slabs.ts never has to.
 */
import type { Evaluation, Step } from "../engine";
import type { Category } from "../ir";
import { plain, type Shape } from "../layers";
import { cant } from "../scene";

/** One slab, and what comes with it when it's a residual block. */
export interface Unit {
  id: string;
  /** A part of the repo's own with several layers in it, drawn as one slab. Otherwise it's one layer. */
  block: boolean;
  body: number[];
  shortcut: number[];
  /** Steps on the skip that aren't drawn, such as padding. They're named beside it. */
  quiet: number[];
  add?: number;
  after: number[];
}

/** A unit as it's drawn. `like` are the ones it stands for: itself, and any just like it that follow. */
export interface Drawn extends Unit {
  like: Unit[];
}

/** A column of the table under the slabs. The first one is the input's, and holds nothing. */
export interface Column {
  units: Drawn[];
  name: string;
}

/** What starts a slab. */
export const MAIN: Category[] = ["conv", "pool", "dense"];
/** What a note under the figure can cover: steps that rearrange or scale numbers and hold no weights. */
const QUIET: Category[] = ["dropout", "reshape", "math"];

const where = (step: Step) => step.module || "the model";
/** A layer's name in the code; for a function, where it's called and which one it is. */
const nameOf = (step: Step) => (step.node.kind === "op" ? [step.module, step.op].filter(Boolean).join(".") : step.module);
export const holder = (id: string) => id.split(".").slice(0, -1).join(".");
const lastName = (id: string) => id.split(".").at(-1)!;

// ── In words ───────────────────────────────────────────────────────────

/** A layer's setting. One given for each direction, but the same in both, counts once: (2, 2) is 2. */
export const args = (step: Step) => (key: string) => {
  const v = step.args[key];
  return Array.isArray(v) && new Set(v).size === 1 ? v[0] : v;
};
export const across = (v: unknown) => (Array.isArray(v) ? v.join("×") : `${v}×${v}`);
export const inWords = (parts: string[]) => (parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts.at(-1)}` : parts[0]);
const NUMBERS = ["", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten"];

const WORDS: Record<string, string> = {
  batchnorm: "batch norm", groupnorm: "group norm", layernorm: "layer norm", instancenorm: "instance norm",
  localresponsenorm: "local response norm", relu: "ReLU", relu6: "ReLU6", leakyrelu: "LeakyReLU", prelu: "PReLU",
  elu: "ELU", selu: "SELU", gelu: "GELU", silu: "SiLU", mish: "Mish", hardswish: "Hardswish", sigmoid: "Sigmoid",
  hardsigmoid: "Hardsigmoid", tanh: "Tanh", softmax: "Softmax", logsoftmax: "LogSoftmax",
};
/** What a step is called, whether it's a layer or a function. */
export const called = (step: Step) => WORDS[plain(step.op)] ?? WORDS[plain(step.op).replace(/[123]d$/, "")] ?? step.op;

/** "7×7, /2": a window's size, and its stride when it skips. */
function windowText(step: Step): string {
  const arg = args(step);
  if (arg("kernel_size") == null) cant(`${step.op} in ${where(step)}`);
  const stride = arg("stride") ?? (step.node.category === "pool" ? arg("kernel_size") : 1);
  return `${across(arg("kernel_size"))}${stride === 1 ? "" : `, /${Array.isArray(stride) ? stride.join("×") : stride}`}`;
}

export function layerText(step: Step): string {
  const op = plain(step.op);
  if (op.startsWith("adaptive")) return op.includes("max") ? "maximum" : "average";
  if (step.node.category === "dense") return "linear";
  return step.node.category === "norm" || step.node.category === "act" ? called(step) : windowText(step);
}

/** A step as part of a sentence: "a 3×3 depthwise convolution". */
export function stepText(step: Step): string {
  if (step.node.category === "pool") return `${layerText(step)} pooling`;
  if (step.node.category === "dense") return "a linear layer";
  if (step.node.category !== "conv") return called(step);
  const groups = args(step)("groups") ?? 1;
  const kind = groups === 1 ? "" : groups === args(step)("in_channels") ? "depthwise " : "grouped ";
  return `a ${across(args(step)("kernel_size"))} ${kind}convolution`;
}

// ── Sorting ────────────────────────────────────────────────────────────

/**
 * The parts drawn as one slab each: residual blocks, and any class of the
 * repo's that's used more than once and is a plain run of several layers, as
 * MobileNet's blocks are.
 */
function blocksIn(run: Evaluation): Set<string> {
  const found = new Set<string>();
  const uses = new Map<string, string[]>();
  for (const [id, node] of run.parts) {
    if (node.role === "block") found.add(id);
    if (id && node.kind === "module" && node.cls && node.cls !== node.op) uses.set(node.cls, [...(uses.get(node.cls) ?? []), id]);
  }
  const steps = (id: string) => run.steps.filter((s) => s.module === id || s.module.startsWith(`${id}.`));
  const isPlainRun = (id: string) => !steps(id).some((s) => s.node.category === "merge") && steps(id).filter((s) => MAIN.includes(s.node.category)).length > 1;
  const plainRuns = [...uses.values()].flatMap((ids) => {
    const runs = ids.length > 1 ? ids.filter((id) => !found.has(id) && isPlainRun(id)) : [];
    // One caption has to say what's in them, so they can't all be different.
    return new Set(runs.map((id) => steps(id).filter((s) => !QUIET.includes(s.node.category)).map(stepText).join())).size <= 2 ? runs : [];
  });
  // The innermost ones: a stage made of such blocks isn't one itself.
  for (const id of plainRuns.sort((a, b) => b.split(".").length - a.split(".").length)) {
    if (![...found].some((inner) => inner.startsWith(`${id}.`))) found.add(id);
  }
  return found;
}

/** Sorts the steps into units, and lists those with nothing to draw. */
export function units(run: Evaluation, turns: number[]): { units: Unit[]; hidden: number[] } {
  const found: Unit[] = [];
  const hidden: number[] = [];
  const blocks = blocksIn(run);
  const blockOf = (step: Step) => {
    const path = step.module.split(".");
    for (let n = 1; n <= path.length; n++) {
      const part = path.slice(0, n).join(".");
      if (blocks.has(part)) return part;
    }
    return null;
  };
  run.steps.forEach((step, i) => {
    const { category } = step.node;
    if (QUIET.includes(category)) {
      hidden.push(i);
      return;
    }
    const skip = run.links.some((l) => l.to === i && l.residual);
    if (![...MAIN, "norm", "act"].includes(category) && !(step.op === "add" && skip)) cant(`${step.op} in ${where(step)}`);
    // A slab shows channels, height and width, in that order.
    const dims = step.outputs[0]?.length;
    if ((category === "conv" || category === "pool") && (dims !== 4 || plain(step.op).includes("transpose"))) cant(`${step.op} in ${where(step)}`);
    if (category === "dense" && dims !== 2) cant(`${step.op} in ${where(step)}, on something other than a list of numbers`);
    if (turns[i] && MAIN.includes(category) && category !== "pool") cant(`${where(step)} running twice`);

    const last = found.at(-1);
    const block = blockOf(step);
    if (block !== null) {
      if (last?.id !== block) found.push({ id: block, block: true, body: [], shortcut: [], quiet: [], after: [] });
      const unit = found.at(-1)!;
      if (skip) unit.add = i;
      else if (unit.add === undefined) unit.body.push(i);
      else unit.after.push(i);
    } else if (MAIN.includes(category) || !last || last.block) {
      const id = nameOf(step);
      found.push({ id: turns[i] ? `${id} (${turns[i] + 1})` : id, block: false, body: [i], shortcut: [], quiet: [], after: [] });
    } else last.body.push(i);
  });
  // What feeds the add along its skip, back to where the block begins.
  for (const unit of found) {
    if (unit.add === undefined) continue;
    let from = run.links.find((l) => l.to === unit.add && l.residual)!.from;
    while (typeof from === "number" && (unit.body.includes(from) || (hidden.includes(from) && blockOf(run.steps[from]) === unit.id))) {
      const on: number = from;
      (hidden.includes(on) ? unit.quiet : unit.shortcut).unshift(on);
      unit.body = unit.body.filter((s) => s !== on);
      from = run.links.find((l) => l.to === on)!.from;
    }
    if (!unit.body.length) cant(`what ${unit.id} adds to its input`);
    if (unit.after.length > 1 || unit.after.some((i) => run.steps[i].node.category !== "act")) cant(`what ${unit.id} does after its add`);
  }
  if (!found.length) cant("a model with no layers");
  checkLinks(run, found, hidden);
  return { units: found, hidden };
}

/**
 * Refuses a model whose links aren't the ones the figure draws: each slab fed
 * by the one before it, and around each residual block a skip.
 */
function checkLinks(run: Evaluation, all: Unit[], hidden: number[]) {
  const into = (to: number | string) => run.links.filter((l) => l.to === to).map((l) => l.from);
  /** What feeds a step, looking past those that aren't drawn. */
  const sources = (to: number | string) =>
    into(to).map((from) => {
      while (typeof from === "number" && hidden.includes(from)) {
        const before = into(from);
        if (before.length !== 1) cant(`${run.steps[from].op} in ${where(run.steps[from])}`);
        from = before[0];
      }
      return from;
    });
  const expect = (to: number | string, from: (number | string)[]) => {
    if (sources(to).sort().join() !== from.sort().join()) cant(`what feeds ${typeof to === "number" ? nameOf(run.steps[to]) : "the output"}`);
  };
  const chain = (steps: number[], from: number | string) => {
    for (const step of steps) {
      expect(step, [from]);
      from = step;
    }
    return from;
  };
  let before: number | string = "in:0";
  for (const unit of all) {
    const end = chain(unit.body, before);
    if (unit.add !== undefined) expect(unit.add, [end, chain(unit.shortcut, before)]);
    before = unit.add === undefined ? end : chain(unit.after, unit.add);
  }
  expect("out:0", [before]);
  if (run.inputs.length > 1 || into("out:1").length) cant("more than one input or output");
}

export const shapeOf = (run: Evaluation, unit: Unit): Shape => run.steps[unit.after.at(-1) ?? unit.add ?? unit.body.at(-1)!].outputs[0];

/** Every weight a unit holds. */
export function parametersIn(run: Evaluation, unit: Unit): number {
  // A block holds everything in it. Outside one, a function's module holds other slabs' weights too.
  const layers = unit.body.map((i) => run.steps[i]).filter((s) => s.node.kind === "layer");
  const own = unit.block ? [unit.id] : layers.map((s) => s.module);
  let total = 0;
  for (const [name, shape] of run.parameters) {
    if (own.some((id) => name.startsWith(`${id}.`))) total += shape!.reduce<number>((n, d) => n * d!, 1);
  }
  return total;
}

// ── Columns ────────────────────────────────────────────────────────────

/**
 * Blocks that sit together and give the same size share a column, as a stage
 * of ResNet does. `short` also draws a run of identical units once, and puts a
 * run of layers such as VGG's into one column.
 */
export function columnsOf(run: Evaluation, all: Unit[], short: boolean): Column[] {
  const looks = (unit: Unit) =>
    JSON.stringify([unit.block, unit.add === undefined, ...[unit.body, unit.shortcut, unit.quiet, unit.after].map((steps) => steps.map((i) => [plain(run.steps[i].op), run.steps[i].args, run.steps[i].outputs]))]);
  /** What the units of a column have in common. */
  const kind = (unit: Unit) => JSON.stringify([holder(unit.id), shapeOf(run, unit), unit.block || layerText(run.steps[unit.body[0]])]);
  const columns: Column[] = [{ units: [], name: "" }];
  for (const unit of all) {
    const column = columns.at(-1)!;
    const last = column.units.at(-1);
    if (!last || kind(last) !== kind(unit) || !(short || (unit.block && holder(unit.id)))) columns.push({ units: [{ ...unit, like: [unit] }], name: "" });
    else if (short && looks(last) === looks(unit)) last.like.push(unit);
    else column.units.push({ ...unit, like: [unit] });
  }
  for (const column of columns.slice(1)) {
    const ids = column.units.flatMap((u) => u.like.map((o) => o.id));
    const inside = holder(ids[0]);
    const whole = column.units[0].block && inside && all.filter((u) => holder(u.id) === inside).length === ids.length;
    column.name = whole ? inside : ids.length > 1 ? `${ids[0]}–${lastName(ids.at(-1)!)}` : ids[0];
  }
  return columns;
}

/** "6 blocks", "two 3×3" or "7×7, /2". */
export function columnText(run: Evaluation, { units: held }: Column): string {
  const count = held.reduce((n, u) => n + u.like.length, 0);
  if (held[0].block) return `${count} ${count > 1 ? "blocks" : "block"}`;
  const text = layerText(run.steps[held[0].body[0]]);
  return count > 1 ? `${NUMBERS[count] ?? count} ${text}` : text;
}
