import { afterEach, describe, expect, it, vi } from "vitest";

/* ELK, broken on purpose: it throws, or never answers. */
const elk = vi.hoisted(() => ({ mode: "reject" as "reject" | "hang" }));
vi.mock("elkjs/lib/elk.bundled.js", () => ({
  default: class {
    layout(): Promise<never> {
      return elk.mode === "reject" ? Promise.reject(new Error("ELK broke")) : new Promise<never>(() => {});
    }
  },
}));

import { boxOf, buildScene, ELK_TIMEOUT_MS } from "./layout";
import { systemSpec } from "./specs";
import type { StagesData, SystemData } from "./types";

const system: SystemData = {
  nodes: [
    { id: "client", label: "Browser", type: "device", cat: 0, glyph: "monitor" },
    { id: "api", label: "API routes", type: "block", cat: 1, glyph: "route", tag: "FastAPI" },
    { id: "work", label: "Analysis pipeline", type: "block", cat: 2, glyph: "spark" },
    { id: "db", label: "Postgres", type: "db", cat: 0, glyph: "doc" },
    { id: "llm", label: "Groq", type: "service", cat: 0, glyph: "cloud" },
    { id: "ping", label: "Ping", type: "block", cat: 3, glyph: "spark" },
    { id: "pong", label: "Pong", type: "block", cat: 3, glyph: "spark" },
  ],
  edges: [
    { source: "client", target: "api", label: "POST /analyze", type: "http", back: "JSON" },
    { source: "api", target: "work", label: "run", type: "internal" },
    { source: "work", target: "db", label: "insert", type: "db" },
    { source: "work", target: "llm", label: "prompt", type: "http" },
    // a cycle nothing enters from outside still gets a place
    { source: "ping", target: "pong", label: "ping", type: "internal" },
    { source: "pong", target: "ping", label: "pong", type: "internal" },
  ],
};
const stages: StagesData = {};

const finite = (...v: number[]) => v.every((x) => Number.isFinite(x));

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("buildScene when ELK fails", () => {
  it("draws a plain layered layout instead of failing", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    elk.mode = "reject";
    const P = await buildScene(systemSpec(system, stages));
    expect(P.plain).toBe(true);
    expect(warn).toHaveBeenCalled();
    expect(P.ents).toHaveLength(7);
    for (const e of P.ents) expect(finite(e.u, e.v, ...e.bbox)).toBe(true);
    // layered left to right along the links, like ELK's
    const u = (id: string) => P.byId.get(id)?.u ?? NaN;
    expect(u("client")).toBeLessThan(u("api"));
    expect(u("api")).toBeLessThan(u("work"));
    expect(u("work")).toBeLessThan(u("db"));
    expect(u("ping")).toBeLessThan(u("pong"));
    // entities in one column are stacked apart, not on top of each other
    const [db, llm] = [P.byId.get("db"), P.byId.get("llm")];
    expect(db && llm && db.u === llm.u && Math.abs(db.v - llm.v) >= (db.s + llm.s) / 2).toBe(true);
    for (const l of P.links) {
      expect(l.pts.length).toBeGreaterThanOrEqual(2);
      expect(l.len).toBeGreaterThan(0);
    }
    expect(finite(...boxOf(P))).toBe(true);
  });

  it("stops waiting for an ELK that never answers", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    elk.mode = "hang";
    const built = buildScene(systemSpec(system, stages));
    await vi.advanceTimersByTimeAsync(ELK_TIMEOUT_MS + 1);
    const P = await built;
    expect(P.plain).toBe(true);
    expect(P.ents.every((e) => finite(e.u, e.v))).toBe(true);
  });
});
