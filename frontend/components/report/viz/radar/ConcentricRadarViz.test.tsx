import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { ConcentricRadarViz } from "./ConcentricRadarViz";
import type { RadarData, RadarModule } from "./types";

function module(path: string, cc: number): RadarModule {
  return { id: path, path, name: path, cc, is_hotspot: cc >= 50, tier: 0, role: "other", role_label: "", loc: 50, functions: 1, density: 0, inbound: [], outbound: [], symbols: [], theta: 0, dist: 0, x: 0, y: 0 };
}
const data: RadarData = { tiers: [], modules: [module("low.ts", 4), module("hot.ts", 64)], edges: [], stats: { total_modules: 2, avg_cc: 34, hotspot_count: 1, tier_counts: [2] } };

beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe("Workbench radar", () => {
  it("opens and closes the selected hotspot's details and keeps the chart available", () => {
    const { container } = render(<ConcentricRadarViz data={data} workbench />);
    expect(screen.getByRole("heading", { name: "1 hotspot" })).toBeTruthy();
    const ledger = container.querySelector(".wb-ledger") as HTMLElement;
    fireEvent.click(within(ledger).getByRole("button", { name: /hot.ts/ }));
    expect(screen.getByRole("button", { name: "Close module details" })).toBeTruthy();
    expect(screen.getByRole("group", { name: "Concentric Radar & Complexity Hull" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close module details" }));
    expect(container.querySelector(".wb-ledger")).toBeTruthy();
  });
  it("pages through ranked modules without growing the ledger", () => {
    const modules = Array.from({ length: 5 }, (_, index) => module("hot-" + index, 60 + index));
    const { container } = render(<ConcentricRadarViz data={{ ...data, modules }} workbench />);
    const ledger = within(container.querySelector(".wb-ledger") as HTMLElement);
    expect(ledger.getByRole("button", { name: /hot-4/ })).toBeTruthy();
    fireEvent.click(ledger.getByRole("button", { name: "Next modules" }));
    expect(ledger.queryByRole("button", { name: /hot-4/ })).toBeNull();
    expect(ledger.getByRole("button", { name: /hot-0/ })).toBeTruthy();
    fireEvent.click(ledger.getByRole("button", { name: "Previous modules" }));
    expect(ledger.getByRole("button", { name: /hot-4/ })).toBeTruthy();
  });
  it("updates independent color, size and search controls", () => {
    render(<ConcentricRadarViz data={data} workbench />);
    fireEvent.click(screen.getByRole("button", { name: "Tier" }));
    expect(screen.getByRole("button", { name: "Tier" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "LOC" }));
    expect(screen.getByRole("button", { name: "LOC" }).getAttribute("aria-pressed")).toBe("true");
    fireEvent.change(screen.getByRole("textbox", { name: "Search modules" }), { target: { value: "hot" } });
    expect(screen.getByText("1 / 2")).toBeTruthy();
  });
});
