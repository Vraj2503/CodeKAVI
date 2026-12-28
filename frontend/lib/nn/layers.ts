/**
 * What each PyTorch layer and tensor function does to a shape, and which
 * parameters a layer holds.
 *
 * Every rule is checked against PyTorch on random settings
 * (__tests__/layers.test.ts). Something with no rule gives unknown sizes: it is
 * never guessed.
 */

/** One size. `null` is a size that isn't known. */
export type Dim = number | null;
/** A tensor's sizes, or `null` when not even how many it has is known. */
export type Shape = Dim[] | null;
/** A layer's arguments with their values worked out. Missing means PyTorch's default. */
export type Args = Record<string, unknown>;

interface Rule {
  out: (inputs: Shape[], args: Args) => Shape[];
  /** Name and shape of each parameter. Absent for a layer with none. */
  params?: (args: Args) => Record<string, Shape>;
}

const num = (v: unknown): Dim => (typeof v === "number" ? v : null);
/** `kernel_size=3` and `kernel_size=(3, 5)` alike: the value for one axis. */
const at = (v: unknown, i: number): Dim => num(Array.isArray(v) ? v[i] : v);
const all = (parts: Dim[]): parts is number[] => parts.every((p) => p !== null);
const calc = (parts: Dim[], f: (...n: number[]) => number): Dim =>
  all(parts) ? f(...parts) : null;
const product = (parts: Dim[]): Dim =>
  calc(parts, (...n) => n.reduce((a, b) => a * b, 1));
const axis = (dim: unknown, rank: number): number => {
  const d = num(dim) ?? 0;
  return d < 0 ? d + rank : d;
};
const list = (v: unknown): Dim[] => (Array.isArray(v) ? v.map(num) : [num(v)]);
const swap = (x: Dim[], i: number, value: Dim): Dim[] =>
  x.map((d, k) => (k === i ? value : d));

/** NumPy's rule for sizes that don't match: 1 stretches, a missing one is 1. */
function broadcast(shapes: Shape[]): Shape {
  if (shapes.some((s) => s === null)) return null;
  const known = shapes as Dim[][];
  const rank = Math.max(...known.map((s) => s.length));
  return Array.from({ length: rank }, (_, i) => {
    const sizes = known.map((s) => s[i - rank + s.length] ?? (i - rank + s.length < 0 ? 1 : null));
    const wide = sizes.filter((d) => d !== 1);
    return wide.length === 0 ? 1 : wide.every((d) => d === wide[0]) ? wide[0] : null;
  });
}

/** Rules for one input whose shape is known: giving one tensor, or several. */
const one =
  (f: (x: Dim[], args: Args) => Shape) =>
  ([x]: Shape[], args: Args): Shape[] => [x ? f(x, args) : null];
const many =
  (f: (x: Dim[], args: Args) => Shape[]) =>
  ([x]: Shape[], args: Args): Shape[] => (x ? f(x, args) : [null]);

const same: Rule = { out: ([x]) => [x ?? null] };
const spread: Rule = { out: (inputs) => [broadcast(inputs)] };

/** Applies `f` to each of the last `n` sizes: the ones a window slides over. */
const slide = (x: Dim[], n: number, f: (size: Dim, i: number) => Dim): Dim[] =>
  x.map((d, k) => (k < x.length - n ? d : f(d, k - x.length + n)));

function conv(n: number): Rule {
  return {
    out: ([x, weight], a) => {
      if (!x) return [null];
      const moved = slide(x, n, (size, i) => {
        if (a.padding === "same") return size;
        const pad = a.padding === "valid" ? 0 : at(a.padding ?? 0, i);
        const kernel = a.kernel_size === undefined ? (weight?.[i + 2] ?? null) : at(a.kernel_size, i);
        const parts = [size, kernel, at(a.stride ?? 1, i), pad, at(a.dilation ?? 1, i)];
        return calc(parts, (s, k, step, p, d) => Math.floor((s + 2 * p - d * (k - 1) - 1) / step) + 1);
      });
      return [swap(moved, x.length - n - 1, num(a.out_channels) ?? weight?.[0] ?? null)];
    },
    params: (a) => {
      const kernel = Array.from({ length: n }, (_, i) => at(a.kernel_size, i));
      const fed = calc([num(a.in_channels), num(a.groups ?? 1)], (c, g) => c / g);
      return { weight: [num(a.out_channels), fed, ...kernel], ...bias(a, num(a.out_channels)) };
    },
  };
}

function convTranspose(n: number): Rule {
  return {
    out: one((x, a) => {
      const moved = slide(x, n, (size, i) =>
        calc(
          [size, at(a.kernel_size, i), at(a.stride ?? 1, i), at(a.padding ?? 0, i), at(a.dilation ?? 1, i), at(a.output_padding ?? 0, i)],
          (s, k, step, p, d, extra) => (s - 1) * step - 2 * p + d * (k - 1) + extra + 1,
        ),
      );
      return swap(moved, x.length - n - 1, num(a.out_channels));
    }),
    params: (a) => {
      const kernel = Array.from({ length: n }, (_, i) => at(a.kernel_size, i));
      const made = calc([num(a.out_channels), num(a.groups ?? 1)], (c, g) => c / g);
      return { weight: [num(a.in_channels), made, ...kernel], ...bias(a, num(a.out_channels)) };
    },
  };
}

const bias = (a: Args, size: Dim): Record<string, Shape> =>
  a.bias === false ? {} : { bias: [size] };

function pool(n: number): Rule {
  return {
    out: one((x, a) =>
      slide(x, n, (size, i) =>
        calc(
          [size, at(a.kernel_size, i), at(a.stride ?? a.kernel_size, i), at(a.padding ?? 0, i), at(a.dilation ?? 1, i)],
          (s, k, step, p, d) => {
            const room = (s + 2 * p - d * (k - 1) - 1) / step;
            if (!a.ceil_mode) return Math.floor(room) + 1;
            const count = Math.ceil(room) + 1;
            return (count - 1) * step >= s + p ? count - 1 : count; // a window must start inside
          },
        ),
      ),
    ),
  };
}

const adaptive = (n: number): Rule => ({
  out: one((x, a) =>
    slide(x, n, (size, i) => {
      const wanted = Array.isArray(a.output_size) ? a.output_size[i] : a.output_size;
      return wanted === null ? size : num(wanted);
    }),
  ),
});

/** Normalization over channels. `on` is whether it has parameters unless told. */
const channelNorm = (key: string, on: boolean): Rule => ({
  ...same,
  params: (a) =>
    (a.affine ?? on) ? { weight: [num(a[key])], ...bias(a, num(a[key])) } : {},
});

const shapeNorm = (withBias: boolean): Rule => ({
  ...same,
  params: (a) => {
    if (a.elementwise_affine === false) return {};
    const shape = list(a.normalized_shape);
    return { weight: shape, ...(withBias && a.bias !== false ? { bias: shape } : {}) };
  },
});

function recurrent(gates: number): Rule {
  const ways = (a: Args) => (a.bidirectional ? 2 : 1);
  return {
    out: many((x, a) => {
      const hidden = num(a.hidden_size);
      const layers = calc([num(a.num_layers ?? 1)], (n) => n * ways(a));
      const state = [layers, x.length === 3 ? x[a.batch_first ? 0 : 1] : null, hidden];
      const output = swap(x, x.length - 1, calc([hidden], (h) => h * ways(a)));
      return gates === 4 ? [output, state, state] : [output, state];
    }),
    params: (a) => {
      const out: Record<string, Shape> = {};
      const hidden = num(a.hidden_size);
      const wide = calc([hidden], (h) => h * gates);
      for (let layer = 0; layer < (num(a.num_layers ?? 1) ?? 0); layer++) {
        for (const end of a.bidirectional ? ["", "_reverse"] : [""]) {
          const fed = layer === 0 ? num(a.input_size) : calc([hidden], (h) => h * ways(a));
          out[`weight_ih_l${layer}${end}`] = [wide, fed];
          out[`weight_hh_l${layer}${end}`] = [wide, hidden];
          if (a.bias === false) continue;
          out[`bias_ih_l${layer}${end}`] = [wide];
          out[`bias_hh_l${layer}${end}`] = [wide];
        }
      }
      return out;
    },
  };
}

const multiheadAttention: Rule = {
  out: ([q, k], a) => {
    if (a.need_weights === false) return [q ?? null];
    if (!q || !k) return [q ?? null, null];
    const [batch, seq] = a.batch_first ? [0, 1] : [1, 0];
    const extra = (a.add_bias_kv ? 1 : 0) + (a.add_zero_attn ? 1 : 0);
    const scores = q.length === 3 ? [q[batch], q[seq], calc([k[seq]], (n) => n + extra)] : null;
    return [q, scores];
  },
  params: (a) => {
    const size = num(a.embed_dim);
    const [k, v] = [num(a.kdim ?? size), num(a.vdim ?? size)];
    const three = calc([size], (n) => 3 * n);
    const split = k !== size || v !== size;
    const weights: Record<string, Shape> = split
      ? { q_proj_weight: [size, size], k_proj_weight: [size, k], v_proj_weight: [size, v] }
      : { in_proj_weight: [three, size] };
    return {
      ...weights,
      ...(a.bias === false ? {} : { in_proj_bias: [three] }),
      ...(a.add_bias_kv ? { bias_k: [1, 1, size], bias_v: [1, 1, size] } : {}),
      "out_proj.weight": [size, size],
      ...(a.bias === false ? {} : { "out_proj.bias": [size] }),
    };
  },
};

/** Fills in a -1 so the number of values stays the same. */
function fit(x: Dim[], wanted: Dim[]): Dim[] {
  const open = wanted.indexOf(-1);
  if (open < 0) return wanted;
  const rest = product(wanted.filter((_, i) => i !== open));
  return swap(wanted, open, calc([product(x), rest], (n, r) => n / r));
}

/** F.pad's order: the last axis first, a before and an after each. */
const padded = (key: string, n?: number): Rule => ({
  out: one((x, a) => {
    const given = a[key];
    const pads = Array.isArray(given) ? given.map(num) : Array.from({ length: 2 * (n ?? 0) }, () => num(given));
    return x.map((d, i) => {
      const k = 2 * (x.length - 1 - i);
      return k < pads.length ? calc([d, pads[k], pads[k + 1]], (s, l, r) => s + l + r) : d;
    });
  }),
});

const resize: Rule = {
  out: one((x, a) =>
    slide(x, x.length - 2, (size, i) =>
      a.size != null ? at(a.size, i) : calc([size, at(a.scale_factor, i)], (s, f) => Math.floor(s * f)),
    ),
  ),
};

/** mean, sum and the like: the axes named go, or all of them. */
const reduce: Rule = {
  out: one((x, a) => {
    if (a.dim == null) return [];
    const gone = new Set(list(a.dim).map((d) => axis(d, x.length)));
    return a.keepdim ? x.map((d, i) => (gone.has(i) ? 1 : d)) : x.filter((_, i) => !gone.has(i));
  }),
};
/** max and min along an axis give the values and where they were. */
const pick: Rule = {
  out: (inputs, a) => {
    if (inputs.length > 1) return [broadcast(inputs)];
    const out = reduce.out(inputs, a);
    return a.dim == null ? out : [out[0], out[0]];
  },
};

const pieces = (x: Dim[], dim: unknown, sizes: Dim[]): Shape[] =>
  sizes.map((s) => swap(x, axis(dim, x.length), s));
/** `size` at a time along an axis, with what's left over last. */
function evenly(x: Dim[], dim: unknown, size: Dim): Shape[] {
  const whole = x[axis(dim, x.length)];
  if (whole === null || !size) return [swap(x, axis(dim, x.length), null)];
  const count = Math.ceil(whole / size);
  return pieces(x, dim, Array.from({ length: count }, (_, i) => Math.min(size, whole - i * size)));
}

const RULES: Record<string, Rule> = {
  // As functions, these take their weight as a second tensor, and its shape says the rest.
  linear: {
    out: ([x, weight], a) => [x ? swap(x, x.length - 1, num(a.out_features) ?? weight?.[0] ?? null) : null],
    params: (a) => ({ weight: [num(a.out_features), num(a.in_features)], ...bias(a, num(a.out_features)) }),
  },
  embedding: {
    out: ([x, weight], a) => [x ? [...x, num(a.embedding_dim) ?? weight?.[1] ?? null] : null],
    params: (a) => ({ weight: [num(a.num_embeddings), num(a.embedding_dim)] }),
  },
  layernorm: shapeNorm(true),
  rmsnorm: shapeNorm(false),
  groupnorm: channelNorm("num_channels", true),
  prelu: { ...same, params: (a) => ({ weight: [num(a.num_parameters ?? 1)] }) },
  multiheadattention: multiheadAttention,
  lstm: recurrent(4),
  gru: recurrent(3),
  rnn: recurrent(1),
  upsample: resize,
  interpolate: resize,
  pad: padded("pad"),
  pixelshuffle: {
    out: one((x, a) => {
      const [c, h, w] = x.slice(-3);
      const r = num(a.upscale_factor);
      const [less, more] = [(d: Dim) => calc([d, r], (n, k) => n / (k * k)), (d: Dim) => calc([d, r], (n, k) => n * k)];
      return [...x.slice(0, -3), less(c), more(h), more(w)];
    }),
  },
  pixelunshuffle: {
    out: one((x, a) => {
      const [c, h, w] = x.slice(-3);
      const r = num(a.downscale_factor);
      const [more, less] = [(d: Dim) => calc([d, r], (n, k) => n * k * k), (d: Dim) => calc([d, r], (n, k) => n / k)];
      return [...x.slice(0, -3), more(c), less(h), less(w)];
    }),
  },
  flatten: {
    out: one((x, a) => {
      const [from, to] = [axis(a.start_dim ?? 0, x.length), axis(a.end_dim ?? -1, x.length)];
      return [...x.slice(0, from), product(x.slice(from, to + 1)), ...x.slice(to + 1)];
    }),
  },
  unflatten: {
    out: one((x, a) => {
      const i = axis(a.dim, x.length);
      return [...x.slice(0, i), ...fit([x[i]], list(a.unflattened_size ?? a.sizes)), ...x.slice(i + 1)];
    }),
  },
  view: { out: one((x, a) => fit(x, list(a.shape))) },
  reshape: { out: one((x, a) => fit(x, list(a.shape))) },
  transpose: {
    out: one((x, a) => {
      const [i, j] = [axis(a.dim0, x.length), axis(a.dim1, x.length)];
      return swap(swap(x, i, x[j]), j, x[i]);
    }),
  },
  permute: { out: one((x, a) => list(a.dims).map((d) => x[axis(d, x.length)])) },
  unsqueeze: {
    out: one((x, a) => {
      const i = axis(a.dim, x.length + 1);
      return [...x.slice(0, i), 1, ...x.slice(i)];
    }),
  },
  squeeze: {
    out: one((x, a) => {
      const only = a.dim == null ? null : new Set(list(a.dim).map((d) => axis(d, x.length)));
      return x.filter((d, i) => d !== 1 || (only !== null && !only.has(i)));
    }),
  },
  split: {
    out: many((x, a) =>
      Array.isArray(a.split_size_or_sections)
        ? pieces(x, a.dim, a.split_size_or_sections.map(num))
        : evenly(x, a.dim, num(a.split_size_or_sections)),
    ),
  },
  chunk: {
    out: many((x, a) => {
      const size = calc([x[axis(a.dim, x.length)], num(a.chunks)], (n, k) => Math.ceil(n / k));
      return evenly(x, a.dim, size);
    }),
  },
  unbind: {
    out: many((x, a) => {
      const i = axis(a.dim, x.length);
      return Array.from({ length: x[i] ?? 1 }, () => x.filter((_, k) => k !== i));
    }),
  },
  select: { out: one((x, a) => x.filter((_, i) => i !== axis(a.dim, x.length))) },
  slice: {
    out: one((x, a) => {
      const i = axis(a.dim, x.length);
      const bound = (v: unknown, none: number) => (v === undefined ? none : num(v));
      const size = calc([x[i], bound(a.start, 0), bound(a.end, Infinity), bound(a.step, 1)], (n, from, to, step) => {
        const clip = (k: number) => Math.min(Math.max(k < 0 ? k + n : k, 0), n);
        return Math.max(Math.ceil((clip(to) - clip(from)) / step), 0);
      });
      return swap(x, i, size);
    }),
  },
  index: { out: one((x, a) => swap(x, axis(a.dim, x.length), num(a.count))) },
  expand: {
    out: one((x, a) => {
      const wanted = list(a.size);
      return wanted.map((d, i) => (d === -1 ? (x[i - wanted.length + x.length] ?? null) : d));
    }),
  },
  repeat: {
    out: one((x, a) => {
      const times = list(a.repeats);
      return times.map((t, i) => calc([t, i < times.length - x.length ? 1 : x[i - times.length + x.length]], (n, d) => n * d));
    }),
  },
  cat: {
    out: (inputs, a) => {
      const known = inputs.filter((s) => s !== null);
      if (!known.length || known.length < inputs.length) return [null];
      const i = axis(a.dim, known[0].length);
      return [swap(known[0], i, calc(known.map((s) => s[i]), (...n) => n.reduce((p, q) => p + q, 0)))];
    },
  },
  stack: {
    out: ([x, ...rest], a) => {
      if (!x) return [null];
      const i = axis(a.dim, x.length + 1);
      return [[...x.slice(0, i), rest.length + 1, ...x.slice(i)]];
    },
  },
  matmul: {
    out: ([a, b]) => {
      if (!a || !b || a.length < 2 || b.length < 2) return [null];
      const batch = broadcast([a.slice(0, -2), b.slice(0, -2)]);
      return [batch && [...batch, a[a.length - 2], b[b.length - 1]]];
    },
  },
  scaleddotproductattention: {
    out: ([q, , v]) => [q && v ? [...q.slice(0, -1), v[v.length - 1]] : null],
  },
  arange: {
    out: (_, a) => [
      [calc([num(a.start ?? 0), num(a.end), num(a.step ?? 1)], (from, to, step) => Math.max(Math.ceil((to - from) / step), 0))],
    ],
  },
  max: pick,
  min: pick,
  roll: same,
  identity: same,
};
RULES.bmm = RULES.mm = RULES.matmul;
for (const n of [1, 2, 3]) {
  RULES[`conv${n}d`] = conv(n);
  RULES[`convtranspose${n}d`] = convTranspose(n);
  for (const kind of ["max", "avg"]) {
    RULES[`${kind}pool${n}d`] = pool(n);
    RULES[`adaptive${kind}pool${n}d`] = adaptive(n);
  }
  for (const kind of ["zero", "constant", "reflection", "replication", "circular"]) {
    RULES[`${kind}pad${n}d`] = padded("padding", n);
  }
  RULES[`batchnorm${n}d`] = channelNorm("num_features", true);
  RULES[`instancenorm${n}d`] = channelNorm("num_features", false);
}
RULES.batchnorm = RULES.instancenorm = same;
for (const name of ["mean", "sum", "amax", "amin", "std", "var", "norm", "prod"]) RULES[name] = reduce;
for (const name of ["add", "sub", "mul", "div", "pow", "where", "maskedfill", "eq", "ne", "lt", "le", "gt", "ge"]) RULES[name] = spread;
for (const name of ["zeros", "ones", "empty", "rand", "randn", "full"]) {
  RULES[name] = { out: (_, a) => [list(a.size)] };
}
for (const name of ["exp", "log", "sqrt", "rsqrt", "square", "abs", "neg", "sin", "cos", "clamp", "normalize", "flip", "cumsum", "tril", "triu"]) {
  RULES[name] = same;
}

/** One name for a layer and its function: `BatchNorm2d`, `batch_norm` and `relu_` all lose their spelling. */
export const plain = (name: string): string => name.replaceAll("_", "").toLowerCase();

/** The sizes a step gives, from the sizes it's fed. */
export function outputs(op: string, category: string, inputs: Shape[], args: Args): Shape[] {
  const rule = RULES[plain(op)] ?? (category === "act" || category === "dropout" ? same : undefined);
  return rule ? rule.out(inputs, args) : [null];
}

/** A layer's parameters, or `null` when which it has isn't known. */
export function parameters(op: string, category: string, args: Args): Record<string, Shape> | null {
  const rule = RULES[plain(op)];
  if (rule) return rule.params?.(args) ?? {};
  return ["act", "pool", "dropout", "reshape", "math"].includes(category) ? {} : null;
}
