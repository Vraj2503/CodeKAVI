// @vitest-environment node
import { describe, expect, it } from "vitest";
import nanogpt from "../__fixtures__/bench/nanogpt.json";
import patterns from "../__fixtures__/bench/patterns.json";
import resnet18 from "../__fixtures__/bench/resnet18.json";
import nanogptAnswers from "../__fixtures__/pytorch/nanogpt.json";
import patternAnswers from "../__fixtures__/pytorch/patterns.json";
import resnet18Answers from "../__fixtures__/pytorch/resnet18.json";
import { compare, missingInputs, type Answers } from "../compare";
import { evaluate } from "../engine";
import type { NNModel } from "../ir";

const models = {
  nanoGPT: [nanogpt, nanogptAnswers],
  "ResNet-18": [resnet18, resnet18Answers],
} as unknown as Record<string, [NNModel, Answers]>;

/** What must match, as PyTorch counts it. */
const EXPECTED = {
  nanoGPT: { tensors: 148, total: 124_475_904, residual: 24, links: 309, steps: 260, modules: 150 },
  "ResNet-18": { tensors: 62, total: 11_689_512, residual: 8, links: 78, steps: 69, modules: 68 },
};

describe.each(Object.keys(EXPECTED) as (keyof typeof EXPECTED)[])("%s, read from its source", (name) => {
  const [model, answers] = models[name];
  const checks = Object.fromEntries(compare(evaluate(model), answers).map((c) => [c.what, c]));

  it("matches PyTorch in every name, shape and link", () => {
    expect(Object.values(checks).flatMap((c) => c.problems)).toEqual([]);
  });

  it("was compared in full", () => {
    const want = EXPECTED[name];
    expect(checks["parameter names and shapes"].matched).toBe(want.tensors);
    expect(checks["total parameters"].matched).toBe(want.total);
    expect(checks["module output shapes"].matched).toBe(want.modules);
    expect(checks["steps and their shapes"].matched).toBe(want.steps);
    expect(checks["links"].matched).toBe(want.links);
    expect(checks["residual links"].matched).toBe(want.residual);
  });
});

/** Small models in backend/rune/nn/bench/fixtures/patterns.py.txt, each written a different way. */
describe("common ways of writing a model", () => {
  const answers = patternAnswers as unknown as Record<string, Answers>;
  const records = patterns as unknown as Record<string, NNModel>;

  it.each(Object.keys(answers))("%s", (name) => {
    const model = records[name];
    const problems = compare(evaluate(model, missingInputs(model, answers[name])), answers[name]).flatMap((c) => c.problems);
    expect(problems).toEqual([]);
  });
});

it("leaves a length the code doesn't give unknown, and the parameters exact", () => {
  const model = (patterns as unknown as Record<string, NNModel>).less_common;
  const run = evaluate(model);
  expect(run.outputs.get("emb")).toEqual([[[1, null, 16]]]);
  expect(run.unknown).toEqual([]);
  expect(run.total).toBe((patternAnswers as unknown as Record<string, Answers>).less_common.total);
});

describe("nanoGPT with other settings", () => {
  const [model, answers] = models.nanoGPT;

  it("has GPT-2's published size with GPT-2's vocabulary", () => {
    const gpt2 = evaluate(model, { "config.vocab_size": 50257 });
    expect(gpt2.total).toBe(124_439_808);
    expect(gpt2.total).toBe(answers.published.total);
    expect(gpt2.parameters.get("transformer.wte.weight")).toEqual([50257, 768]);
  });

  it.each(Object.entries(answers.larger!))("has the published size of %s", (_, { settings, total }) => {
    const larger = evaluate(model, settings);
    expect(larger.total).toBe(total);
    expect(larger.unknown).toEqual([]);
    expect(larger.links.filter((l) => l.residual)).toHaveLength(2 * settings["config.n_layer"]);
  });
});

/** A copy of the record with one thing broken, and what the comparison then says. */
function broken(name: keyof typeof models, change: (nodes: NNModel["nodes"]) => void) {
  const [model, answers] = models[name];
  const copy = structuredClone(model);
  change(copy.nodes);
  const checks = compare(evaluate(copy), answers);
  return {
    failing: checks.filter((c) => c.problems.length).map((c) => c.what),
    problems: checks.flatMap((c) => c.problems),
  };
}

describe("the comparison fails on a wrong record", () => {
  it("notices a missing residual link, which the total can't", () => {
    const { failing, problems } = broken("ResNet-18", (nodes) => {
      const block = nodes["layer2.1"];
      block.flow = block.flow!.filter((e) => !e.residual);
    });
    expect(failing).toEqual(["links", "residual links"]);
    expect(problems).toContain("missing: layer2.0.relu › relu (2) → layer2.1 › add, input 2");
  });

  it("notices two layers swapped, which names, shapes and the total can't", () => {
    const { failing, problems } = broken("nanoGPT", (nodes) => {
      const other: Record<string, string> = { "transformer.h.0.ln_1": "transformer.h.0.ln_2", "transformer.h.0.ln_2": "transformer.h.0.ln_1" };
      for (const e of nodes["transformer.h.0"].flow!) {
        e.src = other[e.src] ?? e.src;
        e.dst = other[e.dst] ?? e.dst;
      }
    });
    expect(failing).toEqual(["links"]);
    expect(problems).toHaveLength(12 * 8);
  });

  it("notices a residual link drawn where there is none", () => {
    const { failing } = broken("ResNet-18", (nodes) => {
      nodes[""].flow![3].residual = true;
      nodes["layer1.0"].flow![1].residual = true;
    });
    expect(failing).toEqual(["residual links"]);
  });
});
