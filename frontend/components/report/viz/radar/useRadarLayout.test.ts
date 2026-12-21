import { describe, expect, it } from "vitest";
import { rankRadarModules } from "./useRadarLayout";
import type { RadarModule } from "./types";

function module(path: string, cc: number, is_hotspot = cc >= 50): RadarModule {
  return { id: path, path, name: path, cc, is_hotspot, tier: 0, role: "other", role_label: "", loc: 0, functions: 0, density: 0, inbound: [], outbound: [], symbols: [], theta: 0, dist: 0, x: 0, y: 0 };
}

describe("Workbench hotspot ledger", () => {
  it("ranks flagged modules by complexity and path without mutating the payload", () => {
    const input = [module("z.ts", 55), module("b.ts", 70), module("a.ts", 70), module("normal.ts", 49)];
    const result = rankRadarModules(input);
    expect(result.hotspots.map(m => m.path)).toEqual(["a.ts", "b.ts", "z.ts"]);
    expect(result.ranked).toEqual(result.hotspots);
    expect(input[0].path).toBe("z.ts");
  });
  it("ranks ordinary modules when there are no hotspots", () => {
    const result = rankRadarModules([module("a.ts", 5), module("b.ts", 20)]);
    expect(result.hotspots).toEqual([]);
    expect(result.ranked.map(m => m.path)).toEqual(["b.ts", "a.ts"]);
  });
  it("handles an empty dataset", () => {
    expect(rankRadarModules([])).toEqual({ hotspots: [], ranked: [] });
  });
});
