/**
 * Works a record out: every tensor's size, every parameter, and every step in
 * order. Repeated blocks are spelled out, so the result lists what PyTorch
 * would, by the same names.
 *
 * `settings` replaces any of the record's settings, by name:
 * `evaluate(model, { "config.vocab_size": 50257 })`.
 */
import { outputs, parameters, plain, type Dim, type Shape } from "./layers";
import type { Edge, Expr, NNModel, Node, Val } from "./ir";

/** A layer or function running once. */
export interface Step {
  /** The module it belongs to: itself for a layer, the one whose forward calls it for a function. */
  module: string;
  op: string;
  node: Node;
  /** Its arguments, worked out: undefined when unknown, null when the code says None. */
  args: Record<string, unknown>;
  outputs: Shape[];
}

/** A tensor handed from one step to another. `from` and `to` index `steps`, or read "in:0" / "out:0". */
export interface Link {
  from: number | string;
  output: number;
  to: number | string;
  input: number;
  residual: boolean;
}

export interface Evaluation {
  /** Every parameter, as `named_parameters()` lists them: a shared one once, under its first name. */
  parameters: Map<string, Shape>;
  /** How many numbers those hold, leaving out any whose size isn't known. */
  total: number;
  /** Parameters whose size isn't known, layers whose parameters aren't, and stacks whose height isn't. */
  unknown: string[];
  steps: Step[];
  links: Link[];
  /** Parameters and buffers a step uses: [name, step]. */
  weights: [string, number][];
  /** What each module gives, each time it runs. */
  outputs: Map<string, Shape[][]>;
  /** Each part that runs, by its full name, and its place in the record. */
  parts: Map<string, Node>;
  /** What goes in. */
  inputs: Shape[];
}

interface Tensor {
  shape: Shape;
  from: number | string;
  port: number;
  /** Set on its way along a residual link, wherever that leads, so a wrong mark shows up. */
  residual?: boolean;
}

const MATH: Record<string, (...n: number[]) => number> = {
  "+": (...n) => n.reduce((a, b) => a + b),
  "-": (a, b) => a - b,
  "*": (...n) => n.reduce((a, b) => a * b),
  "/": (a, b) => a / b,
  "//": (a, b) => Math.floor(a / b),
  "%": (a, b) => a - b * Math.floor(a / b), // Python's: the sign of b
  "**": (a, b) => a ** b,
  neg: (a) => -a,
  min: Math.min,
  max: Math.max,
  int: Math.trunc,
  ceil: Math.ceil,
  floor: Math.floor,
};

const base = (end: string) => end.split("#")[0];

export function evaluate(
  model: NNModel,
  settings: Record<string, number> = {},
): Evaluation {
  /** Sizes by tensor name, for formulas that read `x.size(1)`. */
  const sizes = new Map<string, Shape>();
  const steps: Step[] = [];
  const links: Link[] = [];
  const weights: [string, number][] = [];
  const given = new Map<string, Shape[][]>();
  const parts = new Map<string, Node>();

  const work = (expr: Expr | undefined): unknown => {
    if (expr === null || typeof expr !== "object") return expr;
    if ("sym" in expr) {
      const symbol = model.symbols[expr.sym]?.value;
      return settings[expr.sym] ?? (symbol && value(symbol));
    }
    if ("dim" in expr) return sizes.get(expr.dim[0])?.at(expr.dim[1]) ?? null;
    if ("dims" in expr) return null; // only means something inside a list
    const args = expr.args.map(work);
    return args.every((a) => typeof a === "number")
      ? MATH[expr.op](...(args as number[]))
      : null;
  };

  function value(val: Val): unknown {
    if (Array.isArray(val.expr)) {
      return val.expr.flatMap((e, i) => {
        if (e !== null && typeof e === "object" && "dims" in e) {
          const [tensor, start, stop] = e.dims;
          return sizes.get(tensor)?.slice(start, stop ?? undefined) ?? [null];
        }
        return [work(e) ?? (Array.isArray(val.v) ? val.v[i] : null) ?? null];
      });
    }
    // An unknown is `undefined`, a None in the code is `null`.
    return work(val.expr) ?? val.v ?? (val.src === "unknown" ? undefined : null);
  }
  const values = (args: Record<string, Val> = {}) =>
    Object.fromEntries(Object.entries(args).map(([k, v]) => [k, value(v)]));
  const size = (val: Val): Dim => {
    const v = value(val);
    return typeof v === "number" ? v : null;
  };

  /** The shape of a layer's own parameter, used somewhere else: "emb.weight". */
  function ownShape(name: string): Shape {
    const layer = Object.keys(model.nodes).findLast((id) => name.startsWith(`${id}.`) && model.nodes[id].kind === "layer");
    if (!layer) return null;
    const { op, category, args } = model.nodes[layer];
    return parameters(op ?? "", category, values(args))?.[name.slice(layer.length + 1)] ?? null;
  }

  /** The names of the parts a node stands for: itself, or each one of a repeat. */
  function copies(id: string, as: string): string[] {
    const repeat = model.nodes[id].repeat;
    if (!repeat) return [as];
    const count = size(repeat.count) ?? 1;
    const holder = as.slice(0, as.length - repeat.names[0].length);
    const first = Number(repeat.names[0]);
    return Array.from({ length: count }, (_, i) => holder + (repeat.names[i] ?? first + i));
  }

  function step(node: Node, module: string, inputs: Tensor[], holder = node): Tensor[] {
    const op = node.op ?? "unknown";
    const index = steps.length;
    const args = values(node.args);
    const shapes = outputs(op, node.category, inputs.map((t) => t.shape), args);
    // A slice that takes everything isn't a step in PyTorch either.
    if (op === "slice" && shapes[0]?.every((d, i) => d !== null && d === inputs[0].shape![i])) return inputs;
    steps.push({ module, op, node, args, outputs: shapes });
    let port = 0;
    for (const t of inputs) {
      if (t.port < 0) weights.push([String(t.from), index]);
      else links.push({ from: t.from, output: t.port, to: index, input: port++, residual: t.residual ?? false });
    }
    // A layer uses its own parameters, and so does a class that extends one when it calls super().forward().
    if (node.kind === "layer" || (holder.op && plain(holder.op) === plain(op) && inputs.every((t) => t.port >= 0))) {
      for (const name of Object.keys(parameters(op, node.category, args) ?? {})) {
        weights.push([`${module}.${name}`, index]);
      }
    }
    return shapes.map((shape, k) => ({ shape, from: index, port: k }));
  }

  /** Runs one part. `id` is its place in the record, `as` the name it goes by: they differ inside a repeat. */
  function run(id: string, as: string, inputs: Tensor[]): Tensor[] {
    const node = model.nodes[id];
    parts.set(as, node);
    let result: Tensor[];
    if (node.kind === "layer") {
      // Identity isn't a step: PyTorch hands the tensor straight on.
      result = node.op === "Identity" ? inputs.slice(0, 1) : step(node, as, inputs);
    } else {
      result = node.flow ? forward(id, as, node.flow, inputs) : [{ shape: null, from: "unknown", port: 0 }];
    }
    given.set(as, [...(given.get(as) ?? []), result.map((t) => t.shape)]);
    return result;
  }

  function forward(id: string, as: string, flow: Edge[], inputs: Tensor[]): Tensor[] {
    const rename = (inner: string) => as + inner.slice(id.length);
    const made = new Map<string, Tensor[]>();
    const keep = (end: string, tensors: Tensor[]) => {
      made.set(end, tensors);
      tensors.forEach((t, k) => sizes.set(k ? `${end}:${k}` : end, t.shape));
    };
    inputs.forEach((t, k) => {
      made.set(`@in:${k}`, [t]);
      sizes.set(`${id}@in:${k}`, t.shape);
    });

    const source = (e: Edge): Tensor => {
      const ready = made.get(e.src);
      const port = e.src_port ?? 0;
      if (ready) return ready[port] ?? { ...ready[0], shape: null, port };
      const node = model.nodes[e.src];
      if (node?.kind === "op") {
        // A tensor forward makes for itself, such as positions: a step nothing feeds.
        keep(e.src, step(node, as, []));
        return made.get(e.src)![0];
      }
      return { shape: node ? (node.shape?.map(size) ?? null) : ownShape(e.src), from: rename(e.src), port: -1 };
    };

    const results: Tensor[] = [];
    for (let i = 0; i < flow.length; ) {
      const end = flow[i].dst;
      let tensors: Tensor[] = [];
      for (; i < flow.length && flow[i].dst === end; i++) {
        const tensor = source(flow[i]);
        tensors.push(flow[i].residual ? { ...tensor, residual: true } : tensor);
      }
      if (end.startsWith("@out")) {
        results.push(...tensors);
        continue;
      }
      const dst = base(end);
      const node = model.nodes[dst];
      if (node.kind === "op") {
        keep(end, step(node, as, tensors, model.nodes[id]));
        continue;
      }
      const names = copies(dst, rename(dst));
      for (const name of names) {
        tensors = [...run(dst, name, tensors), ...(names.length > 1 ? tensors.slice(1) : [])];
      }
      keep(end, tensors);
    }
    return results;
  }

  const inputs = model.inputs.map((spec, k): Tensor => ({
    shape: spec.shape?.map(size) ?? null,
    from: `in:${k}`,
    port: 0,
  }));
  run("", "", inputs).forEach((t, k) => {
    links.push({ from: t.from, output: t.port, to: `out:${k}`, input: 0, residual: false });
  });

  // Parameters in PyTorch's order: a module's own, then its children's.
  const found = new Map<string, Shape>();
  const unknown: string[] = [];
  const collect = (id: string, as: string) => {
    const node = model.nodes[id];
    if (node.op && (node.kind === "layer" || (node.kind === "module" && node.args))) {
      const own = parameters(node.op, node.category, values(node.args));
      if (!own) unknown.push(as);
      for (const [name, shape] of Object.entries(own ?? {})) found.set(`${as}.${name}`, shape);
    }
    const children = node.children ?? [];
    for (const child of children) {
      const { kind, shape } = model.nodes[child];
      if (kind === "param") found.set(as + child.slice(id.length), shape?.map(size) ?? null);
    }
    for (const child of children) {
      const { kind, repeat } = model.nodes[child];
      if (kind !== "module" && kind !== "layer") continue;
      if (repeat && size(repeat.count) === null) unknown.push(as + child.slice(id.length));
      for (const name of copies(child, as + child.slice(id.length))) collect(child, name);
    }
  };
  collect("", "");
  for (const names of model.ties) {
    const order = [...found.keys()].filter((name) => names.includes(name));
    order.slice(1).forEach((name) => found.delete(name));
  }

  let total = 0;
  for (const [name, shape] of found) {
    const count = shape?.reduce<Dim>((n, d) => (n === null || d === null ? null : n * d), 1) ?? null;
    if (count === null) unknown.push(name);
    else total += count;
  }
  return { parameters: found, total, unknown, steps, links, weights, outputs: given, parts, inputs: inputs.map((t) => t.shape) };
}
