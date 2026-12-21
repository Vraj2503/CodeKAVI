import { describe, expect, it } from "vitest";
import { fileBlockHeight, importLabel, langOf, stageBlockHeight, stageSpec, systemSpec } from "./specs";
import type { StageFile, StagesData, SystemData } from "./types";

const file = (path: string, lines: number | null): StageFile => ({
  path,
  lines,
  purpose: "",
  routes: [],
  symbols: [],
  in: null,
  out: null,
  flags: [],
});

const system: SystemData = {
  nodes: [
    { id: "client", label: "Browser", type: "device", cat: 0, glyph: "monitor" },
    { id: "api", label: "API", type: "block", cat: 1, glyph: "route", tag: "FastAPI" },
    { id: "core", label: "Core", type: "block", cat: 0, glyph: "spark" },
    { id: "db", label: "Postgres", type: "db", cat: 0, glyph: "doc" },
  ],
  edges: [
    { source: "client", target: "api", label: "POST /analyze", type: "http", back: "JSON", backType: "http" },
    { source: "api", target: "db", label: "insert", type: "db" },
  ],
};

const stages: StagesData = {
  api: {
    files: [file("backend/api/main.py", 260), file("backend/api/routes.tsx", null)],
    internal: [["backend/api/main.py", "backend/api/routes.tsx", ["a", "b", "c", "d"]]],
    importsFrom: {},
    importedBy: {},
  },
  core: { files: [file("core/x.go", 10)], internal: [], importsFrom: {}, importedBy: {} },
};

describe("block heights", () => {
  it("grows a stage block 5 px a file for twelve files, then 2 px, capped at 60", () => {
    expect(stageBlockHeight(0)).toBe(36);
    expect(stageBlockHeight(2)).toBe(46);
    expect(stageBlockHeight(12)).toBe(96);
    expect(stageBlockHeight(13)).toBe(98);
    expect(stageBlockHeight(60)).toBe(192);
    expect(stageBlockHeight(1000)).toBe(192);
    expect(stageBlockHeight(-3)).toBe(36);
  });

  it("grows a file block with its lines, 100 lines when unknown", () => {
    expect(fileBlockHeight(260)).toBe(34);
    expect(fileBlockHeight(null)).toBeCloseTo(24 + 100 / 26, 9);
    expect(fileBlockHeight(0)).toBeCloseTo(24 + 100 / 26, 9);
    expect(fileBlockHeight(50_000)).toBe(96);
  });
});

describe("langOf and importLabel", () => {
  it("names the language from the extension", () => {
    expect(langOf("a/b/main.py")).toBe("PY");
    expect(langOf("x.tsx")).toBe("TS");
    expect(langOf("X.PY")).toBe("PY");
    expect(langOf("lib.rs")).toBe("RS");
    expect(langOf("Makefile")).toBe("");
    expect(langOf("weird.constructor")).toBe("");
    expect(langOf("proto.__proto__")).toBe("");
  });

  it("shows two names and counts the rest", () => {
    expect(importLabel([])).toBe("");
    expect(importLabel(["a"])).toBe("a");
    expect(importLabel(["a", "b"])).toBe("a, b");
    expect(importLabel(["a", "b", "c", "d"])).toBe("a, b +2");
  });
});

describe("systemSpec", () => {
  const spec = systemSpec(system, stages);

  it("keys and spaces the system map like the mockup", () => {
    expect(spec.key).toBe("system");
    expect(spec.spacing).toEqual({ nodeNode: 4.4, layers: 5.6 });
    expect(spec.stage).toBeUndefined();
  });

  it("sizes stage blocks by their files and leaves the rest alone", () => {
    const api = spec.nodes.find((n) => n.id === "api");
    expect(api).toMatchObject({ label: "API", type: "block", cat: 1, glyph: "route", tag: "FastAPI", files: 2, h: 46 });
    const client = spec.nodes.find((n) => n.id === "client");
    expect(client?.h).toBeNull();
    expect(client?.files).toBeUndefined();
    expect(spec.nodes.map((n) => n.id)).toEqual(["client", "api", "core", "db"]);
  });

  it("keeps edge directions and the reply label", () => {
    expect(spec.edges[0]).toMatchObject({ source: "client", target: "api", type: "http", back: "JSON", backType: "http" });
    expect(spec.edges[1]).toMatchObject({ source: "api", target: "db", type: "db", back: null });
  });

  it("does not read stage data from the prototype", () => {
    const sys: SystemData = { nodes: [{ id: "toString", label: "toString", type: "block", cat: 2, glyph: "cube" }], edges: [] };
    const s = systemSpec(sys, stages);
    expect(s.nodes[0].files).toBeUndefined();
    expect(s.nodes[0].h).toBe(36);
  });
});

describe("stageSpec", () => {
  it("draws one block per file with import arrows between them", () => {
    const spec = stageSpec("api", stages, system);
    expect(spec.key).toBe("stage:api");
    expect(spec.stage).toBe("api");
    expect(spec.spacing).toEqual({ nodeNode: 4.8, layers: 6.4 });
    expect(spec.nodes.map((n) => [n.id, n.label, n.type, n.cat, n.lang])).toEqual([
      ["backend/api/main.py", "main.py", "block", 1, "PY"],
      ["backend/api/routes.tsx", "routes.tsx", "block", 1, "TS"],
    ]);
    expect(spec.nodes[0].h).toBe(34);
    expect(spec.nodes[0].file?.path).toBe("backend/api/main.py");
    expect(spec.edges).toEqual([{ source: "backend/api/main.py", target: "backend/api/routes.tsx", label: "a, b +2", type: "import" }]);
  });

  it("falls back to slot 6 for a stage without a colour", () => {
    expect(stageSpec("core", stages, system).nodes[0].cat).toBe(6);
  });

  it("gives an empty scene for an unknown stage", () => {
    for (const id of ["nope", "constructor", "__proto__", "hasOwnProperty"]) {
      const spec = stageSpec(id, stages, system);
      expect(spec.key).toBe(`stage:${id}`);
      expect(spec.nodes).toEqual([]);
      expect(spec.edges).toEqual([]);
    }
  });

  it("takes the chrome's own file objects with extra fields", () => {
    const extra = { ...file("web/app.ts", 40), lang: "TS", owner: "web" };
    const st: StagesData = { web: { files: [extra], internal: [], importsFrom: {}, importedBy: {} } };
    const spec = stageSpec("web", st, system);
    expect(spec.nodes[0].file).toBe(extra);
  });
});
