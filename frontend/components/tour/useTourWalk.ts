"use client";

import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { toast as notify } from "sonner";
import { useAuth } from "@/lib/auth-context";
import { setChatPrefill } from "@/lib/chatPrefill";
import { describeFailure, isTimeout } from "@/lib/errors";
import { askTour, gradeAnswer, TourApiError } from "@/lib/tour/api";
import {
  buildCallsModel, buildStreetModel, carryStep, planOrder, STREET_PLAY_MS, STREET_PLAY_MS_REDUCED,
} from "@/lib/tour/engine";
import { gradeFailure, graderDown, gradeQuestion, pickChips, pickFor, picksOf, streetPrompts } from "@/lib/tour/practice";
import { dueCards, mapAnswer, mapPrompts, parseCard, record, refreshOrder } from "@/lib/tour/recall";
import type { QuestionTour, TourModel } from "@/lib/tour/types";
import {
  hashOf, initialView, parseHash, type AnswerState, type PickPromptState, type PromptState, type Ret, type ReviewState,
  type Screen, type View,
} from "@/lib/tour/view";
import type { GoOptions, TourCtx } from "./context";
import { useProgress, useRecall, useTourCalls } from "./useTourData";

const CALL_SCREENS: readonly Screen[] = ["learn", "stage", "follow", "street", "stands", "review"];
const toggle = (list: string[], value: string) => list.includes(value) ? list.filter((x) => x !== value) : [...list, value];
const clamp = (i: number, len: number) => Math.max(0, Math.min(len - 1, i));

/** The prose's state from useTourModel: rewrite it after a failure, or look again after polling gave up. */
export interface TextControls {
  retry: () => Promise<boolean>;
  recheck: () => void;
  stalled: boolean;
}

export function useTourWalk(repoId: string, model: TourModel, phone: boolean, text: TextControls) {
  const router = useRouter();
  const { user } = useAuth();
  const [view, setView] = useState(initialView);
  const [question, setQuestion] = useState<QuestionTour | null>(null);
  const [asking, setAsking] = useState(false);
  const [searchReason, setSearchReason] = useState("");
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const [reviewLoading, setReviewLoading] = useState(false);
  /** A check failed in a way that stops every check for now: the deck's manual tick comes back. */
  const [graderOffline, setGraderOffline] = useState(false);
  const [progress, updateProgress] = useProgress(repoId);
  const fullName = (model.repo.owner + "/" + model.repo.name).toLowerCase();
  const repoKey = model.repo.sha ? fullName + "@" + model.repo.sha : fullName;
  const recall = useRecall(repoId, repoKey, user?.id ?? null);
  const requests = useRef<{ ask?: AbortController; grade?: AbortController }>({});
  const questionBack = useRef<Ret | null>(null);
  const streetPositions = useRef(new Map<string, number>());
  const handledHash = useRef("");
  /** The arrival hash has been read: from then on the URL follows the view. */
  const hashRead = useRef(false);
  const [seen, setSeen] = useState<Record<string, string>>({});
  const skipped = useRef(new Set<string>());
  const wantsCalls = CALL_SCREENS.includes(view.screen) || reviewLoading;
  const { data, status: callsStatus, retry: retryCalls } = useTourCalls(
    repoId, wantsCalls, model.calls === "ready", model.key,
  );
  const stageName = (id: string) => model.system.nodes.find((node) => node.id === id)?.label ?? id;
  const calls = useMemo(() => {
    if (!data) return null;
    const fileStages = new Map(data.files.map((file) => [file.p, file.st]));
    const stages = new Map(model.system.nodes.map((node) => [node.id, node]));
    return buildCallsModel(data, {
      stageOf: (path) => fileStages.get(path) ?? "other",
      stageCat: (id) => stages.get(id)?.cat ?? 0,
      stageLabel: (id) => stages.get(id)?.label ?? (id === "other" ? "Shared code" : id),
      stageOrder: model.stops.map((stop) => stop.id),
    });
  }, [data, model.stops, model.system.nodes]);
  const picks = useMemo(() => calls ? picksOf(calls) : [], [calls]);
  const refresh = useMemo(() => refreshOrder(model.stops, model.recallOrder), [model.stops, model.recallOrder]);
  /** The model ranked the stops, so the refresher can say "most important first". */
  const refreshRanked = useMemo(
    () => !!model.recallOrder?.some((id) => id !== "recap" && model.stops.some((stop) => stop.id === id)),
    [model.stops, model.recallOrder],
  );
  const prompts = useMemo(() => mapPrompts(model), [model]);
  /** A review card on a street hides its hop even with Predict off. */
  const reviewStreet = view.prompt?.kind === "street" && view.prompt.review;

  const street = useMemo(() => {
    if (!calls || view.screen !== "street" || !view.route) return null;
    const next = buildStreetModel(calls, {
      route: view.route, step: view.sstep, unfold: new Set(view.unfold), errOpen: new Set(view.errOpen),
      allErr: view.allErr, reveal: recall.store.predict || reviewStreet, highlight: view.hl,
    });
    if (!next?.reveal) return next;
    return { ...next, maxSeen: Math.max(next.step, next.indexOf(seen[view.route] ?? "")) };
  }, [calls, view.screen, view.route, view.sstep, view.unfold, view.errOpen, view.allErr, view.hl, recall.store.predict, reviewStreet, seen]);

  function patch(update: Partial<View>) {
    setView((current) => ({ ...current, ...update }));
  }

  /**
   * Patch the view while prompt `id` is on screen. A no-op once the view has moved on, so a
   * late click or key can't bring a closed prompt back over another screen.
   */
  function patchPrompt(id: string, update: Partial<View>) {
    setView((current) => (current.prompt?.id === id ? { ...current, ...update } : current));
  }

  function mark(mode: "learn" | "recall" | "changes", id: string, step: number) {
    updateProgress((p) => ({
      ...p,
      seen: { ...p.seen, [mode]: p.seen[mode].includes(id) ? p.seen[mode] : [...p.seen[mode], id] },
      last: mode === "learn" ? { mode, step } : p.last,
    }));
  }

  function go(screen: Screen, opts: GoOptions = {}, extras: Partial<View> = {}, fromHash = false) {
    const requested = opts.step ?? 0;
    let step = requested;
    let state = opts.state ?? null;
    if (screen === "learn" || screen === "recall" || screen === "changes" || screen === "ask") {
      const stops = screen === "learn" ? model.stops.length : screen === "recall" ? refresh.length
        : screen === "changes" ? model.changes?.steps.length ?? 0 : question?.steps.length ?? 0;
      step = clamp(requested, stops);
      if (!stops && screen !== "ask") {
        state = screen === "changes" ? "changes-none" : "empty";
        screen = "state";
      }
    }
    requests.current.grade?.abort();
    if (screen !== "state" || state !== "asking") {
      requests.current.ask?.abort();
      setAsking(false);
    }
    setMenu(null);
    if (screen === "learn") mark("learn", model.stops[step].id, step);
    if (screen === "recall") mark("recall", model.stops[refresh[step]].id, step);
    if (screen === "changes" && model.changes) mark("changes", model.changes.steps[step].stage, step);
    const sameStreet = screen === "street" && view.route === opts.route && !opts.resetSeen;
    if (view.screen === "street" && street) streetPositions.current.set(street.route.r, street.step);
    let streetStep = opts.stepIndex ?? 0;
    if (screen === "street" && opts.route && opts.stepIndex === undefined) {
      if (calls && opts.hl != null) streetStep = Math.max(0, planOrder(calls, opts.route).findIndex((b) => b.sym === opts.hl));
      else if (view.screen === "stands" && view.from === opts.route) streetStep = streetPositions.current.get(opts.route) ?? 0;
    }
    const next: Partial<View> = {
      screen, step, state, stage: opts.stage ?? null,
      prev: view.screen === "stage" ? view.prev : view.screen,
      prevStep: view.screen === "stage" ? view.prevStep : view.step,
      openFile: null, hover: null, openHints: [],
      route: opts.route ?? null, sstep: streetStep,
      unfold: sameStreet ? view.unfold : [], errOpen: sameStreet ? view.errOpen : [],
      allErr: sameStreet && view.allErr, playing: false, hl: opts.hl ?? null,
      sym: opts.sym ?? null, file: opts.file ?? null, from: opts.from ?? null, ret: opts.ret ?? null, sel: null,
      prompt: null, answer: null, review: null, ...extras,
    };
    if (screen === "street" && opts.route && opts.resetSeen) {
      const route = opts.route;
      setSeen((current) => ({ ...current, [route]: "" }));
    }
    patch(next);
    const hash = hashOf({ ...view, ...next });
    if (!fromHash && hash && window.location.hash !== "#" + hash) {
      window.history.pushState(null, "", "#" + hash);
      handledHash.current = window.location.hash;
    }
  }

  function retHere(): Ret {
    const label = view.screen === "deck" ? "Questions" : view.screen === "stage" && view.stage
      ? stageName(view.stage) : view.screen === "learn" ? "Learn" : "Tour";
    return {
      screen: view.screen, step: view.step, stage: view.stage, label,
      openFile: view.openFile, prev: view.prev, prevStep: view.prevStep,
    };
  }

  function goRet(ret: Ret | null) {
    if (view.answer?.review && view.review) {
      advanceReview(null);
      return;
    }
    const backToStage = ret?.screen === "stage";
    go(ret?.screen ?? "home", { step: ret?.step, stage: ret?.stage }, backToStage ? {
      openFile: ret.openFile ?? null, prev: ret.prev ?? "home", prevStep: ret.prevStep ?? 0,
    } : {});
  }

  function saveCard(id: string, ok: boolean) {
    const now = Date.now();
    recall.update((store) => record(store, id, ok, now).store);
    return record(recall.store, id, ok, now).card;
  }

  function mapPrompt(ch: number, review = false): PromptState | null {
    const p = prompts.find((item) => item.ch === ch);
    if (!p) return null;
    return {
      kind: "map", ...p, id: "map:" + ch, review, sel: [], answered: null, card: null,
      returnStep: model.stops.findIndex((stop) => stop.id === p.at) + 1,
    };
  }

  function pickPrompt(id: string, review = false): PickPromptState | null {
    const pk = calls && pickFor(calls, id);
    if (!pk || !calls) return null;
    const chips = pickChips(calls, pk);
    if (!chips.some((chip) => chip.t) || !chips.some((chip) => !chip.t)) return null;
    return { kind: "stands", id: "stands:" + id, pk, chips, sel: [], review, answered: null, card: null };
  }

  function answerState(card: string, back: Ret | null, review = false): AnswerState | null {
    const q = gradeQuestion(model, card);
    return q ? { q, back, review, answer: "", busy: false, tried: false, result: null, failure: null } : null;
  }

  function openReview(review: ReviewState, fromHash = false) {
    while (review.i < review.queue.length) {
      const id = review.queue[review.i];
      const card = parseCard(id);
      if (card.kind === "map") {
        const prompt = mapPrompt(card.ch, true);
        if (prompt) return go("predict", {}, { prompt, review }, fromHash);
      } else if (card.kind === "stands") {
        const prompt = pickPrompt(card.sym, true);
        if (prompt) return go("stands", { sym: card.sym }, { prompt, review }, fromHash);
      } else if (card.kind === "street" && calls) {
        const sp = streetPrompts(calls, card.route).find((p) => p.key === card.key);
        if (sp) {
          const prompt: PromptState = {
            kind: "street", id, route: card.route, sp, answered: null, card: null, review: true, wasPlaying: false,
          };
          return go("street", { route: card.route, stepIndex: Math.max(0, sp.i - 1), resetSeen: true }, { prompt, review }, fromHash);
        }
      } else if (card.kind === "why") {
        const answer = answerState(id, null, true);
        if (answer) return go("answer", {}, { answer, review }, fromHash);
      }
      review = { ...review, i: review.i + 1 };
    }
    go("review", {}, { review }, fromHash);
  }

  function advanceReview(ok: boolean | null) {
    const r = view.review;
    if (r) openReview({ ...r, i: r.i + 1, results: [...r.results, { id: r.queue[r.i], ok }] });
  }

  function startReview() {
    const queue = dueCards(recall.store);
    const needsCalls = queue.some((id) => id.startsWith("street:") || id.startsWith("stands:"));
    if (!recall.ready || (needsCalls && !calls && model.calls === "ready")) {
      setReviewLoading(true);
      go("review");
      return;
    }
    openReview({ queue, i: 0, results: [] });
  }

  const loadReview = useEffectEvent(() => {
    setReviewLoading(false);
    if (view.screen === "review") openReview({ queue: dueCards(recall.store), i: 0, results: [] });
  });
  useEffect(() => {
    if (!reviewLoading || !recall.ready || callsStatus === "loading" || callsStatus === "idle") return;
    const frame = window.requestAnimationFrame(() => loadReview());
    return () => window.cancelAnimationFrame(frame);
  }, [reviewLoading, recall.ready, callsStatus]);

  function startMode(mode: "learn" | "recall" | "changes" | "deck") {
    if (mode === "recall" && dueCards(recall.store).length) return startReview();
    if (mode === "learn") {
      const walked = model.stops.filter((stop) => progress.seen.learn.includes(stop.id)).length;
      const resume = walked && walked < model.stops.length ? progress.last?.step ?? 0 : 0;
      return go("learn", { step: view.screen === "recall" ? refresh[view.step] : resume });
    }
    go(mode);
  }

  function setStreetStep(i: number) {
    if (!street || !calls || view.prompt) return;
    const target = clamp(i, street.order.length);
    const furthest = street.indexOf(seen[street.route.r] ?? "");
    const maxSeen = Math.max(street.step, furthest);
    if (recall.store.predict && target > maxSeen) {
      const sp = streetPrompts(calls, street.route.r)
        .map((p) => ({ p, i: street.indexOf(p.key) }))
        .filter(({ i }) => i > maxSeen && i <= target)
        .sort((a, b) => a.i - b.i)
        .find(({ p }) => {
          const id = "street:" + street.route.r + ":" + p.key;
          return !skipped.current.has(id) && !recall.store.cards[id];
        });
      if (sp) {
        patch({
          sstep: sp.i - 1, playing: false,
          prompt: {
            kind: "street", id: "street:" + street.route.r + ":" + sp.p.key, route: street.route.r,
            sp: sp.p, answered: null, card: null, review: false, wasPlaying: view.playing,
          },
        });
        return;
      }
    }
    markStreet(street.route.r, street.order[Math.max(maxSeen, target)].key);
    patch({ sstep: target, playing: view.playing && target < street.order.length - 1 });
  }

  function markStreet(route: string, key: string) {
    setSeen((current) => ({ ...current, [route]: key }));
  }

  function changeStreet(update: Partial<View>) {
    if (!street || !calls) return;
    const v = { ...view, ...update };
    const rebuilt = buildStreetModel(calls, {
      route: street.route.r, step: 0, unfold: new Set(v.unfold), errOpen: new Set(v.errOpen), allErr: v.allErr,
    });
    if (rebuilt) patch({ ...update, sstep: carryStep(street, rebuilt), playing: false });
  }

  const tick = useEffectEvent(() => {
    if (street) setStreetStep(street.step + 1);
  });
  useEffect(() => {
    if (!view.playing || view.prompt) return;
    const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const timer = window.setInterval(() => tick(), reduced ? STREET_PLAY_MS_REDUCED : STREET_PLAY_MS);
    return () => window.clearInterval(timer);
  }, [view.playing, view.prompt]);

  function finishPrompt(opts?: { skipped?: boolean }) {
    const p = view.prompt;
    if (!p) return;
    if (opts?.skipped) skipped.current.add(p.id);
    if (p.review) return advanceReview(opts?.skipped ? null : p.answered?.ok ?? null);
    if (p.kind === "map") go("learn", { step: p.returnStep });
    if (p.kind === "street" && street) {
      const i = street.indexOf(p.sp.key);
      if (i >= 0) markStreet(street.route.r, p.sp.key);
      patch({ prompt: null, sstep: i >= 0 ? i : street.step, playing: p.wasPlaying && i < street.order.length - 1 });
    }
    if (p.kind === "stands") patch({ prompt: null });
  }

  function leaveMapPrompt() {
    const p = view.prompt;
    if (p?.kind !== "map") return;
    if (p.review) advanceReview(null);
    else go("learn", { step: p.returnStep - 1 });
  }

  /**
   * ← on a street prompt (R14): one hop back, without revealing the hidden hop or counting it
   * as skipped, so → asks again. Once answered, the hop is already shown: step back from it.
   */
  function leaveStreetPrompt() {
    const p = view.prompt;
    if (p?.kind !== "street" || p.review || !street) return;
    const i = street.indexOf(p.sp.key);
    const at = p.answered && i >= 0 ? i - 1 : street.step;
    patchPrompt(p.id, { prompt: null, sstep: Math.max(0, at), playing: false });
  }

  function answerMap() {
    const p = view.prompt;
    if (p?.kind !== "map" || p.answered || !p.sel.length) return;
    const expected = new Set(mapAnswer(model, p).map((a) => a.id));
    const ok = expected.size === p.sel.length && p.sel.every((id) => expected.has(id));
    patchPrompt(p.id, { prompt: { ...p, answered: { ok }, card: saveCard(p.id, ok) } });
  }

  function answerStreet(name: string) {
    const p = view.prompt;
    if (p?.kind !== "street" || p.answered || !calls || !street) return;
    const ok = name === calls.syms[p.sp.s].n;
    const i = street.indexOf(p.sp.key);
    if (i >= 0) markStreet(street.route.r, p.sp.key);
    patchPrompt(p.id, {
      sstep: i >= 0 ? i : street.step,
      prompt: { ...p, answered: { ok, choice: name }, card: saveCard(p.id, ok) },
    });
  }

  function answerPick() {
    const p = view.prompt;
    if (p?.kind !== "stands" || p.answered || !p.sel.length) return;
    const missed = p.chips.filter((x) => x.t && !p.sel.includes(x.r)).map((x) => x.r);
    const extra = p.chips.filter((x) => !x.t && p.sel.includes(x.r)).map((x) => x.r);
    const ok = !missed.length && !extra.length;
    // Chips judged right, picked or rightly left out: the line reads "N of <all chips> right".
    const right = p.chips.filter((x) => x.t === p.sel.includes(x.r)).length;
    patchPrompt(p.id, { prompt: { ...p, answered: { ok, right, missed, extra }, card: saveCard(p.id, ok) } });
  }

  function openPick(id: string) {
    const prompt = pickPrompt(id);
    if (!prompt) return;
    if (view.screen === "stands" && !view.prompt && view.sym === id) {
      // From the stack it veils: Back lifts the veil, and the stack keeps its own way back.
      go("stands", { sym: id, from: view.from, ret: view.ret }, { prompt: { ...prompt, inStack: true } });
      return;
    }
    go("stands", { sym: id, from: view.route, ret: view.route ? null : retHere() }, { prompt });
  }

  function finish() {
    mark("learn", "recap", model.stops.length - 1);
    go("done");
  }

  function clearQuestion() {
    setQuestion(null);
    goRet(questionBack.current);
  }

  /** → (and the footers' next button): a step on, and past the last step, what "Done" does. */
  function next() {
    if (view.prompt?.kind === "map") {
      if (view.prompt.answered || !view.prompt.sel.length) finishPrompt({ skipped: !view.prompt.answered });
      else answerMap();
    } else if (view.prompt?.kind === "street" || view.prompt?.kind === "stands") {
      if (view.prompt.answered) finishPrompt();
    } else if (street) {
      setStreetStep(street.step + 1);
    } else if (view.screen === "learn") {
      const p = prompts.find((entry) => entry.at === model.stops[view.step]?.id);
      const id = p ? "map:" + p.ch : "";
      if (p && recall.store.predict && !skipped.current.has(id) && !recall.store.cards[id]) {
        go("predict", {}, { prompt: mapPrompt(p.ch) });
      } else if (view.step < model.stops.length - 1) go("learn", { step: view.step + 1 });
      else finish();
    } else if (view.screen === "recall" || view.screen === "changes") {
      const steps = view.screen === "recall" ? refresh.length : model.changes?.steps.length ?? 0;
      if (view.step < steps - 1) go(view.screen, { step: view.step + 1 });
      else go("home");
    } else if (view.screen === "ask") {
      if (view.step < (question?.steps.length ?? 0) - 1) go("ask", { step: view.step + 1 });
      else clearQuestion();
    } else if (view.screen === "review" && !reviewLoading) {
      go("recall", { step: 0 });
    }
  }

  /** ←: a step back. A review card stays put (its Skip is explicit); a prompt goes back without its answer. */
  function prev() {
    if (view.prompt?.review) return;
    if (view.prompt?.kind === "map") leaveMapPrompt();
    else if (view.prompt?.kind === "street") leaveStreetPrompt();
    else if (street) setStreetStep(street.step - 1);
    else if (view.step > 0 && (view.screen === "learn" || view.screen === "recall" || view.screen === "changes" || view.screen === "ask")) {
      go(view.screen, { step: view.step - 1 });
    }
  }

  function openAnswer(id: string, back: Ret | null = retHere()) {
    const answer = answerState(id, back);
    if (answer) go("answer", {}, { answer });
  }

  async function checkAnswer() {
    const a = view.answer;
    if (!a || a.busy) return;
    if (a.answer.trim().length < 15) return patch({ answer: { ...a, tried: true } });
    requests.current.grade?.abort();
    const controller = new AbortController();
    requests.current.grade = controller;
    patch({ answer: { ...a, busy: true, tried: true, failure: null, result: null } });
    try {
      const result = await gradeAnswer(repoId, a.q.id, a.answer.trim(), controller.signal);
      if (controller.signal.aborted) return;
      if (result.ok) setGraderOffline(false);
      else if (result.error === "unavailable") setGraderOffline(true);
      patch({ answer: { ...a, busy: false, tried: true, result, failure: null } });
    } catch (err) {
      if (controller.signal.aborted) return;
      const failure = gradeFailure(
        err instanceof TourApiError ? { status: err.status, code: err.code } : null, isTimeout(err),
      );
      if (graderDown(failure)) setGraderOffline(true);
      patch({ answer: { ...a, busy: false, tried: true, failure, result: null } });
    }
  }

  async function ask(q: string) {
    if (view.screen !== "ask" && view.screen !== "state") questionBack.current = retHere();
    go("state", { state: "asking" });
    requests.current.ask?.abort();
    const controller = new AbortController();
    requests.current.ask = controller;
    setAsking(true);
    try {
      const result = await askTour(repoId, q, controller.signal);
      if (controller.signal.aborted) return;
      setQuestion(result);
      if (result.steps.length) go("ask", { step: 0 });
      else go("state", { state: "nomatch" });
    } catch (err) {
      if (controller.signal.aborted) return;
      if (err instanceof TourApiError && err.code === "quota_exceeded") go("state", { state: "quota" });
      else if (err instanceof TourApiError && err.code === "search_unavailable") {
        setSearchReason(err.reason);
        go("state", { state: "nosearch" });
      }
      else {
        go("home");
        const failure = describeFailure(err);
        notify.error(failure.title, { description: failure.body });
      }
    }
  }

  const readHash = useEffectEvent((force: boolean) => {
    hashRead.current = true;
    const hash = window.location.hash;
    if (!force && hash === handledHash.current) return;
    handledHash.current = hash;
    const t = parseHash(hash);
    if (t.screen === "stage") {
      if (model.stages[t.stage]) go("stage", { stage: t.stage }, {}, true);
      else go("home", {}, {}, true);
    } else if (t.screen === "street") go("street", { route: t.route }, {}, true);
    else if (t.screen === "stands") {
      const isSymbol = t.ref.includes("::");
      go("stands", isSymbol ? { sym: t.ref } : { file: t.ref }, {}, true);
    } else if (t.screen === "predict") {
      const prompt = mapPrompt(t.ch);
      go(prompt ? "predict" : "learn", {}, { prompt }, true);
    } else if (t.screen === "answer") {
      const answer = answerState(t.card, { screen: "deck", label: "Questions" });
      go("answer", {}, { answer }, true);
    } else if (t.screen === "review") {
      setReviewLoading(true);
      go("review", {}, {}, true);
    } else if ("step" in t) {
      if (t.screen === "ask" && !question) go("home", {}, {}, true);
      else go(t.screen, { step: t.step }, {}, true);
    } else go(t.screen, {}, {}, true);
  });

  useEffect(() => {
    const frame = window.requestAnimationFrame(() => readHash(false));
    const change = () => readHash(true);
    window.addEventListener("hashchange", change);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("hashchange", change);
    };
  }, []);

  // The URL names what is on screen. go() pushes a hash for each move; this corrects the
  // rest in place: a hash that led nowhere (`#ask/2` after a reload, an unknown stage) and
  // any view a hash can't produce, such as a prompt that outlived its screen.
  useEffect(() => {
    if (!hashRead.current) return;
    const hash = hashOf(view);
    if (hash && window.location.hash !== "#" + hash) {
      window.history.replaceState(null, "", "#" + hash);
      handledHash.current = window.location.hash;
    }
  }, [view]);

  const alignToModel = useEffectEvent(() => {
    if (view.screen === "answer" && !view.answer) readHash(true);
    if (view.screen === "stage" && view.stage && !model.stages[view.stage]) go("home");
    if (view.screen === "learn" && view.step >= model.stops.length) go("learn", { step: view.step });
    if (view.screen === "recall" && view.step >= refresh.length) go("recall", { step: view.step });
    if (view.screen === "changes" && view.step >= (model.changes?.steps.length ?? 0)) go("changes", { step: view.step });
  });
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => alignToModel());
    return () => window.cancelAnimationFrame(frame);
  }, [model]);

  useEffect(() => {
    const pending = requests.current;
    return () => {
      pending.ask?.abort();
      pending.grade?.abort();
    };
  }, []);

  const ctx: TourCtx = {
    repoId, model, view, progress, recall, calls, callsStatus, picks, question, asking, searchReason, textStatus: model.text.status,
    textStalled: text.stalled, phone, menuOpen: menu !== null, refresh, refreshRanked, graderOffline,
    stageName, go, patch, next, prev, startMode, finish,
    restart: () => {
      skipped.current.clear();
      updateProgress((p) => ({ ...p, seen: { ...p.seen, learn: [] }, last: null }));
      go("learn");
    },
    toggleReady: (id) => updateProgress((p) => ({ ...p, ready: toggle(p.ready, id) })),
    toggleHint: (id) => patch({ openHints: toggle(view.openHints, id) }),
    ask, clearQuestion,
    openMenu: (anchor) => setMenu(menu === anchor ? null : anchor),
    toast: (message) => { notify(message); },
    handoff: (to, prompt) => {
      if (to === "chat" && prompt) setChatPrefill(repoId, prompt);
      router.push("/repo/" + encodeURIComponent(repoId) + "/" + to);
    },
    retryText: () => { void text.retry().then((ok) => { if (!ok) notify.error("Couldn’t start the explanations. Try again shortly."); }); },
    recheckText: text.recheck,
    retryCalls, goRet, retHere, answerMap,
    toggleStage: (id) => {
      const p = view.prompt;
      if (p?.kind === "map" && !p.answered && p.at !== id && id !== "client") {
        patchPrompt(p.id, { prompt: { ...p, sel: toggle(p.sel, id) } });
      }
    },
    finishPrompt, leaveMapPrompt, answerStreet,
    predictOff: () => {
      recall.update((store) => ({ ...store, predict: false }));
      // Only a predict prompt goes (R15): a review card and a blast-radius pick stay on screen.
      const p = view.prompt;
      if (p && !p.review && p.kind !== "stands") finishPrompt({ skipped: !p.answered });
    },
    togglePickChip: (r) => {
      const p = view.prompt;
      if (p?.kind === "stands" && !p.answered) patchPrompt(p.id, { prompt: { ...p, sel: toggle(p.sel, r) } });
    },
    answerPick, openPick, startReview, openAnswer,
    setAnswerText: (answer) => { if (view.answer && !view.answer.busy) patch({ answer: { ...view.answer, answer } }); },
    checkAnswer,
    decide: (ok) => {
      const a = view.answer;
      if (!a) return;
      saveCard(a.q.id, ok);
      // A deck question is "ready" once answered with "Got it" (spec §10); "Not yet" takes that back.
      const deckId = a.q.deck?.id;
      if (deckId) {
        updateProgress((p) => ({
          ...p,
          ready: ok ? (p.ready.includes(deckId) ? p.ready : [...p.ready, deckId]) : p.ready.filter((x) => x !== deckId),
        }));
      }
      if (a.review) advanceReview(ok);
      else goRet(a.back);
    },
    gradable: (id) => !!gradeQuestion(model, id)?.cites.length,
    setStreetStep,
    togglePlay: () => {
      if (!street || view.prompt) return;
      if (street.step === street.order.length - 1 && !view.playing) patch({ sstep: 0, playing: true });
      else patch({ playing: !view.playing });
    },
    toggleUnfold: () => { if (street) changeStreet({ unfold: toggle(view.unfold, street.current.key) }); },
    toggleErr: () => { if (street) changeStreet({ errOpen: toggle(view.errOpen, street.current.key) }); },
    toggleAllErr: () => changeStreet({ allErr: !view.allErr }),
  };
  return { ctx, menu, closeMenu: () => setMenu(null), reviewLoading, street };
}
