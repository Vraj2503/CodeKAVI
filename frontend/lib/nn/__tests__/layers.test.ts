// @vitest-environment node
import { describe, expect, it } from "vitest";
import cases from "../__fixtures__/pytorch/layers.json";
import { outputs, parameters, type Args, type Shape } from "../layers";

/** Settings PyTorch was given at random, and what it did: see backend/rune/nn/bench/pytorch_answers.py. */
interface Case {
  op: string;
  args: Args;
  in: number[][];
  out: number[][];
  params: Record<string, number[]>;
}

const byOp = Map.groupBy(cases as unknown as Case[], (c) => c.op);

describe("layer rules match PyTorch", () => {
  it.each([...byOp.keys()])("%s", (op) => {
    for (const c of byOp.get(op)!) {
      const about = JSON.stringify({ args: c.args, in: c.in });
      const out = outputs(op, op === "Softmax" ? "act" : "", c.in as Shape[], c.args);
      expect(out, about).toEqual(c.out);
      // A function has no parameters, and no rule for them.
      if (/^[A-Z]/.test(op)) {
        expect(parameters(op, op === "Softmax" ? "act" : "reshape", c.args), about).toEqual(c.params);
      }
    }
  });

  it("leaves a layer it doesn't know as unknown", () => {
    expect(outputs("SparseMoE", "unknown", [[1, 8]], {})).toEqual([null]);
    expect(parameters("SparseMoE", "unknown", {})).toBeNull();
  });

  it("keeps a size it isn't given as unknown, and works out the rest", () => {
    expect(outputs("Conv2d", "conv", [[1, 3, null, 32]], { in_channels: 3, out_channels: 8, kernel_size: 3 })).toEqual([[1, 8, null, 30]]);
  });
});
