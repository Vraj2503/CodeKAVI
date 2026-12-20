/** The props every tour panel reads: data, the view, and the actions TourView implements. */

import type { CallsModel } from "@/lib/tour/engine/types";
import type { Pick } from "@/lib/tour/practice";
import type { QuestionTour, TourModel } from "@/lib/tour/types";
import type { Ret, Screen, StateKind, View } from "@/lib/tour/view";
import type { CallsStatus, Progress, RecallState } from "./useTourData";

export type Mode = "learn" | "recall" | "changes" | "deck";

export interface GoOptions {
  step?: number;
  stage?: string | null;
  state?: StateKind | null;
  route?: string;
  hl?: number | null;
  /** Street: open at this step of the play order. */
  stepIndex?: number;
  /** Street: forget which steps were seen (a review card hides the hop again). */
  resetSeen?: boolean;
  sym?: string | null;
  file?: string | null;
  from?: string | null;
  ret?: Ret | null;
  /** A practice card to open on arrival (`map:…`, `street:…`, `stands:…`). */
  card?: string;
  review?: boolean;
  returnStep?: number;
}

export interface TourCtx {
  repoId: string;
  model: TourModel;
  view: View;
  progress: Progress;
  recall: RecallState;
  calls: CallsModel | null;
  callsStatus: CallsStatus;
  picks: Pick[];
  question: QuestionTour | null;
  asking: boolean;
  textStatus: TourModel["text"]["status"];
  phone: boolean;
  menuOpen: boolean;
  /** Recall order for the refresher: stop indexes, most important first. */
  refresh: number[];

  stageName: (id: string) => string;
  go: (screen: Screen, opts?: GoOptions) => void;
  patch: (p: Partial<View>) => void;
  next: () => void;
  prev: () => void;
  startMode: (mode: Mode) => void;
  finish: () => void;
  restart: () => void;
  toggleReady: (id: string) => void;
  toggleHint: (id: string) => void;
  ask: (q: string) => void;
  clearQuestion: () => void;
  openMenu: (anchor: HTMLElement) => void;
  toast: (msg: string) => void;
  handoff: (to: "chat" | "graph" | "report", prompt?: string) => void;
  retryText: () => void;
  retryCalls: () => void;
  /** Back from a stack or an answer to where it was opened. */
  goRet: (r: Ret | null) => void;
  retHere: () => Ret | null;

  /* practice */
  answerMap: () => void;
  toggleStage: (id: string) => void;
  finishPrompt: (o?: { skipped?: boolean }) => void;
  leaveMapPrompt: () => void;
  answerStreet: (name: string) => void;
  predictOff: () => void;
  togglePickChip: (r: string) => void;
  answerPick: () => void;
  openPick: (symId: string) => void;
  startReview: () => void;
  openAnswer: (card: string, back?: Ret | null) => void;
  setAnswerText: (text: string) => void;
  checkAnswer: () => void;
  decide: (ok: boolean) => void;
  gradable: (card: string) => boolean;

  /* street */
  setStreetStep: (i: number) => void;
  togglePlay: () => void;
  toggleUnfold: () => void;
  toggleErr: () => void;
  toggleAllErr: () => void;
}
