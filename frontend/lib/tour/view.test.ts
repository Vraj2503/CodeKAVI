import { describe, expect, it } from "vitest";
import type { GradeQuestion } from "./practice";
import { hashOf, initialView, parseHash, searchUnavailableCopy, type MapPromptState, type View } from "./view";

const view = (patch: Partial<View>): View => ({ ...initialView, ...patch });

const mapPrompt = (ch: number, review = false): MapPromptState => ({
  kind: "map",
  id: "map:" + ch,
  ch,
  at: "api",
  dir: "out",
  sel: [],
  answered: null,
  card: null,
  returnStep: 3,
  review,
});

const question = (id: string): GradeQuestion => ({
  id,
  kind: "deck",
  title: "API",
  text: "Why?",
  reference: "",
  cites: [],
  stage: null,
  deck: null,
});

describe("parseHash", () => {
  it("reads the stepped screens one-based, and falls back to the first step", () => {
    expect(parseHash("#learn/3")).toEqual({ screen: "learn", step: 2 });
    expect(parseHash("#recall/1")).toEqual({ screen: "recall", step: 0 });
    expect(parseHash("#changes")).toEqual({ screen: "changes", step: 0 });
    expect(parseHash("#ask/0")).toEqual({ screen: "ask", step: 0 });
    expect(parseHash("#learn/x")).toEqual({ screen: "learn", step: 0 });
  });

  it("reads the plain screens", () => {
    expect(parseHash("#questions")).toEqual({ screen: "deck" });
    expect(parseHash("#done")).toEqual({ screen: "done" });
    expect(parseHash("#follow")).toEqual({ screen: "follow" });
    expect(parseHash("#review")).toEqual({ screen: "review" });
  });

  it("decodes the screens that carry a name", () => {
    expect(parseHash("#stage/api")).toEqual({ screen: "stage", stage: "api" });
    expect(parseHash("#street/POST%20%2Fanalyze")).toEqual({ screen: "street", route: "POST /analyze" });
    expect(parseHash("#stands/app%2Fdb.py%3A%3Aget_session")).toEqual({ screen: "stands", ref: "app/db.py::get_session" });
    expect(parseHash("#answer/why%3Adesign%3Aapi")).toEqual({ screen: "answer", card: "why:design:api" });
    expect(parseHash("#predict/1")).toEqual({ screen: "predict", ch: 1 });
  });

  it("sends anything it can't read home", () => {
    expect(parseHash("")).toEqual({ screen: "home" });
    expect(parseHash("#nowhere")).toEqual({ screen: "home" });
    expect(parseHash("#stage/")).toEqual({ screen: "home" });
    expect(parseHash("#street/%E0%A4%A")).toEqual({ screen: "home" });
    expect(parseHash("#predict/-2")).toEqual({ screen: "home" });
    expect(parseHash("#constructor")).toEqual({ screen: "home" });
  });
});

describe("hashOf", () => {
  it("writes the stepped screens one-based", () => {
    expect(hashOf(view({ screen: "learn", step: 5 }))).toBe("learn/6");
    expect(hashOf(view({ screen: "recall", step: 0 }))).toBe("recall/1");
    expect(hashOf(view({ screen: "ask", step: 1 }))).toBe("ask/2");
  });

  it("keeps a map prompt's hash for as long as the prompt is on screen", () => {
    const prompt = mapPrompt(1);
    expect(hashOf(view({ screen: "predict", prompt }))).toBe("predict/1");
    // Answered, the prompt keeps it until Continue; even a stray step underneath can't change it.
    expect(hashOf(view({ screen: "predict", prompt: { ...prompt, answered: { ok: true } } }))).toBe("predict/1");
    expect(hashOf(view({ screen: "learn", step: 5, prompt }))).toBe("predict/1");
  });

  it("is #review on every card of a review, so a reload carries on reviewing", () => {
    const review = { queue: ["map:0", "why:design:api"], i: 0, results: [] };
    expect(hashOf(view({ screen: "predict", prompt: mapPrompt(0, true), review }))).toBe("review");
    expect(
      hashOf(view({ screen: "answer", answer: {
        q: question("why:design:api"), answer: "", tried: false, busy: false, result: null, failure: null, back: null,
        review: true,
      }, review })),
    ).toBe("review");
    expect(hashOf(view({ screen: "street", route: "GET /x", review }))).toBe("review");
    expect(hashOf(view({ screen: "review", review: { ...review, i: 2 } }))).toBe("review");
  });

  it("keeps the arrival hash where there is nothing to name yet", () => {
    expect(hashOf(view({ screen: "state", state: "asking" }))).toBeNull();
    expect(hashOf(view({ screen: "answer", answer: null }))).toBeNull();
    expect(hashOf(view({ screen: "stands" }))).toBeNull();
  });

  it("round-trips through parseHash", () => {
    const route = "POST /files/{path:path}";
    expect(parseHash("#" + hashOf(view({ screen: "street", route })))).toEqual({ screen: "street", route });
    const sym = "app/db.py::get_session";
    expect(parseHash("#" + hashOf(view({ screen: "stands", sym })))).toEqual({ screen: "stands", ref: sym });
    expect(parseHash("#" + hashOf(view({ screen: "stage", stage: "api" })))).toEqual({ screen: "stage", stage: "api" });
    expect(parseHash("#" + hashOf(view({ screen: "learn", step: 2 })))).toEqual({ screen: "learn", step: 2 });
    expect(parseHash("#" + hashOf(view({ screen: "deck" })))).toEqual({ screen: "deck" });
    const answer = {
      q: question("why:stop:api"), answer: "", tried: false, busy: false, result: null, failure: null, back: null,
      review: false,
    };
    expect(parseHash("#" + hashOf(view({ screen: "answer", answer })))).toEqual({ screen: "answer", card: "why:stop:api" });
  });

  it("falls back to the list a screen belongs to when its subject is missing", () => {
    expect(hashOf(view({ screen: "street", route: null }))).toBe("follow");
    expect(hashOf(view({ screen: "stage", stage: null }))).toBe("home");
    expect(hashOf(view({ screen: "predict", prompt: null }))).toBe("learn");
  });
});

describe("searchUnavailableCopy", () => {
  it("says to wait while indexing and to analyse again after a failure", () => {
    expect(searchUnavailableCopy("indexing").body).toMatch(/Try again in a minute/);
    expect(searchUnavailableCopy("failed").body).toMatch(/Analyse it again/);
    expect(searchUnavailableCopy("not_indexed").body).toMatch(/Analyse the repository again/);
    expect(searchUnavailableCopy("empty").title).toBe("There's no code to search");
  });

  it("falls back to a general line for a missing or unknown reason", () => {
    expect(searchUnavailableCopy("")).toEqual(searchUnavailableCopy("unavailable"));
    expect(searchUnavailableCopy("something-new").title).toBe("Code search isn't available right now");
  });
});
