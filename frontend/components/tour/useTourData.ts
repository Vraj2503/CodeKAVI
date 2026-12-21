"use client";

/**
 * The tour's data: the model (polled while its prose is being written), the call traces
 * (fetched once, when a screen needs them), recall cards (server first, this device as the
 * fallback) and walk progress (this device).
 *
 * TourView is client-only (`next/dynamic` with `ssr: false`), so initial state may read
 * storage directly.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { describeFailure, isAbort, type HumanFailure } from "@/lib/errors";
import {
  fetchRecall,
  fetchTour,
  fetchTourCalls,
  retryTourText,
  saveRecall,
  SLOW_MS,
  TourApiError,
} from "@/lib/tour/api";
import { emptyStore, normalizeStore } from "@/lib/tour/recall";
import type { CallsData, RecallStore, TourModel } from "@/lib/tour/types";

/* ── The model ──────────────────────────────────────────────────────── */

export type ModelStatus = "loading" | "reanalyzing" | "ready" | "error";

export interface TourModelState {
  status: ModelStatus;
  model: TourModel | null;
  failure: HumanFailure | null;
  /** Still loading after SLOW_MS. */
  slow: boolean;
  /** The prose was still pending when polling gave up (TEXT_POLL_LIMIT_MS): `recheck` looks again. */
  stalled: boolean;
  retry: () => void;
  /** Ask the server to write the prose again after it failed. */
  retryText: () => Promise<boolean>;
  /** Poll for the prose again after polling gave up. */
  recheck: () => void;
}

/**
 * Poll delays while the prose is written (a first run took 220–230 s in testing), and while a
 * repo re-analyses. A failed poll waits its turn and tries again; it doesn't stop polling.
 */
const TEXT_POLL_MS = [4000, 6000, 8000, 10000, 15000];
const REANALYZE_POLL_MS = [2000, 4000, 8000, 15000, 30000];
/** Stop polling for prose after this long: the server calls a pending job stale at 5 min. */
const TEXT_POLL_LIMIT_MS = 6 * 60_000;

export function useTourModel(repoId: string): TourModelState {
  const [state, setState] = useState<Omit<TourModelState, "retry" | "retryText" | "recheck">>({
    status: "loading",
    model: null,
    failure: null,
    slow: false,
    stalled: false,
  });
  const abortRef = useRef<AbortController | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const slowRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const attemptRef = useRef(0);
  const pollStartRef = useRef(0);
  /** The model on screen has pending prose, so a failed poll should be tried again. */
  const pendingRef = useRef(false);
  const loadRef = useRef<() => void>(() => {});

  const load = useCallback(() => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    if (slowRef.current) clearTimeout(slowRef.current);
    slowRef.current = setTimeout(() => {
      if (!controller.signal.aborted) setState((s) => (s.model ? s : { ...s, slow: true }));
    }, SLOW_MS);

    /** The next prose poll, backing off; past the limit, say so instead of polling on. */
    const pollText = () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      if (!pollStartRef.current) pollStartRef.current = Date.now();
      if (Date.now() - pollStartRef.current >= TEXT_POLL_LIMIT_MS) {
        setState((s) => ({ ...s, stalled: true }));
        return;
      }
      const delay = TEXT_POLL_MS[Math.min(attemptRef.current, TEXT_POLL_MS.length - 1)];
      attemptRef.current += 1;
      timerRef.current = setTimeout(() => loadRef.current(), delay);
    };

    fetchTour(repoId, controller.signal)
      .then((model) => {
        if (controller.signal.aborted) return;
        if (slowRef.current) clearTimeout(slowRef.current);
        setState({ status: "ready", model, failure: null, slow: false, stalled: false });
        pendingRef.current = model.text.status === "pending";
        if (pendingRef.current) {
          pollText();
        } else {
          attemptRef.current = 0;
          pollStartRef.current = 0;
        }
      })
      .catch((err: unknown) => {
        if (isAbort(err) || controller.signal.aborted) return;
        if (slowRef.current) clearTimeout(slowRef.current);
        if (err instanceof TourApiError && err.status === 202) {
          const delay = REANALYZE_POLL_MS[Math.min(attemptRef.current, REANALYZE_POLL_MS.length - 1)];
          attemptRef.current += 1;
          setState((s) => ({ ...s, status: "reanalyzing", failure: null, slow: false }));
          timerRef.current = setTimeout(() => loadRef.current(), delay);
          return;
        }
        const failure = describeFailure(err, "the tour");
        console.warn("Tour failed:", failure.detail);
        // A failed poll keeps the tour on screen and polls again; only a first load turns into an error.
        setState((s) =>
          s.model ? { ...s, slow: false } : { status: "error", model: null, failure, slow: false, stalled: false },
        );
        if (pendingRef.current) pollText();
      });
  }, [repoId]);

  useEffect(() => {
    attemptRef.current = 0;
    pollStartRef.current = 0;
    pendingRef.current = false;
    loadRef.current = load;
    load();
    return () => {
      abortRef.current?.abort();
      if (timerRef.current) clearTimeout(timerRef.current);
      if (slowRef.current) clearTimeout(slowRef.current);
    };
  }, [load]);

  const retry = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    attemptRef.current = 0;
    pollStartRef.current = 0;
    pendingRef.current = false;
    setState({ status: "loading", model: null, failure: null, slow: false, stalled: false });
    loadRef.current();
  }, []);

  const retryText = useCallback(async () => {
    try {
      await retryTourText(repoId);
    } catch (err) {
      if (!isAbort(err)) console.warn("Tour prose retry failed:", describeFailure(err).detail);
      return false;
    }
    if (timerRef.current) clearTimeout(timerRef.current);
    attemptRef.current = 0;
    pollStartRef.current = Date.now();
    pendingRef.current = true;
    setState((s) =>
      s.model
        ? { ...s, stalled: false, model: { ...s.model, text: { status: "pending", since: Date.now() / 1000 } } }
        : s,
    );
    timerRef.current = setTimeout(() => loadRef.current(), TEXT_POLL_MS[0]);
    return true;
  }, [repoId]);

  const recheck = useCallback(() => {
    if (timerRef.current) clearTimeout(timerRef.current);
    attemptRef.current = 0;
    pollStartRef.current = Date.now();
    setState((s) => ({ ...s, stalled: false }));
    loadRef.current();
  }, []);

  return { ...state, retry, retryText, recheck };
}

/* ── Call traces ────────────────────────────────────────────────────── */

export type CallsStatus = "idle" | "loading" | "ready" | "missing" | "error";

export interface TourCallsState {
  status: CallsStatus;
  data: CallsData | null;
  retry: () => void;
}

/**
 * Fetched once, the first time `want` is true. A record analysed before call traces
 * existed answers 404 `calls_unavailable`: that is `missing`, not an error.
 */
export function useTourCalls(repoId: string, want: boolean, available: boolean, modelKey: string): TourCallsState {
  const [state, setState] = useState<{ key: string; status: CallsStatus; data: CallsData | null } | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [started, setStarted] = useState(false);
  if (want && !started) setStarted(true);
  const key = `${repoId}:${modelKey}:${attempt}`;

  useEffect(() => {
    if (!started || !available) return;
    const controller = new AbortController();
    fetchTourCalls(repoId, controller.signal)
      .then((data) => {
        if (controller.signal.aborted) return;
        setState(data ? { key, status: "ready", data } : { key, status: "missing", data: null });
      })
      .catch((err: unknown) => {
        if (isAbort(err) || controller.signal.aborted) return;
        console.warn("Tour call traces failed:", describeFailure(err).detail);
        setState({ key, status: "error", data: null });
      });
    return () => controller.abort();
  }, [repoId, started, available, key]);

  const retry = useCallback(() => {
    setStarted(true);
    setAttempt((a) => a + 1);
  }, []);

  const current = state?.key === key ? state : null;
  const status = !available ? "missing" : current?.status ?? (started || want ? "loading" : "idle");
  return { status, data: current?.data ?? null, retry };
}

/* ── Recall cards ───────────────────────────────────────────────────── */

export interface RecallState {
  store: RecallStore;
  /** False when neither the server nor this browser can keep cards: progress lasts this visit. */
  persist: boolean;
  /** The server copy has been read (or given up on). */
  ready: boolean;
  update: (fn: (s: RecallStore) => RecallStore) => void;
}

const SAVE_DEBOUNCE_MS = 800;

function readLocal(key: string): { store: RecallStore | null; ok: boolean } {
  try {
    const raw = window.localStorage.getItem(key);
    return { store: raw ? normalizeStore(JSON.parse(raw)) : null, ok: true };
  } catch {
    return { store: null, ok: false };
  }
}

function writeLocal(key: string, store: RecallStore): boolean {
  try {
    window.localStorage.setItem(key, JSON.stringify(store));
    return true;
  } catch {
    return false;
  }
}

export function useRecall(repoId: string, repoKey: string, userId: string | null): RecallState {
  const localKey = `codekavi-recall-${userId ?? "browser"}-${repoKey}`;
  const [state, setState] = useState(() => {
    const local = localKey ? readLocal(localKey) : { store: null, ok: true };
    return { store: local.store ?? emptyStore(), localOk: local.ok, server: false, ready: false };
  });
  const storeRef = useRef(state.store);
  const serverRef = useRef(false);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingSave = useRef<RecallStore | null>(null);
  const writes = useRef(Promise.resolve());
  const [trackedKey, setTrackedKey] = useState(localKey);

  if (localKey !== trackedKey) {
    setTrackedKey(localKey);
    const local = localKey ? readLocal(localKey) : { store: null, ok: true };
    setState({ store: local.store ?? emptyStore(), localOk: local.ok, server: false, ready: false });
  }

  useEffect(() => {
    storeRef.current = state.store;
  }, [state.store]);

  const save = useCallback((store: RecallStore) => {
    writes.current = writes.current.then(async () => {
      try {
        await saveRecall(repoId, store);
      } catch (err) {
        console.warn("Recall cards failed to save:", describeFailure(err).detail);
      }
    });
  }, [repoId]);

  useEffect(() => {
    const controller = new AbortController();
    serverRef.current = false;
    fetchRecall(repoId, controller.signal)
      .then(({ persist, store }) => {
        if (controller.signal.aborted) return;
        serverRef.current = persist;
        const fromServer = store ? normalizeStore(store) : emptyStore();
        const local = storeRef.current;
        const merged = { ...fromServer, predict: store ? fromServer.predict : local.predict };
        let changed = false;
        for (const [id, card] of Object.entries(local.cards)) {
          const remote = merged.cards[id];
          if (!remote || (card.history.at(-1)?.t ?? 0) > (remote.history.at(-1)?.t ?? 0)) {
            merged.cards[id] = card;
            changed = true;
          }
        }
        storeRef.current = merged;
        const localOk = writeLocal(localKey, merged);
        setState({ store: merged, localOk, server: persist, ready: true });
        if (persist && (changed || (!store && !local.predict))) save(merged);
      })
      .catch((err: unknown) => {
        if (isAbort(err) || controller.signal.aborted) return;
        console.warn("Recall cards failed to load:", describeFailure(err).detail);
        setState((s) => ({ ...s, ready: true }));
      });
    return () => controller.abort();
  }, [repoId, localKey, save]);

  useEffect(() => () => {
    if (saveTimer.current) clearTimeout(saveTimer.current);
    if (pendingSave.current) save(pendingSave.current);
    pendingSave.current = null;
  }, [localKey, save]);

  const update = useCallback(
    (fn: (s: RecallStore) => RecallStore) => {
      const next = fn(storeRef.current);
      storeRef.current = next;
      const localOk = writeLocal(localKey, next);
      setState((s) => ({ ...s, store: next, localOk }));
      if (serverRef.current) {
        if (saveTimer.current) clearTimeout(saveTimer.current);
        pendingSave.current = next;
        saveTimer.current = setTimeout(() => {
          pendingSave.current = null;
          save(next);
        }, SAVE_DEBOUNCE_MS);
      }
    },
    [localKey, save],
  );

  return { store: state.store, persist: state.localOk || state.server, ready: state.ready, update };
}

/* ── Walk progress (this device) ────────────────────────────────────── */

export interface Progress {
  seen: { learn: string[]; recall: string[]; changes: string[] };
  /** Deck questions marked "I can answer this". */
  ready: string[];
  last: { mode: "learn"; step: number } | null;
}

const emptyProgress = (): Progress => ({
  seen: { learn: [], recall: [], changes: [] },
  ready: [],
  last: null,
});

function readProgress(key: string): Progress {
  try {
    const raw = window.localStorage.getItem(key);
    if (!raw) return emptyProgress();
    const p = JSON.parse(raw) as Partial<Progress>;
    const strs = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
    const seen = (p.seen ?? {}) as Partial<Progress["seen"]>;
    const last =
      p.last && typeof p.last === "object" && typeof p.last.step === "number"
        ? { mode: "learn" as const, step: p.last.step }
        : null;
    return {
      seen: { learn: strs(seen.learn), recall: strs(seen.recall), changes: strs(seen.changes) },
      ready: strs(p.ready),
      last,
    };
  } catch {
    return emptyProgress();
  }
}

export function useProgress(repoId: string): [Progress, (fn: (p: Progress) => Progress) => void] {
  const key = `codekavi-tour-progress-${repoId}`;
  const [progress, setProgress] = useState(() => readProgress(key));
  const update = useCallback(
    (fn: (p: Progress) => Progress) => {
      setProgress((p) => {
        const next = fn(p);
        return next;
      });
    },
    [],
  );
  useEffect(() => {
    try {
      window.localStorage.setItem(key, JSON.stringify(progress));
    } catch {
      /* private window: progress lasts this visit */
    }
  }, [key, progress]);
  return [progress, update];
}

export const resetProgress = emptyProgress;
