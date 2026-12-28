/**
 * The figure for a model, or an error saying why there isn't one.
 *
 * The app shows a figure only for a model that was read in full and can be
 * drawn in full. Everything else keeps the older view.
 */
import { evaluate } from "./engine";
import type { NNModel } from "./ir";
import type { Scene } from "./scene";
import { moduleGraph } from "./views/graph";
import { slabs } from "./views/slabs";

export async function figure(model: NNModel): Promise<Scene> {
  if (model.gaps.length) throw new Error(`It wasn't read in full: ${model.gaps[0]}`);
  const run = evaluate(model);
  const step = run.steps.find((s) => !s.outputs.length || s.outputs.some((shape) => !shape || shape.includes(null)));
  const missing = run.unknown[0] ?? (step && `${step.module || "the model"} › ${step.op}`);
  if (missing !== undefined) throw new Error(`The code doesn't say how big ${missing || "the model"} is`);
  return model.family.value === "transformer" ? moduleGraph(model) : slabs(model);
}
