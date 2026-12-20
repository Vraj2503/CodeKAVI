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
import { gradeQuestion, pickChips, pickFor, picksOf, streetPrompts } from "@/lib/tour/practice";
import { dueCards, mapAnswer, mapPrompts, parseCard, record } from "@/lib/tour/recall";
import type { QuestionTour, TourModel } from "@/lib/tour/types";
import {
  hashOf, initialView, parseHash, type AnswerState, type PromptState, type Ret, type ReviewState, type Screen, type View,
} from "@/lib/tour/view";
import type { GoOptions, TourCtx } from "./context";
import { useProgress, useRecall, useTourCalls } from "./useTourData";

const CALL_SCREENS: readonly Screen[] = ["learn", "stage", "follow", "street", "stands", "review"];
const toggle = (list: string[], value: string) => list.includes(value) ? list.filter((x) => x !== value) : [...list, value];
const clamp = (i: number, len: number) => Math.max(0, Math.min(len - 1, i));

export function useTourWalk(repoId: string, model: TourModel, phone: boolean, retryText: () => Promise<boolean>) {
  const router = useRouter();
  const { user } = useAuth();
  const [view, setView] = useState(initialView);
  const [question, setQuestion] = useState<QuestionTour | null>(null);
  const [asking, setAsking] = useState(false);
  const [menu, setMenu] = useState<HTMLElement | null>(null);
  const [reviewLoading, setReviewLoading] = useState(false);
  const [progress, updateProgress] = useProgress(repoId);
  const fullName = (model.repo.owner + "/" + model.repo.name).toLowerCase();
  const repoKey = model.repo.sha ? fullName + "@" + model.repo.sha : fullName;
  const recall = useRecall(repoId, repoKey, user?.id ?? null);
  const requests = useRef<{ ask?: AbortController; grade?: AbortController }>({});
  const questionBack = useRef<Ret | null>(null);
  const streetPositions = useRef(new Map<string, number>());
  const handledHash = useRef("");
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
  const refresh = useMemo(() => model.stops.flatMap((stop, i) => stop.id === "recap" ? [] : [i]), [model.stops]);
  const prompts = useMemo(() => mapPrompts(model), [model]);

  const street = useMemo(() => {
    if (!calls || view.screen !== "street" || !view.route) return null;
    const next = buildStreetModel(calls, {
      route: view.route, step: view.sstep, unfold: new Set(view.unfold), errOpen: new Set(view.errOpen),
      allErr: view.allErr, reveal: recall.store.predict, highlight: view.hl,
    });
    if (!next?.reveal) return next;
    return { ...next, maxSeen: Math.max(next.step, next.indexOf(seen[view.route] ?? "")) };
  }, [calls, view.screen, view.route, view.sstep, view.unfold, view.errOpen, view.allErr, view.hl, recall.store.predict, seen]);

  function patch(update: Partial<View>) {
    setView((current) => ({ ...current, ...update }));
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

  function pickPrompt(id: string, review = false): PromptState | null {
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

  function answerMap() {
    const p = view.prompt;
    if (p?.kind !== "map" || p.answered || !p.sel.length) return;
    const expected = new Set(mapAnswer(model, p).map((a) => a.id));
    const ok = expected.size === p.sel.length && p.sel.every((id) => expected.has(id));
    patch({ prompt: { ...p, answered: { ok }, card: saveCard(p.id, ok) } });
  }

  function answerStreet(name: string) {
    const p = view.prompt;
    if (p?.kind !== "street" || p.answered || !calls || !street) return;
    const ok = name === calls.syms[p.sp.s].n;
    const i = street.indexOf(p.sp.key);
    if (i >= 0) markStreet(street.route.r, p.sp.key);
    patch({ sstep: i >= 0 ? i : street.step, prompt: { ...p, answered: { ok, choice: name }, card: saveCard(p.id, ok) } });
  }

  function answerPick() {
    const p = view.prompt;
    if (p?.kind !== "stands" || p.answered || !p.sel.length) return;
    const missed = p.chips.filter((x) => x.t && !p.sel.includes(x.r)).map((x) => x.r);
    const extra = p.chips.filter((x) => !x.t && p.sel.includes(x.r)).map((x) => x.r);
    const ok = !missed.length && !extra.length;
    const right = p.sel.length - extra.length;
    patch({ prompt: { ...p, answered: { ok, right, missed, extra }, card: saveCard(p.id, ok) } });
  }

  function openPick(id: string) {
    const prompt = pickPrompt(id);
    if (prompt) go("stands", { sym: id, from: view.route, ret: view.route ? null : retHere() }, { prompt });
  }

  function finish() {
    mark("learn", "recap", model.stops.length - 1);
    go("done");
  }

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
    } else if (view.screen === "recall" || view.screen === "changes" || view.screen === "ask") {
      go(view.screen, { step: view.step + 1 });
    }
  }

  function prev() {
    if (view.prompt?.kind === "map") leaveMapPrompt();
    else if (view.prompt?.kind === "street") finishPrompt({ skipped: !view.prompt.answered });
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
      if (!controller.signal.aborted) patch({ answer: { ...a, busy: false, tried: true, result, failure: null } });
    } catch (err) {
      if (controller.signal.aborted) return;
      const failure = err instanceof TourApiError && err.code === "quota_exceeded" ? "quota"
        : err instanceof TourApiError && err.status === 429 ? "rate" : isTimeout(err) ? "timeout" : "network";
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
      else {
        go("home");
        const failure = describeFailure(err);
        notify.error(failure.title, { description: failure.body });
      }
    }
  }

  const readHash = useEffectEvent((force: boolean) => {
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
    repoId, model, view, progress, recall, calls, callsStatus, picks, question, asking, textStatus: model.text.status,
    phone, menuOpen: menu !== null, refresh, stageName, go, patch, next, prev, startMode, finish,
    restart: () => {
      skipped.current.clear();
      updateProgress((p) => ({ ...p, seen: { ...p.seen, learn: [] }, last: null }));
      go("learn");
    },
    toggleReady: (id) => updateProgress((p) => ({ ...p, ready: toggle(p.ready, id) })),
    toggleHint: (id) => patch({ openHints: toggle(view.openHints, id) }),
    ask, clearQuestion: () => { setQuestion(null); goRet(questionBack.current); },
    openMenu: (anchor) => setMenu(menu === anchor ? null : anchor),
    toast: (message) => { notify(message); },
    handoff: (to, prompt) => {
      if (to === "chat" && prompt) setChatPrefill(repoId, prompt);
      router.push("/repo/" + encodeURIComponent(repoId) + "/" + to);
    },
    retryText: () => { void retryText().then((ok) => { if (!ok) notify.error("Couldn’t start the explanations. Try again shortly."); }); },
    retryCalls, goRet, retHere, answerMap,
    toggleStage: (id) => {
      const p = view.prompt;
      if (p?.kind === "map" && !p.answered && p.at !== id && id !== "client") patch({ prompt: { ...p, sel: toggle(p.sel, id) } });
    },
    finishPrompt, leaveMapPrompt, answerStreet,
    predictOff: () => {
      recall.update((store) => ({ ...store, predict: false }));
      if (view.prompt) finishPrompt({ skipped: !view.prompt.answered });
    },
    togglePickChip: (r) => {
      const p = view.prompt;
      if (p?.kind === "stands" && !p.answered) patch({ prompt: { ...p, sel: toggle(p.sel, r) } });
    },
    answerPick, openPick, startReview, openAnswer,
    setAnswerText: (answer) => { if (view.answer && !view.answer.busy) patch({ answer: { ...view.answer, answer } }); },
    checkAnswer,
    decide: (ok) => {
      if (!view.answer) return;
      saveCard(view.answer.q.id, ok);
      if (view.answer.review) advanceReview(ok);
      else goRet(view.answer.back);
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
