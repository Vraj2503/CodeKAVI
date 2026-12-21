import { describe, expect, it } from "vitest";
import type { CallsData, CallsNode, RippleModel, StandsModel, StreetBlock, StreetStub } from "../types";
import {
  buildCallsModel,
  buildRippleModel,
  buildStandsModel,
  buildStreetModel,
  callText,
  carryStep,
  GAP,
  LEAF,
  LOT,
  MAXL,
  planOrder,
  STANDS_MAX_BLOCKS,
  STANDS_MAX_KIDS,
  standsData,
  STEP,
  STUB,
  tagText,
} from "./model";

/*
 * A tiny CALLS payload.
 *
 *   POST /analyze   before: auth
 *     analyze ─┬─ run ─┬─ save ── rollback (error)
 *              │       ├─ fmt
 *              │       ├─ [inside: helper, line 29]  [makes Job]  [1 call not followed]
 *              └─ fmt (same as above)
 *                  after: notify
 *
 *   GET /health: a handler that calls nothing.  GET /deep: a chain ten calls deep.
 *   c0 ← c1 ← … ← c6: a call chain for the floors of a stack.
 */
const files = [
  { p: "backend/api/routes.py", n: 120, imp: [] }, // 0
  { p: "backend/core/service.py", n: 300, imp: [0] }, // 1
  { p: "backend/core/db.py", n: 80, imp: [1, 3] }, // 2
  { p: "backend/core/util.py", n: 40, imp: [1, 99, -1] }, // 3 (bad importer indexes are dropped)
  { p: "frontend/lib/api.ts", n: 50, imp: [] }, // 4
  { p: "backend/jobs/chain.py", n: 200, imp: [] }, // 5
];
const syms = [
  { f: 0, n: "analyze", k: "function", l: 10, e: 40, h: "POST /analyze" }, // 0
  { f: 0, n: "auth", k: "function", l: 5, e: 9 }, // 1
  { f: 1, n: "run", k: "function", l: 20, e: 80 }, // 2
  { f: 2, n: "save", k: "function", l: 5, e: 30 }, // 3
  { f: 3, n: "fmt", k: "function", l: 1, e: 10 }, // 4
  { f: 1, n: "Job", k: "class", l: 90, e: 120 }, // 5
  { f: 2, n: "rollback", k: "function", l: 40, e: 60 }, // 6
  { f: 0, n: "notify", k: "function", l: 50, e: 60 }, // 7
  { f: 1, n: "helper", k: "function", l: 85, e: 88 }, // 8
  { f: 4, n: "orphan", k: "method", l: 1, e: 3 }, // 9
  { f: 3, n: "lonely", k: "function", l: 20, e: 22 }, // 10
  { f: 4, n: "alone", k: "function", l: 5, e: 6 }, // 11
  { f: 0, n: "health", k: "function", l: 70, e: 72, h: "GET /health" }, // 12
  ...[0, 1, 2, 3, 4, 5, 6].map((i) => ({ f: 5, n: `c${i}`, k: "function", l: 10 * i + 1, e: 10 * i + 8 })), // 13–19
];
const chain = (s: number, depth: number): CallsNode => ({ s, l: [depth], k: depth < 10 ? [chain(13 + ((depth + 1) % 7), depth + 1)] : [] });

const DATA: CallsData = {
  v: 1,
  sha: "abc123",
  files,
  syms,
  calls: [
    [0, 2, [15], null, null],
    [0, 4, [20], null, null],
    [0, 7, [38], "after", null],
    [2, 3, [30], null, null],
    [2, 4, [31], null, null],
    [2, 8, [29], null, null],
    [3, 6, [12], "error", null],
    [4, 3, [3], null, null],
    [14, 13, [12], null, null],
    [15, 14, [22], null, null],
    [16, 15, [32], null, null],
    [17, 16, [42], null, null],
    [18, 17, [52], null, null],
    [19, 18, [62], null, null],
    [5, 999, [1], null, null], // out of range: dropped
    "junk" as unknown as CallsData["calls"][number], // not a call: dropped
  ],
  gaps: { "2": ["requests.get"] },
  routes: [
    {
      r: "POST /analyze",
      h: 0,
      before: [{ s: 1, t: "before" }],
      tree: {
        s: 0,
        k: [
          {
            s: 2,
            l: [15],
            i: [{ s: 8, l: [29] }],
            m: [5],
            g: 1,
            k: [{ s: 3, l: [30], k: [{ s: 6, l: [12], t: "error" }] }, { s: 4, l: [31] }],
          },
          { s: 4, l: [20], rep: true },
        ],
      },
      after: [{ s: 7, l: [38], t: "after", from: 0 }],
      total: 7,
      errors: 1,
    },
    { r: "GET /health", h: 12, before: [], tree: { s: 12 }, after: [], total: 1, errors: 0 },
    { r: "GET /deep", h: 13, before: [], tree: chain(13, 0), after: [], total: 11, errors: 0 },
    { r: "GET /broken", h: 0, before: [], tree: { s: 999 }, after: [], total: 0, errors: 0 }, // dropped
  ],
};

const STAGE_CAT: Record<string, number> = { api: 1, core: 2, web: 3, jobs: 4 };
const stageOf = (p: string) => (p.startsWith("frontend/") ? "web" : p.split("/")[1] ?? "other");
const cm = buildCallsModel(DATA, {
  stageOf,
  stageCat: (s) => STAGE_CAT[s] ?? 0,
  stageLabel: (s) => s.toUpperCase(),
  stageOrder: ["web", "api", "core"],
});

const keys = (bs: readonly { key: string }[]) => bs.map((b) => b.key);
const street = (state: Partial<Parameters<typeof buildStreetModel>[1]> = {}) => {
  const m = buildStreetModel(cm, { route: "POST /analyze", step: 0, ...state });
  if (!m) throw new Error("route missing");
  return m;
};
const byKey = (bs: readonly StreetBlock[], key: string) => {
  const b = bs.find((x) => x.key === key);
  if (!b) throw new Error(`no block ${key}`);
  return b;
};

describe("buildCallsModel", () => {
  it("indexes files, symbols, calls and routes", () => {
    expect(cm.sha).toBe("abc123");
    expect(cm.files[3].imp).toEqual([1]);
    expect(cm.files[2].stage).toBe("core");
    expect(cm.syms[2]).toMatchObject({ i: 2, path: "backend/core/service.py", stage: "core", id: "backend/core/service.py::run" });
    expect(cm.byId.get("backend/core/db.py::save")?.i).toBe(3);
    expect(cm.fileIdx.get("frontend/lib/api.ts")).toBe(4);
    expect(cm.out[2].map((e) => e.s)).toEqual([3, 4, 8]);
    expect(cm.inn[3].map((e) => e.s)).toEqual([2, 4]);
    expect(cm.out[5]).toEqual([]);
    expect(cm.inn[6][0]).toEqual({ s: 3, lines: [12], tag: "error", via: null });
    expect([...cm.byRoute.keys()]).toEqual(["POST /analyze", "GET /health", "GET /deep"]);
    expect(cm.routeOf.get(0)).toBe("POST /analyze");
    expect(cm.stageLabel("api")).toBe("API");
  });

  it("names calls and tags", () => {
    expect(callText(cm, 2)).toBe("run()");
    expect(callText(cm, 5)).toBe("Job");
    expect(callText(cm, 999)).toBe("?");
    expect(tagText("thread")).toBe("in a thread");
    expect(tagText("after")).toBe("after the response");
    expect(tagText("via", "BackgroundTasks")).toBe("via BackgroundTasks");
    expect(tagText(null)).toBe("");
    expect(tagText("from-the-future")).toBe("from-the-future");
    expect(tagText("constructor")).toBe("constructor");
  });

  it("survives a payload with nothing in it", () => {
    const empty = buildCallsModel({} as CallsData, { stageOf: () => "x", stageCat: () => 0 });
    expect(empty.files).toEqual([]);
    expect(empty.routes).toEqual([]);
    expect(buildStreetModel(empty, { route: "GET /", step: 0 })).toBeNull();
  });
});

describe("buildStreetModel: the forest", () => {
  it("keys every block in pre-order, error paths included, so keys survive toggles", () => {
    const m = street({ allErr: true });
    expect(keys(m.before)).toEqual(["n0"]);
    expect(m.root.key).toBe("n1");
    expect(keys(m.root.kids)).toEqual(["n2", "n6"]);
    expect(keys(byKey(m.order, "n2").kids)).toEqual(["n3", "n5"]);
    expect(keys(byKey(m.order, "n3").kids)).toEqual(["n4"]);
    expect(keys(m.after)).toEqual(["n7"]);
  });

  it("reads the node fields the panel shows", () => {
    const m = street();
    const run = byKey(m.order, "n2");
    expect(run).toMatchObject({ sym: 2, lines: [15], lot: "street", depth: 1, insideCount: 1, makes: [5], gaps: 1, gapNames: ["requests.get"], rep: false });
    expect(run.inside).toEqual([{ sym: 8, lines: [29], tag: null, via: null }]);
    expect(m.root).toMatchObject({ sym: 0, depth: 0, endpoint: "POST /analyze", lot: "street" });
    expect(m.before[0]).toMatchObject({ sym: 1, lot: "before", depth: 1, tag: "before" });
    expect(m.after[0]).toMatchObject({ sym: 7, lot: "after", tag: "after", from: 0 });
    expect(byKey(m.order, "n6").rep).toBe(true);
    expect(byKey(m.order, "n3").errKids).toBe(1);
    expect(m.empty).toBe(false);
  });

  it("hides error paths until they are shown", () => {
    const shut = street();
    expect(keys(byKey(shut.order, "n3").visibleKids)).toEqual([]);
    expect(shut.indexOf("n4")).toBe(-1);

    const open = street({ errOpen: new Set(["n3"]) });
    const save = byKey(open.order, "n3");
    expect(keys(save.visibleKids)).toEqual(["n4"]);
    expect(byKey(open.order, "n4").err).toBe(true);
    expect(save.caller).toBe(true);

    const other = street({ errOpen: new Set(["n2"]) });
    expect(other.indexOf("n4")).toBe(-1);

    expect(street({ allErr: true }).indexOf("n4")).toBe(4);
  });

  it("unfolds same-file calls in line order, marked as same", () => {
    const m = street({ unfold: new Set(["n2"]) });
    const run = byKey(m.order, "n2");
    expect(keys(run.visibleKids)).toEqual(["n2i0", "n3", "n5"]);
    const helper = byKey(m.order, "n2i0");
    expect(helper).toMatchObject({ sym: 8, same: true, depth: 2, lines: [29] });
    expect(helper.parent).toBe(run);
  });

  it("does nothing when only a count of inside calls came", () => {
    const data: CallsData = { ...DATA, routes: [{ ...DATA.routes[0], tree: { s: 0, k: [{ s: 2, l: [15], i: 3 }] } }] };
    const m2 = buildStreetModel(buildCallsModel(data, { stageOf, stageCat: () => 1 }), { route: "POST /analyze", step: 0, unfold: new Set(["n2"]) });
    const run = m2?.order.find((b) => b.sym === 2);
    expect(run?.insideCount).toBe(3);
    expect(run?.visibleKids).toEqual([]);
  });
});

describe("buildStreetModel: order, steps and layout", () => {
  it("reads before the handler, the handler's tree depth-first, then after the response", () => {
    expect(keys(street().order)).toEqual(["n0", "n1", "n2", "n3", "n5", "n6", "n7"]);
    expect(keys(street({ errOpen: new Set(["n3"]) }).order)).toEqual(["n0", "n1", "n2", "n3", "n4", "n5", "n6", "n7"]);
    expect(keys(street({ unfold: new Set(["n2"]) }).order)).toEqual(["n0", "n1", "n2", "n2i0", "n3", "n5", "n6", "n7"]);
    expect(keys(planOrder(cm, "POST /analyze"))).toEqual(keys(street().order));
    expect(planOrder(cm, "nope")).toEqual([]);
  });

  it("looks parents up, and maps a stub key to its block", () => {
    const m = street();
    const save = byKey(m.order, "n3");
    expect(m.parentOf(save)?.key).toBe("n2");
    expect(m.parentOf(m.root)).toBeNull();
    expect(m.parentOf(m.before[0])).toBeNull();
    expect(m.indexOf("n2~gap")).toBe(2);
    expect(m.indexOf("n2")).toBe(2);
    expect(m.indexOf("zz")).toBe(-1);
    const stub = m.blocks.find((b): b is StreetStub => !!b.stub);
    expect(stub).toMatchObject({ key: "n2~gap", stub: "gap", count: 1, sym: 2, layer: 2 });
    expect(stub?.parent.key).toBe("n2");
  });

  it("clamps the step and tracks what predict mode has revealed", () => {
    const n = street().order.length;
    expect(street({ step: 99 }).step).toBe(n - 1);
    expect(street({ step: -4 }).step).toBe(0);
    expect(street({ step: Number.NaN }).step).toBe(0);
    expect(street({ step: 2 }).current.key).toBe("n2");
    expect(street().maxSeen).toBe(n - 1);
    expect(street({ reveal: true, step: 2, maxSeen: 1 }).maxSeen).toBe(2);
    expect(street({ reveal: true, step: 1, maxSeen: 4 }).maxSeen).toBe(4);
    expect(street({ highlight: 3 }).highlight).toBe(3);
    expect(street({ highlight: 999 }).highlight).toBeNull();
  });

  it("keys the layout by route, unfolds and error toggles only", () => {
    expect(street().key).toBe("street|POST /analyze|||false");
    expect(street({ step: 3, reveal: true }).key).toBe(street().key);
    expect(street({ unfold: new Set(["n5", "n2"]), errOpen: new Set(["n3"]), allErr: true }).key).toBe("street|POST /analyze|n2,n5|n3|true");
  });

  it("lays blocks out on the street's steps", () => {
    const m = street();
    const [auth] = m.before;
    expect(auth.w).toBe(LEAF);
    expect(auth.x0 + auth.w).toBeCloseTo(-LOT, 9);
    expect(m.lots.before?.[1]).toBe(-LOT);
    const run = byKey(m.order, "n2");
    expect(m.root.x0).toBe(0);
    expect(run.x0).toBeCloseTo(STEP, 9);
    expect(run.layer).toBe(1);
    // run: its step, save, fmt and one gap stub
    expect(run.w).toBeCloseTo(STEP + (LEAF + GAP) * 2 + STUB, 9);
    expect(m.root.w).toBeCloseTo(STEP + run.w + GAP + LEAF, 9);
    expect(m.after[0].x0).toBeCloseTo(m.root.w + LOT, 9);
    expect(m.lots.after?.[0]).toBeCloseTo(m.root.w + LOT, 9);
    expect(run.caller).toBe(true);
    expect(byKey(m.order, "n5").caller).toBe(false);
  });

  it("caps the depth with one '+N deeper' stub", () => {
    const m = buildStreetModel(cm, { route: "GET /deep", step: 0 });
    expect(m?.order).toHaveLength(MAXL + 1);
    const last = m?.order[MAXL];
    expect(last?.layer).toBe(MAXL);
    expect(last?.deep).toBe(1);
    expect(last?.visibleKids).toEqual([]);
    expect(m?.blocks.some((b) => b.key === `${last?.key}~deep`)).toBe(true);
  });

  it("knows a handler that calls nothing, and returns null for an unknown route", () => {
    const m = buildStreetModel(cm, { route: "GET /health", step: 5 });
    expect(m?.empty).toBe(true);
    expect(m?.order).toHaveLength(1);
    expect(m?.step).toBe(0);
    expect(buildStreetModel(cm, { route: "GET /broken", step: 0 })).toBeNull();
    expect(buildStreetModel(cm, { route: "constructor", step: 0 })).toBeNull();
  });
});

describe("carryStep", () => {
  it("keeps the same block, else its nearest drawn ancestor, else the start", () => {
    const open = street({ errOpen: new Set(["n3"]), step: 4 });
    expect(open.current.key).toBe("n4");
    const shut = street();
    expect(carryStep(open, shut)).toBe(shut.indexOf("n3"));

    const atFmt = street({ step: 4 });
    expect(atFmt.current.key).toBe("n5");
    const unfolded = street({ unfold: new Set(["n2"]) });
    expect(carryStep(atFmt, unfolded)).toBe(unfolded.indexOf("n5"));

    expect(carryStep(null, shut)).toBe(0);
    const health = buildStreetModel(cm, { route: "GET /health", step: 0 });
    if (health) expect(carryStep(open, health)).toBe(0);
  });
});

describe("what stands on a function", () => {
  it("runs a BFS over callers, each function once at its closest distance", () => {
    const sd = standsData(cm, 3);
    expect(sd.order).toEqual([3, 2, 4, 0]);
    expect([...sd.dist]).toEqual([
      [3, 0],
      [2, 1],
      [4, 1],
      [0, 2],
    ]);
    expect(sd.parent.get(0)).toMatchObject({ p: 2, lines: [15] });
    expect(sd.endpoints).toEqual([{ s: 0, r: "POST /analyze", d: 2 }]);
    expect(sd.also.get(0)).toEqual([4]);
    expect(sd.direct).toBe(2);
    expect(sd.maxDepth).toBe(2);
  });

  it("builds the stack in floors, with the endpoint flagged", () => {
    const m = buildStandsModel(cm, 3) as StandsModel;
    expect(m.kind).toBe("stands");
    expect(m.key).toBe("stands|3|4");
    expect(keys(m.order)).toEqual(["s0", "s1", "s3", "s2"]);
    expect(m.order.map((b) => b.sym)).toEqual([3, 2, 0, 4]);
    expect(m.root.depth).toBe(0);
    const analyze = byKey(m.order, "s3");
    expect(analyze).toMatchObject({ depth: 2, endpoint: "POST /analyze", lot: "stands", err: false });
    expect(m.parentOf(analyze)?.sym).toBe(2);
    expect(byKey(m.order, "s1").lines).toEqual([30]);
    expect(m.floorList).toEqual([
      { d: 1, syms: [2, 4] },
      { d: 2, syms: [0] },
    ]);
    expect(m.beyond).toBe(0);
  });

  it("draws at most 4 floors and counts everything above as '+N more'", () => {
    const m = buildStandsModel(cm, 13) as StandsModel;
    expect(m.kind).toBe("stands");
    expect(m.floors).toBe(4);
    expect(m.order).toHaveLength(5);
    expect(Math.max(...m.order.map((b) => b.depth))).toBe(4);
    expect(m.beyond).toBe(2);
    const top = m.order[4];
    expect(top.sym).toBe(17);
    expect(top.more).toBe(2);
    expect(m.blocks.find((b) => b.key === `${top.key}~more`)).toMatchObject({ stub: "more", count: 2 });
    expect(m.floorList.map((f) => f.d)).toEqual([1, 2, 3, 4]);

    const tall = buildStandsModel(cm, 13, { floors: 6 }) as StandsModel;
    expect(tall.order).toHaveLength(7);
    expect(tall.beyond).toBe(0);
    expect(tall.blocks.some((b) => b.stub)).toBe(false);
    expect((buildStandsModel(cm, 13, { floors: 99 }) as StandsModel).floors).toBe(MAXL - 1);
    expect((buildStandsModel(cm, 13, { floors: 2 }) as StandsModel).key).toBe("stands|13|2");
  });

  it("keeps a selected key only when it is drawn, and the veil flag", () => {
    expect((buildStandsModel(cm, 3, { selected: "s2", veil: true }) as StandsModel).selected).toBe("s2");
    expect((buildStandsModel(cm, 3, { selected: "s9" }) as StandsModel).selected).toBeNull();
    expect((buildStandsModel(cm, 3, { veil: true }) as StandsModel).veil).toBe(true);
  });

  it("caps a huge stack, counting every function left out on a '+N more' stub", () => {
    // t ← 40 direct callers, each with 6 callers of its own: 280 functions stand on t
    const direct = 40;
    const each = 6;
    const syms = [{ f: 0, n: "t", k: "function", l: 1, e: 2 }];
    const calls: CallsData["calls"][number][] = [];
    for (let i = 0; i < direct; i++) {
      const c = syms.push({ f: 0, n: `c${i}`, k: "function", l: 10 + i, e: 11 + i }) - 1;
      calls.push([c, 0, [10 + i], null, null]);
      for (let j = 0; j < each; j++) {
        const g = syms.push({ f: 0, n: `g${i}_${j}`, k: "function", l: 100 + i * each + j, e: 101 + i * each + j }) - 1;
        calls.push([g, c, [100 + j], null, null]);
      }
    }
    const big = buildCallsModel({ v: 1, sha: "x", files: [{ p: "big/m.py", n: 9999, imp: [] }], syms, calls, routes: [] }, { stageOf: () => "big", stageCat: () => 1 });
    const m = buildStandsModel(big, 0) as StandsModel;
    expect(m.kind).toBe("stands");
    expect(m.order).toHaveLength(STANDS_MAX_BLOCKS);
    expect(m.root.kids).toHaveLength(STANDS_MAX_KIDS);
    expect(m.order.every((b) => b.kids.length <= STANDS_MAX_KIDS)).toBe(true);
    // every function is drawn or counted once
    const stubs = m.blocks.filter((b): b is StreetStub => !!b.stub);
    const counted = stubs.reduce((a, b) => a + b.count, 0);
    expect(m.order.length - 1 + counted).toBe(direct * (each + 1));
    expect(m.capped).toBe(counted);
    expect(m.beyond).toBe(0);
    // the 16 callers left off the slab take their own callers with them
    expect(m.blocks.find((b) => b.key === `${m.root.key}~rest`)).toMatchObject({ stub: "rest", count: (direct - STANDS_MAX_KIDS) * (each + 1) });
    expect(stubs.every((b) => b.stub === "rest")).toBe(true);
    // the panel still gets every floor
    expect(m.floorList.map((f) => f.syms.length)).toEqual([direct, direct * each]);
  });

  it("stacks a handler nothing calls on its own", () => {
    const m = buildStandsModel(cm, 0) as StandsModel;
    expect(m.kind).toBe("stands");
    expect(m.order).toHaveLength(1);
    expect(m.root.endpoint).toBe("POST /analyze");
  });
});

describe("the ripple fallback", () => {
  it("falls back to the file ripple with a note saying why", () => {
    const method = buildStandsModel(cm, 9) as RippleModel;
    expect(method.kind).toBe("ripple");
    expect(method.file).toBe("frontend/lib/api.ts");
    expect(method.note).toEqual({ kind: "method", sym: 9, importers: 0 });

    const imported = buildStandsModel(cm, 10) as RippleModel;
    expect(imported.note).toEqual({ kind: "imported", sym: 10, importers: 1 });
    expect(imported.rings).toEqual([
      { r: 1, files: [1] },
      { r: 2, files: [0] },
    ]);

    const none = buildStandsModel(cm, 11) as RippleModel;
    expect(none.note).toEqual({ kind: "none", sym: 11, importers: 0 });

    const bad = buildStandsModel(cm, 999) as RippleModel;
    expect(bad.kind).toBe("ripple");
    expect(bad.fileIndex).toBe(-1);
    expect(bad.towers).toEqual([]);
  });

  it("rings files by import distance and groups them on stage plates", () => {
    const m = buildRippleModel(cm, "backend/core/db.py");
    expect(m.key).toBe("ripple|backend/core/db.py");
    expect(m.fileIndex).toBe(2);
    expect([...m.ring]).toEqual([
      [2, 0],
      [1, 1],
      [3, 1],
      [0, 2],
    ]);
    expect(m.rings).toEqual([
      { r: 1, files: [1, 3] },
      { r: 2, files: [0] },
    ]);
    expect(m.maxRing).toBe(2);
    expect(m.note).toBeNull();
    // stage order first (web has nothing lit), then by first appearance
    expect(m.plates.map((p) => p.stage)).toEqual(["api", "core"]);
    expect(m.plates[1].x0).toBeCloseTo(m.plates[0].x1 + 3.2, 9);
    // the file first, then by ring, then the longest
    expect(m.towers.filter((t) => t.stage === "core").map((t) => [t.key, t.ring])).toEqual([
      ["f2", 0],
      ["f1", 1],
      ["f3", 1],
    ]);
    const svc = m.towers.find((t) => t.file === 1);
    expect(svc?.h).toBeCloseTo(10 + Math.sqrt(300) * 1.6, 9);
  });

  it("shows 36 files a plate and counts the rest, never dropping the file itself", () => {
    const many: CallsData = {
      v: 1,
      sha: "x",
      // every file imports f0, the shortest, so all 40 are lit: f0 first, then the longest
      files: Array.from({ length: 40 }, (_, i) => ({ p: `big/f${i}.py`, n: 10 + i, imp: i === 0 ? Array.from({ length: 39 }, (_, j) => j + 1) : [] })),
      syms: [],
      calls: [],
      routes: [],
    };
    const m = buildRippleModel(buildCallsModel(many, { stageOf: () => "big", stageCat: () => 5 }), "big/f0.py");
    expect(m.plates).toEqual([expect.objectContaining({ stage: "big", hidden: 4 })]);
    expect(m.towers).toHaveLength(36);
    expect(m.towers[0]).toMatchObject({ key: "f0", ring: 0 });
    expect(m.towers[1].key).toBe("f39");
    expect(m.towers.map((t) => t.key)).not.toContain("f1"); // the shortest of ring 1 make way
  });

  it("gives an empty ripple for a path it doesn't know", () => {
    const m = buildRippleModel(cm, "nope.py");
    expect(m).toMatchObject({ fileIndex: -1, towers: [], plates: [], rings: [], maxRing: 0 });
  });
});
