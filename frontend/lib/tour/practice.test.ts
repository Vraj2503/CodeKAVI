import { describe, expect, it } from "vitest";
import { gradeFailure, gradeQuestion, graderDown, gradeRetryable, type GradeFailure } from "./practice";
import type { Stop, TourModel } from "./types";

const stop = (id: string, why = ""): Stop => ({
  id,
  chapter: "in",
  kind: "Process",
  label: id.toUpperCase(),
  reveals: [],
  text: {
    label: id.toUpperCase(),
    lede: "",
    how: [{ text: "It routes.", cite: { file: `${id}.py`, line: 3 } }],
    code: null,
    why,
    whyCite: why ? { file: `${id}.py`, line: 1 } : null,
    whyQ: why ? `Why does ${id} route?` : "",
    question: null,
    recall: [],
  },
});

const model: TourModel = {
  v: 1,
  key: "k",
  repo: { id: "r", owner: "o", name: "n", sha: null, github: null, files: 2, shown: 2 },
  system: {
    nodes: [{ id: "api", label: "API", type: "block", cat: 0, glyph: "route" }],
    edges: [],
  },
  chapters: [{ id: "in", title: "The way in", stops: ["api", "core"] }],
  stages: {},
  stops: [stop("api", "Because routes stay thin."), stop("core")],
  deck: [
    {
      id: "design:api",
      group: "design",
      stage: "api",
      text: "Why are the routes thin?",
      hint: "Look at the handlers.",
      cites: [{ file: "api.py", line: 1 }],
    },
    { id: "large:big.py", group: "large", stage: null, text: "Why is big.py large?", hint: "", cites: [] },
  ],
  groups: {},
  orphans: [],
  changes: null,
  text: { status: "ready" },
  calls: "missing",
};

describe("gradeFailure: each failed check gets its own reason", () => {
  const cases: [string, { status: number; code: string } | null, boolean, GradeFailure][] = [
    ["404 unknown_card: the question changed", { status: 404, code: "unknown_card" }, false, "gone"],
    ["202: the analysis is being rebuilt", { status: 202, code: "reanalyzing" }, false, "reanalyzing"],
    ["429 rate_limited", { status: 429, code: "rate_limited" }, false, "rate"],
    ["a 429 without a code", { status: 429, code: "" }, false, "rate"],
    ["quota_exceeded", { status: 429, code: "quota_exceeded" }, false, "quota"],
    ["503 grader_unavailable: both models failed", { status: 503, code: "grader_unavailable" }, false, "unavailable"],
    ["401: the session ended", { status: 401, code: "" }, false, "signin"],
    ["a 500", { status: 500, code: "" }, false, "server"],
    ["a 404 for something else", { status: 404, code: "not_found" }, false, "server"],
    ["no response at all", null, false, "network"],
    ["our deadline", null, true, "timeout"],
  ];
  it.each(cases)("%s", (_, res, timedOut, want) => {
    expect(gradeFailure(res, timedOut)).toBe(want);
  });

  it("never calls a 404 or a 202 a network failure", () => {
    expect(gradeFailure({ status: 404, code: "unknown_card" })).not.toBe("network");
    expect(gradeFailure({ status: 202, code: "reanalyzing" })).not.toBe("network");
  });
});

describe("what a failure means for the deck and the Try again button", () => {
  it("brings the manual tick back only when the grader can't take answers for now", () => {
    expect(graderDown("unavailable")).toBe(true);
    expect(graderDown("network")).toBe(true);
    expect(graderDown("quota")).toBe(true);
    expect(graderDown("gone")).toBe(false);
    expect(graderDown("reanalyzing")).toBe(false);
    expect(graderDown(null)).toBe(false);
  });

  it("offers Try again where a retry could work", () => {
    expect(gradeRetryable("timeout")).toBe(true);
    expect(gradeRetryable("unavailable")).toBe(true);
    expect(gradeRetryable("reanalyzing")).toBe(true);
    expect(gradeRetryable("quota")).toBe(false);
    expect(gradeRetryable("rate")).toBe(false);
    expect(gradeRetryable("gone")).toBe(false);
  });
});

describe("gradeQuestion", () => {
  it("builds a stop's why card from its prose, cites first", () => {
    const q = gradeQuestion(model, "why:stop:api");
    expect(q).toMatchObject({ kind: "stop", text: "Why does api route?", reference: "Because routes stay thin.", deck: null });
    expect(q?.cites).toEqual([{ file: "api.py", line: 1 }, { file: "api.py", line: 3 }]);
  });

  it("has no why card for a stop without a why", () => {
    expect(gradeQuestion(model, "why:stop:core")).toBeNull();
    expect(gradeQuestion(model, "why:stop:gone")).toBeNull();
  });

  it("links a deck card to its deck question, so Got it can mark it ready", () => {
    const q = gradeQuestion(model, "why:design:api");
    expect(q?.deck?.id).toBe("design:api");
    expect(q?.reference).toBe("Look at the handlers. Because routes stay thin.");
    expect(q?.title).toBe("API");
  });

  it("has nothing to check a question without cites against", () => {
    expect(gradeQuestion(model, "why:large:big.py")?.cites).toEqual([]);
    expect(gradeQuestion(model, "map:0")).toBeNull();
  });
});
