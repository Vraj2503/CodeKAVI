import { describe, expect, it } from "vitest";
import type { View } from "@/lib/tour/view";
import { mapOnPhone } from "./scene";

describe("mapOnPhone", () => {
  it("keeps the map for the walkthroughs and drops the canvas for a street or a stack (spec §6)", () => {
    for (const screen of ["learn", "recall", "changes", "ask", "predict", "stage"] as const) {
      expect(mapOnPhone({ screen, prompt: null })).toBe(true);
    }
    for (const screen of ["street", "stands", "home", "follow", "deck", "done", "answer", "review", "state"] as const) {
      expect(mapOnPhone({ screen, prompt: null })).toBe(false);
    }
    // a predict-the-map prompt is answered on the map
    expect(mapOnPhone({ screen: "learn", prompt: { kind: "map" } as View["prompt"] })).toBe(true);
    // the street's own prompt is answered in the panel
    expect(mapOnPhone({ screen: "street", prompt: { kind: "street" } as View["prompt"] })).toBe(false);
  });
});
