/**
 * The tour's navigation state: which screen, which step, what is selected. Plain data,
 * so a screen is a value that can be written to and read from the URL hash
 * (`#learn/3`, `#street/POST%20%2Fanalyze`, …).
 */

import type { Recorded } from "./recall";
import type { GradeFailure, GradeQuestion, Pick, PickChip, StreetPrompt } from "./practice";
import type { GradeResult } from "./types";

export type Screen =
  | "home"
  | "learn"
  | "recall"
  | "changes"
  | "ask"
  | "deck"
  | "done"
  | "stage"
  | "state"
  | "follow"
  | "street"
  | "stands"
  | "predict"
  | "review"
  | "answer";

export type StateKind = "empty" | "changes-none" | "quota" | "nomatch" | "nosearch" | "nocalls" | "asking";

/** Where a stack or an answer screen was opened from, for its Back button. */
export interface Ret {
  screen: Screen;
  step?: number;
  stage?: string | null;
  openFile?: string | null;
  prev?: Screen;
  prevStep?: number;
  label: string;
}

export interface MapPromptState {
  kind: "map";
  id: string;
  ch: number;
  at: string;
  dir: "out" | "in";
  sel: string[];
  answered: { ok: boolean } | null;
  card: Recorded | null;
  /** The Learn stop it continues to. */
  returnStep: number;
  review: boolean;
}

export interface StreetPromptState {
  kind: "street";
  id: string;
  route: string;
  sp: StreetPrompt;
  answered: { ok: boolean; choice: string } | null;
  card: Recorded | null;
  review: boolean;
  wasPlaying: boolean;
}

export interface PickPromptState {
  kind: "stands";
  id: string;
  pk: Pick;
  chips: PickChip[];
  sel: string[];
  answered: { ok: boolean; right: number; missed: string[]; extra: string[] } | null;
  card: Recorded | null;
  review: boolean;
  /** Opened from the stack it veils: Back lifts the veil, and the stack keeps its own way back. */
  inStack?: boolean;
}

export type PromptState = MapPromptState | StreetPromptState | PickPromptState;

export interface ReviewState {
  queue: string[];
  i: number;
  results: { id: string; ok: boolean | null }[];
}

export interface AnswerState {
  q: GradeQuestion;
  answer: string;
  tried: boolean;
  busy: boolean;
  result: GradeResult | null;
  /** A request failure (rate limit, network, …): shown in place of a verdict. */
  failure: GradeFailure | null;
  back: Ret | null;
  review: boolean;
}

export interface View {
  screen: Screen;
  /** learn / recall / changes / ask: the index of the stop or step. */
  step: number;
  stage: string | null;
  state: StateKind | null;
  /** Where "Back to the tour" leads from a stage. */
  prev: Screen;
  prevStep: number;
  openFile: string | null;
  deckFilter: string;
  openHints: string[];
  /** A question card hovered in the deck lights its stage. */
  hover: string | null;

  /* call street and stack */
  route: string | null;
  sstep: number;
  unfold: string[];
  errOpen: string[];
  allErr: boolean;
  hl: number | null;
  sym: string | null;
  file: string | null;
  from: string | null;
  ret: Ret | null;
  sel: string | null;
  playing: boolean;
  routeFilter: string;

  /* practice */
  prompt: PromptState | null;
  review: ReviewState | null;
  answer: AnswerState | null;
}

export const initialView: View = {
  screen: "home",
  step: 0,
  stage: null,
  state: null,
  prev: "home",
  prevStep: 0,
  openFile: null,
  deckFilter: "all",
  openHints: [],
  hover: null,
  route: null,
  sstep: 0,
  unfold: [],
  errOpen: [],
  allErr: false,
  hl: null,
  sym: null,
  file: null,
  from: null,
  ret: null,
  sel: null,
  playing: false,
  routeFilter: "",
  prompt: null,
  review: null,
  answer: null,
};

/** What a hash asks for. The caller checks it against the model before going there. */
export type HashTarget =
  | { screen: "home" | "deck" | "done" | "follow" | "review" }
  | { screen: "learn" | "recall" | "changes" | "ask"; step: number }
  | { screen: "stage"; stage: string }
  | { screen: "street"; route: string }
  | { screen: "stands"; ref: string }
  | { screen: "predict"; ch: number }
  | { screen: "answer"; card: string };

const STEP_HASH: Record<string, "learn" | "recall" | "changes" | "ask"> = {
  learn: "learn",
  recall: "recall",
  changes: "changes",
  ask: "ask",
};

function decode(s: string): string | null {
  try {
    return decodeURIComponent(s);
  } catch {
    return null;
  }
}

export function parseHash(hash: string): HashTarget {
  const h = hash.replace(/^#/, "");
  const slash = h.indexOf("/");
  const head = slash < 0 ? h : h.slice(0, slash);
  const rest = slash < 0 ? "" : h.slice(slash + 1);
  if (Object.hasOwn(STEP_HASH, head)) {
    const n = Number.parseInt(rest || "1", 10);
    return { screen: STEP_HASH[head], step: Number.isFinite(n) && n > 0 ? n - 1 : 0 };
  }
  if (head === "questions") return { screen: "deck" };
  if (head === "done" || head === "follow" || head === "review") return { screen: head };
  const arg = rest ? decode(rest) : null;
  if (arg) {
    if (head === "stage") return { screen: "stage", stage: arg };
    if (head === "street") return { screen: "street", route: arg };
    if (head === "stands") return { screen: "stands", ref: arg };
    if (head === "answer") return { screen: "answer", card: arg };
    if (head === "predict") {
      const ch = Number.parseInt(arg, 10);
      if (Number.isFinite(ch) && ch >= 0) return { screen: "predict", ch };
    }
  }
  return { screen: "home" };
}

/**
 * The hash for a view (state screens keep the hash of where they were reached from).
 * A review session is `#review` on every card, so a reload carries on reviewing; a map
 * prompt is `#predict/N` for as long as it is on screen.
 */
/** The "nosearch" state's own words for each reason the server gives (its text stays in the logs). */
export function searchUnavailableCopy(reason: string): { title: string; body: string } {
  switch (reason) {
    case "indexing":
      return {
        title: "Still indexing this repository's code",
        body: "A question tour searches the code index, and it's still being built. Try again in a minute.",
      };
    case "failed":
      return {
        title: "Code search isn't available for this analysis",
        body: "Indexing didn't finish when this repository was analysed, so its code can't be searched. Analyse it again to retry.",
      };
    case "empty":
      return {
        title: "There's no code to search",
        body: "This repository has no source files to index.",
      };
    case "not_indexed":
      return {
        title: "Code search isn't available for this analysis",
        body: "This analysis has no code index. Analyse the repository again to build one.",
      };
    default:
      return {
        title: "Code search isn't available right now",
        body: "A question tour searches this analysis's code index, and it can't be searched right now. Try again soon.",
      };
  }
}

export function hashOf(v: View): string | null {
  const enc = encodeURIComponent;
  if (v.screen === "state") return null;
  if (v.review) return "review";
  if (v.prompt?.kind === "map") return `predict/${v.prompt.ch}`;
  switch (v.screen) {
    case "home":
      return "home";
    case "learn":
    case "recall":
    case "changes":
    case "ask":
      return `${v.screen}/${v.step + 1}`;
    case "deck":
      return "questions";
    case "done":
      return "done";
    case "stage":
      return v.stage ? `stage/${enc(v.stage)}` : "home";
    case "follow":
      return "follow";
    case "street":
      return v.route ? `street/${enc(v.route)}` : "follow";
    case "stands":
      return v.file || v.sym ? `stands/${enc(v.file || v.sym || "")}` : null;
    case "predict":
      return "learn";
    case "review":
      return "review";
    case "answer":
      // No question yet (a reload before the prose that writes it): keep the hash and try again.
      return v.answer ? `answer/${enc(v.answer.q.id)}` : null;
  }
}
