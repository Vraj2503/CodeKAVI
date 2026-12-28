/**
 * Checks what we worked out against what PyTorch reports for the same model.
 *
 * PyTorch's side comes from backend/rune/nn/bench/pytorch_answers.py. Totals
 * alone aren't enough: a network with every residual link missing still has
 * the right number of parameters.
 */
import type { Evaluation } from "./engine";
import type { NNModel } from "./ir";
import { plain } from "./layers";

/** From, output, to, input: the ends index `ops`, or read "in:0" / "out:0". */
type AnswerLink = [number | string, number, number | string, number];

export interface Answers {
  torch: string;
  inputs: number[][];
  total: number;
  tensors: Record<string, number[]>;
  ties: string[][];
  /** For each module, each time it runs, the shape of each thing it returns. */
  outputs: Record<string, number[][][]>;
  attrs: Record<string, Record<string, unknown>>;
  ops: [module: string, op: string, shapes: number[][]][];
  links: AnswerLink[];
  weights: [tensor: string, op: number][];
  residual: AnswerLink[];
  /** The released weights, whose names and shapes PyTorch's were checked against. */
  published: { weights: string; tensors: number; total: number };
  /** Released models of the same code with other settings. */
  larger?: Record<string, { settings: Record<string, number>; total: number }>;
}

/**
 * Input sizes the code doesn't give, taken from the run PyTorch's answers are
 * for: what someone using the figure would be asked to fill in.
 */
export function missingInputs(model: NNModel, answers: Answers): Record<string, number> {
  const given: Record<string, number> = {};
  model.inputs.forEach((spec, k) =>
    spec.shape?.forEach((size, i) => {
      const { expr } = size;
      if (size.src === "unknown" && expr && typeof expr === "object" && "sym" in expr) given[expr.sym] = answers.inputs[k][i];
    }),
  );
  return given;
}

export interface Check {
  what: string;
  expected: number;
  matched: number;
  /** What's missing, extra or different, in words. */
  problems: string[];
}

/** One name for a step, whichever way it was written: PyTorch files F.interpolate under its method, for one. */
const kind = (op: string) =>
  plain(op)
    .replace(/^splitwithsizes$/, "split")
    .replace(/^(batchnorm|instancenorm)[123]d$/, "$1")
    .replace(/^upsample(nearest|bilinear|bicubic|linear|trilinear)\w*$/, "interpolate");

/** Names steps by module, operation and turn: "layer1.0 › relu (2)". */
function namer(ops: { module: string; op: string }[]) {
  const seen = new Map<string, number>();
  const names = ops.map(({ module, op }) => {
    const name = `${module || "model"} › ${kind(op)}`;
    const turn = (seen.get(name) ?? 0) + 1;
    seen.set(name, turn);
    return turn > 1 ? `${name} (${turn})` : name;
  });
  return (end: number | string) => (typeof end === "number" ? names[end] : String(end));
}

/** These run several operations inside, so which input is which isn't comparable. */
const MANY_INSIDE = /multiheadattention|lstm|gru|rnn/;

function linkText(name: (end: number | string) => string, [from, output, to, input]: AnswerLink) {
  const [source, target] = [name(from), name(to)];
  const port = MANY_INSIDE.test(target) || input === 0 ? "" : `, input ${input + 1}`;
  return `${source}${output ? ` [${output}]` : ""} → ${target}${port}`;
}

function check(what: string, ours: Map<string, string>, theirs: Map<string, string>): Check {
  const problems: string[] = [];
  let matched = 0;
  for (const [key, value] of theirs) {
    const found = ours.get(key);
    if (found === value) matched++;
    else problems.push(found === undefined ? `missing: ${key}` : `${key}: ${found}, but PyTorch has ${value}`);
  }
  for (const key of ours.keys()) if (!theirs.has(key)) problems.push(`not in PyTorch: ${key}`);
  return { what, expected: theirs.size, matched, problems };
}

const each = <T>(items: Iterable<T>, entry: (item: T) => [string, string]) =>
  new Map([...items].map(entry));

export function compare(found: Evaluation, answers: Answers): Check[] {
  const ourName = namer(found.steps);
  const theirName = namer(answers.ops.map(([module, op]) => ({ module, op })));
  const ourLinks = found.links.map((l): [AnswerLink, boolean] => [[l.from, l.output, l.to, l.input], l.residual]);
  const shared = (tensor: string) => answers.ties.find((names) => names.includes(tensor))?.[0] ?? tensor;
  const text = (value: unknown) => JSON.stringify(value);

  const total: Check = {
    what: "total parameters",
    expected: answers.total,
    matched: found.total,
    problems:
      found.total === answers.total && !found.unknown.length
        ? []
        : [`${found.total.toLocaleString("en-US")} with ${found.unknown.length} unknown, but PyTorch has ${answers.total.toLocaleString("en-US")}`],
  };
  return [
    check(
      "parameter names and shapes",
      each(found.parameters, ([name, shape]) => [name, text(shape)]),
      each(Object.entries(answers.tensors), ([name, shape]) => [name, text(shape)]),
    ),
    total,
    check(
      "module output shapes",
      each(found.outputs, ([name, calls]) => [name || "model", text(calls)]),
      each(Object.entries(answers.outputs), ([name, calls]) => [name || "model", text(calls)]),
    ),
    check(
      "steps and their shapes",
      each(found.steps.entries(), ([i, s]) => [ourName(i), text(s.outputs)]),
      each(answers.ops.entries(), ([i, [, , shapes]]) => [theirName(i), text(shapes)]),
    ),
    check(
      "links",
      each(ourLinks, ([l]) => [linkText(ourName, l), ""]),
      each(answers.links, (l) => [linkText(theirName, l), ""]),
    ),
    check(
      "residual links",
      each(ourLinks.filter(([, residual]) => residual), ([l]) => [linkText(ourName, l), ""]),
      each(answers.residual, (l) => [linkText(theirName, l), ""]),
    ),
    check(
      "which step uses which parameter",
      each(found.weights, ([name, step]) => [`${shared(name)} → ${ourName(step)}`, ""]),
      each(answers.weights, ([name, step]) => [`${shared(name)} → ${theirName(step)}`, ""]),
    ),
  ];
}
