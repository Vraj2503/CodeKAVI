/**
 * The tour's wire types: what `GET /api/tour/{id}` and its siblings return.
 * Mirrors backend/rune/tour/model.py, text.py and routes/tour.py.
 */

import type { CallsData as EngineCallsData, CallsFile as EngineCallsFile } from "./engine/types";

export type NodeType = "device" | "block" | "db" | "service";
export type EdgeType = "http" | "internal" | "db" | "event";
export type StageKindLabel = "Entry" | "Process" | "Transform" | "Data store" | "Recap";

export interface SystemNode {
  id: string;
  label: string;
  type: NodeType;
  /** Category colour index: `--viz-cat-(cat + 1)`. */
  cat: number;
  glyph: string;
  tag?: string;
  files?: number;
}

export interface SystemEdge {
  source: string;
  target: string;
  label: string;
  type: EdgeType;
  back?: string;
  backType?: EdgeType;
}

export interface Cite {
  file: string;
  line: number;
  end?: number;
}

export interface StageFile {
  path: string;
  lines: number;
  purpose: string;
  routes: string[];
  /** [name, kind, line] */
  symbols: [string, string, number][];
  in: number;
  out: number;
  flags: string[];
  lang: string;
}

export interface StageData {
  files: StageFile[];
  /** Files past the listed ones. */
  more: number;
  /** [source path, target path, imported names] */
  internal: [string, string, string[]][];
  importsFrom: Record<string, number>;
  importedBy: Record<string, number>;
}

export interface CodeExcerpt {
  file: string;
  start: number;
  lang: string;
  lines: string[];
  hl: number[];
}

export interface StopText {
  label: string;
  lede: string;
  how: { text: string; cite: Cite | null }[];
  code: CodeExcerpt | null;
  why: string;
  whyCite: Cite | null;
  whyQ: string;
  question: { text: string; hint: string } | null;
  recall: { text: string; cite: Cite | null }[];
}

export interface Stop {
  id: string;
  chapter: string;
  kind: StageKindLabel;
  label: string;
  /** Nodes this stop reveals on the system map (the first time it's reached). */
  reveals: string[];
  /** The written prose; missing until the prose pass is done. */
  text?: StopText | null;
}

export interface Chapter {
  id: string;
  title: string;
  stops: string[];
}

export type DeckGroup = "entry" | "hub" | "large" | "cycle" | "orphan" | "design";

export interface DeckQuestion {
  id: string;
  group: DeckGroup;
  stage: string | null;
  text: string;
  hint: string;
  cites: Cite[];
}

export interface OrphanBucket {
  label: string;
  count: number;
  examples: string[];
}

export interface ChangeStep {
  stage: string;
  files: { path: string; change: "changed" | "cosmetic" | "added" | "deleted" }[];
}

export interface Changes {
  total: number;
  deleted: number;
  steps: ChangeStep[];
}

export type TextStatus =
  | { status: "ready" }
  | { status: "pending"; since: number }
  | { status: "failed"; message: string }
  | { status: "none" };

export interface TourModel {
  v: number;
  key: string;
  repo: {
    id: string;
    owner: string;
    name: string;
    sha: string | null;
    github: string | null;
    files: number;
    shown: number;
  };
  system: { nodes: SystemNode[]; edges: SystemEdge[] };
  chapters: Chapter[];
  stages: Record<string, StageData>;
  stops: Stop[];
  deck: DeckQuestion[];
  groups: Record<string, string>;
  orphans: OrphanBucket[];
  /** Null on a first analysis: there is no earlier one to compare with. */
  changes: Changes | null;
  /** Written with the prose; missing until then. */
  intro?: string;
  examples?: string[];
  /** Stage ids for the refresher, heaviest first. Part of the deterministic model, so there before the prose. */
  recallOrder?: string[];
  text: TextStatus;
  calls: "ready" | "missing";
}

/* ── Call traces (CALLS v1): the engine's types, plus the stage the server stamps ── */

export type { CallTag, CallsNode, CallsRoute, CallsSym } from "./engine/types";

export interface CallsFile extends EngineCallsFile {
  /** Stage id, stamped by the server (null for files outside the tour, such as tests). */
  st: string | null;
}

export interface CallsData extends Omit<EngineCallsData, "files"> {
  files: CallsFile[];
}

/* ── Ask, grade, recall ─────────────────────────────────────────────── */

export interface QuestionTour {
  question: string;
  /** [path, score, stage] */
  matched: [string, number, string][];
  route: string[];
  routeLinks: [string, string][];
  steps: {
    focus: string;
    title: string;
    text: string;
    files: string[];
    matched: boolean;
    cite: Cite | null;
  }[];
}

export interface GradePoint {
  point: string;
  /** "path:line" */
  cite: string;
  verified: boolean;
}

export type GradeResult =
  | {
      ok: true;
      verdict: "correct" | "partly" | "incorrect" | "cannot_tell";
      right: GradePoint[];
      missing: GradePoint[];
      wrong: GradePoint[];
      note: string;
      model: string;
      provider: string;
      tokens?: { in: number; out: number };
      ms?: number;
    }
  | { ok: false; error: "too_short" | "unavailable" | "no_evidence"; message?: string };

export interface RecallCard {
  /** 0 new / wrong, 1 = 3 days, 2 = 7 days, 3 = learned (retired). */
  box: number;
  due: number | null;
  history: { t: number; ok: boolean }[];
}

export interface RecallStore {
  v: 1;
  cards: Record<string, RecallCard>;
  /** Whether predict prompts are on. */
  predict: boolean;
}
