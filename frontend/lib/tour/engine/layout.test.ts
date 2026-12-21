import { describe, expect, it } from "vitest";
import { boxOf, buildScene, PILL_TEXT_MAX, specShape, specSignature } from "./layout";
import { textW } from "./text";
import { stageSpec, systemSpec } from "./specs";
import type { StageFile, StagesData, SystemData } from "./types";

const file = (path: string, lines: number): StageFile => ({ path, lines, purpose: "", routes: [], symbols: [], in: null, out: null, flags: [] });

const system: SystemData = {
  nodes: [
    { id: "client", label: "Browser", type: "device", cat: 0, glyph: "monitor" },
    { id: "api", label: "API routes", type: "block", cat: 1, glyph: "route", tag: "FastAPI" },
    { id: "work", label: "Analysis pipeline", type: "block", cat: 2, glyph: "spark" },
    { id: "db", label: "Postgres", type: "db", cat: 0, glyph: "doc" },
    { id: "llm", label: "Groq", type: "service", cat: 0, glyph: "cloud" },
  ],
  edges: [
    { source: "client", target: "api", label: "POST /analyze", type: "http", back: "JSON" },
    { source: "api", target: "work", label: "run", type: "internal" },
    { source: "work", target: "db", label: "insert", type: "db" },
    { source: "work", target: "llm", label: "prompt", type: "http" },
    { source: "work", target: "ghost", label: "dangling", type: "http" },
  ],
};
const stages: StagesData = {
  api: {
    files: [file("backend/api/main.py", 120), file("backend/api/routes/analyze.py", 640), file("backend/api/deps.py", 30)],
    internal: [
      ["backend/api/main.py", "backend/api/routes/analyze.py", ["router"]],
      ["backend/api/routes/analyze.py", "backend/api/deps.py", ["get_db", "get_user", "limiter"]],
    ],
    importsFrom: {},
    importedBy: {},
  },
  work: { files: [file("backend/work/run.py", 300)], internal: [], importsFrom: {}, importedBy: {} },
};

const finite = (...v: number[]) => v.every((x) => Number.isFinite(x));

describe("buildScene (ELK in jsdom)", () => {
  it("lays the system map out, routes every link and places the pills", async () => {
    const P = await buildScene(systemSpec(system, stages));
    expect(P.ents.map((e) => e.id)).toEqual(["client", "api", "work", "db", "llm"]);
    // the edge to an unknown node is dropped; ids stay the edge's index
    expect(P.links.map((l) => l.id)).toEqual(["L0", "L1", "L2", "L3"]);
    for (const e of P.ents) {
      expect(finite(e.u, e.v, e.wx, e.wy, ...e.bbox)).toBe(true);
      expect(e.bbox[2]).toBeGreaterThan(e.bbox[0]);
      expect(e.bbox[3]).toBeGreaterThan(e.bbox[1]);
    }
    // layered left to right: the client before the API before the pipeline
    const u = (id: string) => P.byId.get(id)?.u ?? NaN;
    expect(u("client")).toBeLessThan(u("api"));
    expect(u("api")).toBeLessThan(u("work"));
    for (const l of P.links) {
      expect(l.pts.length).toBeGreaterThanOrEqual(2);
      expect(l.d.startsWith("M")).toBe(true);
      expect(l.len).toBeGreaterThan(0);
      expect(l.samples.length).toBeGreaterThan(1);
    }
    const two = P.linkById.get("L0");
    expect(two?.both).toBe(true);
    expect(two?.back).toBe("JSON");
    expect(P.byId.get("client")?.pill).toBeTruthy();
    const box = boxOf(P);
    expect(finite(...box)).toBe(true);
    expect(box[2] - box[0]).toBeGreaterThan(100);
  });

  it("lays a stage's files out with their import arrows", async () => {
    const P = await buildScene(stageSpec("api", stages, system));
    expect(P.ents).toHaveLength(3);
    expect(P.links).toHaveLength(2);
    expect(P.links[1].label).toBe("get_db, get_user +1");
    expect(P.links.every((l) => l.type === "import")).toBe(true);
    const tall = P.byId.get("backend/api/routes/analyze.py");
    const short = P.byId.get("backend/api/deps.py");
    expect(tall && short && tall.h > short.h).toBe(true);
  });

  it("copes with an empty scene and keys the cache by content", async () => {
    const P = await buildScene(stageSpec("nope", stages, system));
    expect(P.ents).toEqual([]);
    expect(boxOf(P)).toEqual([-100, -60, 100, 60]);
    const a = systemSpec(system, stages);
    expect(specSignature(a)).toBe(specSignature(systemSpec(system, stages)));
    expect(specSignature(a)).not.toBe(specSignature({ ...a, nodes: a.nodes.slice(1) }));
  });
});

describe("specShape", () => {
  it("is the same when only the words change, and changes with the entities or links", () => {
    const a = systemSpec(system, stages);
    const worded = { ...a, nodes: a.nodes.map((n) => ({ ...n, label: `${n.label} (with prose)`, tag: "new tag" })) };
    expect(specSignature(worded)).not.toBe(specSignature(a));
    expect(specShape(worded)).toBe(specShape(a));
    expect(specShape({ ...a, edges: a.edges.slice(1) })).not.toBe(specShape(a));
    expect(specShape({ ...a, nodes: a.nodes.slice(1) })).not.toBe(specShape(a));
    expect(specShape(stageSpec("api", stages, system))).not.toBe(specShape(a));
  });
});

describe("entity pills", () => {
  it("cut a long label to the widest pill, with an ellipsis", async () => {
    const label = "A browser tab with a name far too long to sit in one pill under a device";
    const P = await buildScene(systemSpec({ ...system, nodes: system.nodes.map((n) => (n.id === "client" ? { ...n, label } : n)) }, stages));
    const pill = P.byId.get("client")?.pill; // a device always gets its pill
    expect(pill?.text.endsWith("…")).toBe(true);
    expect(label.startsWith(pill?.text.slice(0, -1) ?? "?")).toBe(true);
    expect(textW(pill?.text ?? "", 11, 600)).toBeLessThanOrEqual(PILL_TEXT_MAX);
    expect(pill?.w).toBeLessThanOrEqual(PILL_TEXT_MAX + 18);
    const plain = await buildScene(systemSpec(system, stages));
    expect(plain.byId.get("client")?.pill?.text).toBe("Browser");
  });
});
