/**
 * What the tour asks: predict prompts on the call street, blast-radius picks, and the
 * questions the grader takes. Pure functions over the tour model and the call-data model,
 * ported from docs/mockups/v2/recall.js and grader.js.
 */

import { planOrder, standsData } from "./engine";
import type { CallsModel } from "./engine/types";
import { rng, shuffle } from "./recall";
import type { Cite, DeckQuestion, Stop, TourModel } from "./types";

/* ── Predict on the street ──────────────────────────────────────────── */

export interface StreetPrompt {
  /** The hidden block's key (stable within the route). */
  key: string;
  /** Its index in the route's default play order. */
  i: number;
  /** The callee (the answer) and its caller. */
  s: number;
  parentS: number;
  /** The caller's previous call, for "After x(), what does y() call next?". */
  prevS: number | null;
  /** Function names to choose from, the answer among them. */
  opts: string[];
  lines: readonly number[];
}

const langOfPath = (p: string) => (p.endsWith(".py") ? "py" : "js");

/** The real callee plus three real functions from its stage that the caller doesn't call. */
function streetOptions(cm: CallsModel, s: number, parentS: number, seed: string): string[] | null {
  const answer = cm.syms[s];
  const callees = new Set(cm.out[parentS].map((e) => cm.syms[e.s].n));
  const names = [
    ...new Set(
      cm.syms
        .filter(
          (x) =>
            x.stage === answer.stage &&
            x.k !== "class" &&
            x.n !== answer.n &&
            !callees.has(x.n) &&
            langOfPath(x.path) === langOfPath(answer.path) &&
            (answer.n.startsWith("_") || !x.n.startsWith("_")),
        )
        .map((x) => x.n),
    ),
  ];
  const rnd = rng(seed);
  const picks = shuffle(names, rnd);
  if (picks.length >= 3) return shuffle([answer.n, ...picks.slice(0, 3)], rnd);
  if (picks.length >= 1) return shuffle([answer.n, picks[0]], rnd);
  return null;
}

const promptCache = new WeakMap<CallsModel, Map<string, StreetPrompt[]>>();

/** Hops that cross into another stage, at least five steps apart, at most five a street. */
export function streetPrompts(cm: CallsModel, route: string): StreetPrompt[] {
  let byRoute = promptCache.get(cm);
  if (!byRoute) {
    byRoute = new Map();
    promptCache.set(cm, byRoute);
  }
  const hit = byRoute.get(route);
  if (hit) return hit;
  const out: StreetPrompt[] = [];
  let last = -99;
  planOrder(cm, route).forEach((n, i) => {
    const parent = n.parent;
    if (!parent || n.back || n.err || out.length >= 5 || i - last < 5) return;
    if (cm.syms[parent.sym].stage === cm.syms[n.sym].stage) return;
    const sib = parent.kids.filter((k) => !k.err);
    const j = sib.indexOf(n);
    const opts = streetOptions(cm, n.sym, parent.sym, `street:${route}:${n.key}`);
    if (!opts) return;
    out.push({
      key: n.key,
      i,
      s: n.sym,
      parentS: parent.sym,
      prevS: j > 0 ? sib[j - 1].sym : null,
      opts,
      lines: n.lines,
    });
    last = i;
  });
  byRoute.set(route, out);
  return out;
}

/* ── Blast-radius picks ─────────────────────────────────────────────── */

export interface Pick {
  s: number;
  /** `<path>::<name>` */
  id: string;
  /** Routes that stand on it. */
  eps: string[];
}

const pickCache = new WeakMap<CallsModel, Pick[]>();

/** The functions the most endpoints stand on (five or more), at most two per file, top eight. */
export function picksOf(cm: CallsModel): Pick[] {
  const hit = pickCache.get(cm);
  if (hit) return hit;
  const list: Pick[] = [];
  for (const s of cm.syms) {
    if (s.k !== "function" || cm.routeOf.has(s.i) || !cm.inn[s.i].length) continue;
    const sd = standsData(cm, s.i);
    if (sd.endpoints.length >= 5 && sd.endpoints.length < cm.routes.length) {
      list.push({ s: s.i, id: s.id, eps: sd.endpoints.map((e) => e.r) });
    }
  }
  const priv = (p: Pick) => (cm.syms[p.s].n.startsWith("_") ? 1 : 0);
  list.sort((a, b) => b.eps.length - a.eps.length || priv(a) - priv(b) || a.id.localeCompare(b.id));
  const perFile = new Map<string, number>();
  const out: Pick[] = [];
  for (const p of list) {
    const f = cm.syms[p.s].path;
    const n = (perFile.get(f) ?? 0) + 1;
    perFile.set(f, n);
    if (n <= 2) out.push(p);
    if (out.length === 8) break;
  }
  pickCache.set(cm, out);
  return out;
}

export function pickFor(cm: CallsModel, symId: string): Pick | null {
  const found = picksOf(cm).find((p) => p.id === symId);
  if (found) return found;
  const s = cm.byId.get(symId);
  return s ? { s: s.i, id: s.id, eps: standsData(cm, s.i).endpoints.map((e) => e.r) } : null;
}

export interface PickChip {
  r: string;
  /** It does stand on the function. */
  t: boolean;
}

/** Eight chips: up to five routes that stand on it, at least one that doesn't. */
export function pickChips(cm: CallsModel, pk: Pick): PickChip[] {
  const rnd = rng(`stands:${pk.id}`);
  const trues = shuffle(pk.eps, rnd).slice(0, Math.min(5, pk.eps.length));
  const falses = shuffle(
    cm.routes.map((r) => r.r).filter((r) => !pk.eps.includes(r)),
    rnd,
  ).slice(0, Math.max(1, 8 - trues.length));
  return shuffle(
    [...trues.map((r) => ({ r, t: true })), ...falses.map((r) => ({ r, t: false }))],
    rnd,
  );
}

/* ── Questions the grader takes ─────────────────────────────────────── */

/** Deck group names (the model sends each group's note). */
export const GROUP_NAMES: Record<string, string> = {
  entry: "Where requests come in",
  hub: "Most imported",
  large: "Large files",
  cycle: "Import loops",
  orphan: "Not imported",
  design: "Design",
};

/**
 * Why a check came back without a verdict, from the grade request's status and `error`
 * code (backend/rune/routes/tour.py):
 * - `gone`: 404 `unknown_card`, the question changed since the tour loaded.
 * - `reanalyzing`: 202, the analysis is being rebuilt.
 * - `quota`: `quota_exceeded`, today's quota is used up.
 * - `rate`: 429 `rate_limited`, 60 checks an hour.
 * - `unavailable`: 503 `grader_unavailable`, neither grading model answered.
 * - `signin`: 401, the session ended.
 * - `server`: any other error status.
 * - `timeout`: our 45 s deadline. `network`: no response at all.
 */
export type GradeFailure =
  | "gone"
  | "reanalyzing"
  | "quota"
  | "rate"
  | "unavailable"
  | "signin"
  | "server"
  | "timeout"
  | "network";

/** `res` is the failed response (null when none came back). */
export function gradeFailure(res: { status: number; code: string } | null, timedOut = false): GradeFailure {
  if (timedOut) return "timeout";
  if (!res) return "network";
  if (res.code === "quota_exceeded") return "quota";
  if (res.code === "unknown_card") return "gone";
  if (res.code === "grader_unavailable") return "unavailable";
  if (res.code === "rate_limited" || res.status === 429) return "rate";
  if (res.code === "reanalyzing" || res.status === 202) return "reanalyzing";
  if (res.status === 401) return "signin";
  return "server";
}

/** The grader can't take answers for now, so the deck's manual tick comes back (spec §10). */
export function graderDown(failure: GradeFailure | null): boolean {
  return failure === "unavailable" || failure === "quota" || failure === "rate" || failure === "server"
    || failure === "timeout" || failure === "network";
}

/** A retry could get a verdict soon (unlike a used-up quota, a rate limit or a changed question). */
export function gradeRetryable(failure: GradeFailure | null): boolean {
  return failure === "unavailable" || failure === "server" || failure === "timeout" || failure === "network"
    || failure === "reanalyzing";
}

export interface GradeQuestion {
  /** The card id: `why:stop:<stop>` or `why:<deck id>`. */
  id: string;
  kind: "stop" | "deck";
  /** Short label for the chip and the review list. */
  title: string;
  text: string;
  /** What the tour says: shown once the answer is graded (the server grades against it). */
  reference: string;
  cites: Cite[];
  /** Stage to light on the map. */
  stage: string | null;
  deck: DeckQuestion | null;
}

const stopById = (model: TourModel, id: string): Stop | undefined =>
  model.stops.find((s) => s.id === id);

/** Mirrors `resolve_card` in backend/rune/routes/tour.py, so the reference shown is the one graded against. */
export function gradeQuestion(model: TourModel, id: string): GradeQuestion | null {
  if (id.startsWith("why:stop:")) {
    const sid = id.slice("why:stop:".length);
    const stop = stopById(model, sid);
    const t = stop?.text;
    if (!stop || !t || !t.why) return null;
    const cites = [t.whyCite, ...t.how.map((h) => h.cite)].filter((c): c is Cite => !!c);
    return {
      id,
      kind: "stop",
      title: stop.label,
      text: t.whyQ || `Why is ${stop.label} built this way?`,
      reference: t.why,
      cites: cites.slice(0, 4),
      stage: stop.id,
      deck: null,
    };
  }
  if (id.startsWith("why:")) {
    const qid = id.slice("why:".length);
    const q = model.deck.find((d) => d.id === qid);
    if (!q) return null;
    let reference = q.hint || "";
    if (q.group === "design" && q.stage) {
      const why = stopById(model, q.stage)?.text?.why;
      reference = [reference, why].filter(Boolean).join(" ");
    }
    const stageLabel = q.stage ? model.system.nodes.find((n) => n.id === q.stage)?.label : null;
    return {
      id,
      kind: "deck",
      title: stageLabel ?? GROUP_NAMES[q.group] ?? "Question",
      text: q.text,
      reference,
      cites: q.cites.slice(0, 4),
      stage: q.stage,
      deck: q,
    };
  }
  return null;
}
