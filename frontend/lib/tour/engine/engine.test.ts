import { afterEach, describe, expect, it } from "vitest";
import { createTourEngine } from "./engine";
import { PILL_TEXT_MAX } from "./layout";
import { stageSpec, systemSpec } from "./specs";
import { buildCallsModel, buildStandsModel, buildStreetModel } from "./street/model";
import { textW } from "./text";
import type { CallsData, EngineOptions, StageFile, StagesData, StandsModel, StreetModel, SystemData, TourEngine } from "./types";

/* The engine in jsdom: ELK lays the map out for real; nothing is measured on screen. */

const file = (path: string, lines: number): StageFile => ({ path, lines, purpose: "", routes: [], symbols: [], in: null, out: null, flags: [] });

const system: SystemData = {
  nodes: [
    { id: "client", label: "Browser", type: "device", cat: 0, glyph: "monitor" },
    { id: "api", label: "API routes", type: "block", cat: 1, glyph: "route", tag: "FastAPI" },
    { id: "work", label: "Analysis pipeline", type: "block", cat: 2, glyph: "spark" },
    { id: "db", label: "Postgres", type: "db", cat: 0, glyph: "doc" },
  ],
  edges: [
    { source: "client", target: "api", label: "POST /analyze", type: "http", back: "JSON" },
    { source: "api", target: "work", label: "run", type: "internal" },
    { source: "work", target: "db", label: "insert", type: "db" },
  ],
};
const stages: StagesData = {
  api: {
    files: [file("backend/api/main.py", 120), file("backend/api/deps.py", 30)],
    internal: [["backend/api/main.py", "backend/api/deps.py", ["get_db"]]],
    importsFrom: {},
    importedBy: {},
  },
};

/*
 * Calls: save ← create ← handler (POST /items), save ← update.
 * The stack on save: create and update on floor 1, the handler on floor 2.
 */
const CALLS: CallsData = {
  v: 1,
  sha: "x",
  files: [
    { p: "app/db.py", n: 50, imp: [] },
    { p: "app/api.py", n: 80, imp: [] },
  ],
  syms: [
    { f: 0, n: "save", k: "function", l: 1, e: 9 },
    { f: 1, n: "create", k: "function", l: 1, e: 9 },
    { f: 1, n: "update", k: "function", l: 10, e: 19 },
    { f: 1, n: "handler", k: "function", l: 20, e: 29, h: "POST /items" },
  ],
  calls: [
    [1, 0, [5], null, null],
    [2, 0, [15], null, null],
    [3, 1, [25], null, null],
  ],
  routes: [{ r: "POST /items", h: 3, before: [], tree: { s: 3, k: [{ s: 1, l: [25], k: [{ s: 0, l: [5] }] }] }, after: [], total: 3, errors: 0 }],
};
const cm = buildCallsModel(CALLS, { stageOf: (p) => p.split("/")[0], stageCat: () => 1 });
const stands = (veil: boolean) => buildStandsModel(cm, 0, { veil }) as StandsModel;
const street = (step: number, maxSeen: number) => buildStreetModel(cm, { route: "POST /items", step, reveal: true, maxSeen }) as StreetModel;

let host: HTMLDivElement | null = null;
let engine: TourEngine | null = null;

async function open(opts: EngineOptions = { reduced: true }): Promise<{ host: HTMLDivElement; eng: TourEngine }> {
  host = document.createElement("div");
  document.body.append(host);
  engine = createTourEngine(host, opts);
  await engine.showMap(systemSpec(system, stages));
  return { host, eng: engine };
}

afterEach(() => {
  engine?.destroy();
  host?.remove();
  engine = null;
  host = null;
});

/** A key pressed where the focus is (the host, or the block it moved to). */
function press(key: string): KeyboardEvent {
  const ev = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
  (document.activeElement ?? document.body).dispatchEvent(ev);
  return ev;
}
const click = (h: HTMLElement) => h.querySelector("svg")?.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
const ringOn = (h: HTMLElement) => h.querySelector(".ts-focused")?.getAttribute("data-id") ?? null;
const item = (h: HTMLElement, id: string) => {
  const el = h.querySelector(`[data-id="${id}"]`);
  if (!el) throw new Error(`nothing drawn for ${id}`);
  return el;
};

describe("arrow keys", () => {
  it("leaves ← and → to the tour after a click on the map", { timeout: 20_000 }, async () => {
    const { host: h } = await open();
    click(h);
    expect(document.activeElement).toBe(h);
    expect(press("ArrowRight").defaultPrevented).toBe(false);
    expect(press("ArrowLeft").defaultPrevented).toBe(false);
    expect(ringOn(h)).toBeNull();
    // ↓ starts moving between blocks; then → moves on along them
    expect(press("ArrowDown").defaultPrevented).toBe(true);
    const first = ringOn(h);
    expect(first).not.toBeNull();
    expect(press("ArrowRight").defaultPrevented).toBe(true);
    expect(ringOn(h)).not.toBe(first);
    // a click ends that: the ring goes, and ← → step the tour again
    click(h);
    expect(ringOn(h)).toBeNull();
    expect(document.activeElement).toBe(h);
    expect(press("ArrowRight").defaultPrevented).toBe(false);
  });

  it("moves between blocks when focus came by Tab", { timeout: 20_000 }, async () => {
    const { host: h } = await open();
    click(h);
    h.blur();
    h.focus(); // from outside, not by pointer: as Tab does
    expect(press("ArrowRight").defaultPrevented).toBe(true);
    expect(ringOn(h)).not.toBeNull();
  });
});

describe("what a screen reader gets", () => {
  it("reads the link labels on show with their entities, never a hidden one", { timeout: 20_000 }, async () => {
    const { host: h, eng } = await open();
    for (const g of h.querySelectorAll("g[data-link]")) expect(g.getAttribute("aria-hidden")).toBe("true");
    const aria = (id: string) => item(h, id).getAttribute("aria-label") ?? "";
    const toApi = eng.linkId("client", "api");
    expect(toApi).not.toBeNull();
    eng.setVisuals({ showLabels: [toApi ?? ""], active: ["api"] });
    expect(aria("api")).toContain("POST /analyze from Browser, JSON back");
    expect(aria("client")).toContain("POST /analyze to API routes, JSON back");
    expect(item(h, "api").getAttribute("aria-current")).toBe("true");
    // labels off (a predict prompt not answered yet): nothing said, though the old text stays in its pill
    eng.setVisuals({ active: ["api"] });
    expect(aria("api")).not.toContain("POST /analyze");
    expect(aria("client")).not.toContain("POST /analyze");
  });

  it("cuts a long link label on its pill and keeps it whole in the aria-label", { timeout: 20_000 }, async () => {
    const { host: h, eng } = await open();
    const long = "a call with a label much too long for any pill on the map to hold in full";
    await eng.showMap(systemSpec({ ...system, edges: system.edges.map((e) => (e.target === "work" ? { ...e, label: long } : e)) }, stages));
    const id = eng.linkId("api", "work") ?? "";
    eng.setVisuals({ showLabels: [id] });
    const shown = h.querySelector(`g[data-link="${id}"] text`)?.textContent ?? "";
    expect(shown.endsWith("…")).toBe(true);
    expect(textW(shown, 11, 600)).toBeLessThanOrEqual(PILL_TEXT_MAX);
    expect(item(h, "work").getAttribute("aria-label")).toContain(`${long} from API routes`);
  });

  it("hides a veiled stack, and a street's steps not reached, from screen readers and the keys", { timeout: 20_000 }, async () => {
    const { host: h, eng } = await open();
    await eng.showDepth(stands(true));
    const keys = ["s1", "s2", "s3"];
    expect(item(h, "s0").getAttribute("aria-hidden")).toBeNull();
    for (const k of keys) expect(item(h, k).getAttribute("aria-hidden")).toBe("true");
    h.focus();
    press("End");
    expect(ringOn(h)).toBe("s0"); // the foundation is all there is to reach
    await eng.showDepth(stands(false));
    for (const k of keys) expect(item(h, k).getAttribute("aria-hidden")).toBeNull();
    expect(item(h, "s1").getAttribute("aria-pressed")).toBe("false");

    await eng.showDepth(street(0, 0), { animate: false });
    expect(item(h, "n1").getAttribute("aria-hidden")).toBe("true");
    expect(item(h, "n1").getAttribute("aria-label")).toBe("Hidden step");
    expect(item(h, "n2").getAttribute("aria-hidden")).toBe("true");
    press("End");
    expect(ringOn(h)).toBe("n0");
    await eng.showDepth(street(1, 1), { animate: false });
    expect(item(h, "n1").getAttribute("aria-hidden")).toBeNull();
    expect(item(h, "n1").getAttribute("aria-current")).toBe("step");
    expect(item(h, "n2").getAttribute("aria-hidden")).toBe("true");
  });
});

describe("a graded pick", () => {
  it("raises the stack above the foundation when the veil lifts", { timeout: 20_000 }, async () => {
    const { host: h, eng } = await open({ reduced: false });
    await eng.showDepth(stands(true));
    expect(h.querySelector(".ts-ripple")).toBeNull();
    await eng.showDepth(stands(false));
    expect(h.querySelector(".ts-veil")).toBeNull();
    const lift = (id: string) => item(h, id).querySelector<SVGElement>(".ts-lift")?.style.opacity;
    expect(lift("s1")).toBe("0"); // rising
    expect(lift("s3")).toBe("0");
    expect(lift("s0")).toBe(""); // the foundation stays put
    expect(h.querySelector(".ts-ripple")).not.toBeNull();
  });

  it("just shows it under reduced motion", { timeout: 20_000 }, async () => {
    const { host: h, eng } = await open({ reduced: true });
    await eng.showDepth(stands(true));
    await eng.showDepth(stands(false));
    expect(h.querySelector(".ts-veil")).toBeNull();
    expect(item(h, "s1").querySelector<SVGElement>(".ts-lift")?.style.opacity).toBe("");
    expect(h.querySelector(".ts-ripple")).toBeNull();
  });
});

describe("new words for the map on show", () => {
  it("swaps them in place: no entrance, the camera kept, a street left open", { timeout: 20_000 }, async () => {
    const { host: h, eng } = await open({ reduced: false });
    const spec = systemSpec(system, stages);
    const cam = eng.camera;
    const worded = { ...spec, nodes: spec.nodes.map((n) => (n.id === "api" ? { ...n, label: "HTTP API", tag: "FastAPI app" } : n)) };
    expect(await eng.showMap(worded)).toBe(false);
    expect(eng.mode).toBe("map");
    expect(eng.camera).toEqual(cam);
    expect(item(h, "api").getAttribute("aria-label")).toContain("HTTP API");
    expect(h.querySelectorAll(".ts-map .ts-lift[transform]")).toHaveLength(0);

    // a street stays open when the words under it change
    await eng.showDepth(street(0, 2), { animate: false });
    expect(await eng.showMap({ ...worded, nodes: worded.nodes.map((n) => (n.id === "db" ? { ...n, label: "Postgres 16" } : n)) })).toBe(false);
    expect(eng.mode).toBe("street");

    // a different scene still fades in with its entrance
    expect(await eng.showMap(stageSpec("api", stages, system))).toBe(true);
    expect(eng.mode).toBe("map");
    expect(h.querySelectorAll(".ts-map .ts-lift[transform]").length).toBeGreaterThan(0);
  });
});
