/**
 * Fetchers for the tour (backend/rune/routes/tour.py).
 *
 * Every request carries a 45 s deadline (DESIGN.md §8); a timeout surfaces as the
 * `TimeoutError` `describeFailure()` recognises. Server-written messages are kept
 * for logs only: the UI maps `code` to its own copy.
 */

import { getAuthHeaders } from "@/lib/api";
import { ApiError } from "@/lib/errors";
import type {
  CallsData,
  GradeResult,
  QuestionTour,
  RecallStore,
  TextStatus,
  TourModel,
} from "./types";

export const REQUEST_TIMEOUT_MS = 45_000;
/** When a slow request earns a "taking longer than usual" line. */
export const SLOW_MS = 12_000;

/** An ApiError that also carries the backend's machine-readable `error` code, and its `reason` when it sends one. */
export class TourApiError extends ApiError {
  readonly code: string;
  /** Why, for codes that have several causes: search_unavailable sends indexing, failed, empty, not_indexed or unavailable. */
  readonly reason: string;

  constructor(status: number, detail: string, code: string, reason = "") {
    super(status, detail);
    this.name = "TourApiError";
    this.code = code;
    this.reason = reason;
  }
}

/** The caller's signal and our deadline, whichever fires first. */
function withDeadline(signal: AbortSignal | undefined, ms: number): AbortSignal {
  const deadline = AbortSignal.timeout(ms);
  if (!signal) return deadline;
  if (typeof AbortSignal.any === "function") return AbortSignal.any([signal, deadline]);
  const ctrl = new AbortController();
  const relay = (s: AbortSignal) => () => ctrl.abort(s.reason);
  if (signal.aborted) ctrl.abort(signal.reason);
  signal.addEventListener("abort", relay(signal), { once: true });
  deadline.addEventListener("abort", relay(deadline), { once: true });
  return ctrl.signal;
}

async function request<T>(
  path: string,
  init: RequestInit & { signal?: AbortSignal } = {},
): Promise<T> {
  const auth = await getAuthHeaders();
  const res = await fetch(`/api${path}`, {
    ...init,
    headers: {
      ...auth,
      ...(init.body ? { "Content-Type": "application/json" } : {}),
      ...(init.headers || {}),
    },
    signal: withDeadline(init.signal ?? undefined, REQUEST_TIMEOUT_MS),
  });
  // 202 is the analysis being redone (session.py raises it while the record reloads): `res.ok`
  // is true for it, but its body is `{detail: {status}}`, not the payload asked for.
  if (res.status === 202) throw new TourApiError(202, "", "reanalyzing");
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as {
      detail?: unknown;
    };
    const detail = body.detail;
    let code = "";
    let text = "";
    let reason = "";
    if (detail && typeof detail === "object") {
      const d = detail as { error?: unknown; message?: unknown; reason?: unknown };
      code = typeof d.error === "string" ? d.error : "";
      text = typeof d.message === "string" ? d.message : "";
      reason = typeof d.reason === "string" ? d.reason : "";
    } else if (typeof detail === "string") {
      text = detail;
    }
    throw new TourApiError(res.status, text, code, reason);
  }
  return (await res.json()) as T;
}

const enc = encodeURIComponent;

export function fetchTour(repoId: string, signal?: AbortSignal): Promise<TourModel> {
  return request<TourModel>(`/tour/${enc(repoId)}`, { signal });
}

export function retryTourText(
  repoId: string,
  signal?: AbortSignal,
): Promise<{ text: TextStatus }> {
  return request(`/tour/${enc(repoId)}/text`, { method: "POST", signal });
}

/** Call traces, or null when this analysis predates them (404 `calls_unavailable`). */
export async function fetchTourCalls(
  repoId: string,
  signal?: AbortSignal,
): Promise<CallsData | null> {
  try {
    return await request<CallsData>(`/tour/${enc(repoId)}/calls`, { signal });
  } catch (err) {
    if (err instanceof TourApiError && err.status === 404 && err.code === "calls_unavailable") {
      return null;
    }
    throw err;
  }
}

export function askTour(
  repoId: string,
  question: string,
  signal?: AbortSignal,
): Promise<QuestionTour> {
  return request<QuestionTour>(`/tour/${enc(repoId)}/ask`, {
    method: "POST",
    body: JSON.stringify({ question }),
    signal,
  });
}

export function gradeAnswer(
  repoId: string,
  card: string,
  answer: string,
  signal?: AbortSignal,
): Promise<GradeResult> {
  return request<GradeResult>(`/tour/${enc(repoId)}/grade`, {
    method: "POST",
    body: JSON.stringify({ card, answer }),
    signal,
  });
}

export function fetchRecall(
  repoId: string,
  signal?: AbortSignal,
): Promise<{ persist: boolean; store: RecallStore | null }> {
  return request(`/tour/${enc(repoId)}/recall`, { signal });
}

export function saveRecall(
  repoId: string,
  store: RecallStore,
  signal?: AbortSignal,
): Promise<{ persist: boolean }> {
  return request(`/tour/${enc(repoId)}/recall`, {
    method: "PUT",
    body: JSON.stringify(store),
    signal,
  });
}
