/**
 * Spaced recall (A2) and the predict prompts' shared helpers (A1), ported from
 * docs/mockups/v2/recall.js.
 *
 * Schedule: wrong → back in 1 day; right → 3 days, then 7; right after the week →
 * retired ("learned"). A card moves up only once it is due: a right answer before
 * then keeps its date (walking Learn twice in a sitting can't retire a card). A
 * miss always counts.
 *
 * Card ids: `map:<chapter index>` · `street:<route>:<hop key>` · `stands:<symbol id>` ·
 * `why:<deck id>` · `why:stop:<stop id>`.
 */

import type { RecallCard, RecallStore, SystemEdge, TourModel } from "./types";

export const DAY = 86_400_000;

export function emptyStore(): RecallStore {
  return { v: 1, cards: {}, predict: true };
}

/** Coerce whatever storage held into a valid store (drops malformed cards). */
export function normalizeStore(raw: unknown): RecallStore {
  const out = emptyStore();
  if (!raw || typeof raw !== "object") return out;
  const r = raw as Partial<RecallStore>;
  if (typeof r.predict === "boolean") out.predict = r.predict;
  if (r.cards && typeof r.cards === "object") {
    for (const [id, c] of Object.entries(r.cards)) {
      if (!c || typeof c !== "object") continue;
      const box = Number((c as RecallCard).box);
      const due = (c as RecallCard).due;
      const history = Array.isArray((c as RecallCard).history)
        ? (c as RecallCard).history.filter(
            (h) => h && typeof h.t === "number" && typeof h.ok === "boolean",
          )
        : [];
      if (!Number.isFinite(box) || box < 0 || box > 3) continue;
      out.cards[id] = {
        box,
        due: typeof due === "number" && Number.isFinite(due) ? due : null,
        history: history.slice(-20),
      };
    }
  }
  return out;
}

export interface Recorded extends RecallCard {
  /** Right, but the card wasn't due yet, so its date stayed. */
  early: boolean;
}

/** Record an answer. Returns a new store (immutable) and the card as recorded. */
export function record(
  store: RecallStore,
  id: string,
  ok: boolean,
  now: number = Date.now(),
): { store: RecallStore; card: Recorded } {
  const prev = store.cards[id];
  const c: RecallCard = prev
    ? { box: prev.box, due: prev.due, history: [...prev.history] }
    : { box: 0, due: null, history: [] };
  const early = ok && c.due != null && c.due > now;
  c.history.push({ t: now, ok });
  if (c.history.length > 20) c.history.splice(0, c.history.length - 20);
  if (!ok) {
    c.box = 0;
    c.due = now + DAY;
  } else if (!early) {
    c.box = Math.min(3, c.box + 1);
    c.due = c.box >= 3 ? null : now + (c.box === 1 ? 3 : 7) * DAY;
  }
  return { store: { ...store, cards: { ...store.cards, [id]: c } }, card: { ...c, early } };
}

/** Due card ids, the longest overdue first. */
export function dueCards(store: RecallStore, now: number = Date.now()): string[] {
  return Object.entries(store.cards)
    .filter(([, c]) => c.box < 3 && c.due != null && c.due <= now)
    .sort((a, b) => (a[1].due ?? 0) - (b[1].due ?? 0))
    .map(([id]) => id);
}

export function nextDue(store: RecallStore, now: number = Date.now()): number | null {
  const ds = Object.values(store.cards)
    .filter((c) => c.box < 3 && c.due != null && c.due > now)
    .map((c) => c.due as number);
  return ds.length ? Math.min(...ds) : null;
}

export function learnedCount(store: RecallStore): number {
  return Object.values(store.cards).filter((c) => c.box >= 3).length;
}

export function dayLabel(ms: number, now: number = Date.now()): string {
  const a = new Date(now);
  a.setHours(0, 0, 0, 0);
  const b = new Date(ms);
  b.setHours(0, 0, 0, 0);
  const d = Math.round((b.getTime() - a.getTime()) / DAY);
  if (d <= 0) return "today";
  if (d === 1) return "tomorrow";
  if (d < 7) return b.toLocaleDateString("en-US", { weekday: "long" });
  return b.toLocaleDateString("en-US", { month: "short", day: "numeric" });
}

export type CardState = "new" | "learned" | "due" | "later";

export function cardStatus(
  store: RecallStore,
  id: string,
  now: number = Date.now(),
): { state: CardState; text: string } {
  const c = store.cards[id];
  if (!c) return { state: "new", text: "new" };
  if (c.box >= 3) return { state: "learned", text: "learned" };
  if (c.due != null && c.due <= now) return { state: "due", text: "due" };
  return { state: "later", text: `back ${c.due != null ? dayLabel(c.due, now) : "later"}` };
}

/** One sentence on when a just-answered card returns. */
export function scheduleLine(card: Recorded | null, now: number = Date.now()): string {
  if (!card) return "";
  if (card.box >= 3) return "Learned: you got it right three times in a row, so it won't come back.";
  const when = card.due != null ? dayLabel(card.due, now) : "later";
  if (card.early) {
    return `It was already scheduled, so it still comes back ${when}: a card moves up only once it's due.`;
  }
  const why =
    card.box === 0
      ? " (a miss returns after a day)"
      : card.box === 1
        ? " (right once: three days)"
        : " (right twice: a week)";
  return `It comes back ${when}${why}.`;
}

/** What "Got it" and "Not yet" would each do to a card, from where its schedule stands now. */
export function decideLine(store: RecallStore, id: string, now: number = Date.now()): string {
  const right = record(store, id, true, now).card;
  const wrong = record(store, id, false, now).card;
  const miss = `“Not yet” brings it back ${dayLabel(wrong.due ?? now + DAY, now)}.`;
  if (right.box >= 3) return `“Got it” makes three right in a row, so it won't come back; ${miss}`;
  const when = right.due != null ? dayLabel(right.due, now) : "later";
  if (right.early) return `It isn't due yet, so “Got it” keeps its date (${when}); ${miss}`;
  return `“Got it” brings it back ${when}; ${miss}`;
}

/* ── The refresher ─────────────────────────────────────────────────── */

/**
 * The refresher's stops as indexes into `stops`, the recap left out: the model's
 * `recallOrder` (most important first) where it names a stop, then the rest in tour order.
 */
export function refreshOrder(stops: readonly { id: string }[], recallOrder?: readonly string[] | null): number[] {
  const index = new Map(stops.map((stop, i) => [stop.id, i]));
  const taken = new Set<number>();
  const out: number[] = [];
  for (const id of recallOrder ?? []) {
    const i = index.get(id);
    if (i == null || id === "recap" || taken.has(i)) continue;
    taken.add(i);
    out.push(i);
  }
  stops.forEach((stop, i) => {
    if (stop.id !== "recap" && !taken.has(i)) out.push(i);
  });
  return out;
}

/* ── Seeded choice: a retry shows the same options ─────────────────── */

export function rng(seed: string): () => number {
  let h = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    h ^= seed.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return () => {
    h += 0x6d2b79f5;
    let t = h;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffle<T>(arr: readonly T[], rnd: () => number): T[] {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/* ── Cards ─────────────────────────────────────────────────────────── */

export type ParsedCard =
  | { kind: "map"; ch: number }
  | { kind: "street"; route: string; key: string }
  | { kind: "stands"; sym: string }
  | { kind: "why"; ref: string }
  | { kind: "unknown"; ref: string };

export function parseCard(id: string): ParsedCard {
  const [kind, ...rest] = id.split(":");
  if (kind === "map") return { kind, ch: Number(rest[0]) };
  if (kind === "street") {
    const key = rest.pop() ?? "";
    return { kind, route: rest.join(":"), key };
  }
  if (kind === "stands") return { kind, sym: rest.join(":") };
  if (kind === "why") return { kind, ref: rest.join(":") };
  return { kind: "unknown", ref: id };
}

const NUM = ["no", "one", "two", "three", "four", "five", "six", "seven", "eight"];
export const words = (n: number) => NUM[n] ?? String(n);

/* ── A1 on the map ─────────────────────────────────────────────────── */

export interface MapPrompt {
  /** Chapter index: the card is `map:<ch>`. */
  ch: number;
  /** The stop it asks about; it shows right after that stop. */
  at: string;
  dir: "out" | "in";
}

const linkedTo = (edges: SystemEdge[], at: string, dir: "out" | "in") =>
  edges.filter(
    (e) =>
      (dir === "out" ? e.source === at : e.target === at) &&
      e.source !== "client" &&
      e.target !== "client",
  );

/**
 * One prompt per chapter (recap aside): the chapter's stop whose direct links
 * number closest to three (two to four), outgoing first.
 */
export function mapPrompts(model: TourModel): MapPrompt[] {
  const out: MapPrompt[] = [];
  model.chapters.forEach((ch, i) => {
    if (ch.id === "recap") return;
    let best: MapPrompt | null = null;
    let bestScore = Infinity;
    for (const at of ch.stops) {
      for (const dir of ["out", "in"] as const) {
        const n = linkedTo(model.system.edges, at, dir).length;
        if (n < 2 || n > 4) continue;
        const score = Math.abs(n - 3) + (dir === "in" ? 0.5 : 0);
        if (score < bestScore) {
          bestScore = score;
          best = { ch: i, at, dir };
        }
      }
    }
    if (best) out.push(best);
  });
  return out;
}

/** The nodes a map prompt's answer consists of, with their link labels. */
export function mapAnswer(
  model: TourModel,
  p: MapPrompt,
): { id: string; label: string; back?: string }[] {
  return linkedTo(model.system.edges, p.at, p.dir).map((e) => ({
    id: p.dir === "out" ? e.target : e.source,
    label: e.label,
    back: e.back,
  }));
}

export function mapQuestion(model: TourModel, p: MapPrompt): string {
  const n = mapAnswer(model, p).length;
  const name = model.system.nodes.find((x) => x.id === p.at)?.label ?? p.at;
  if (p.dir === "out") return `${name} hands work to ${words(n)} parts of the system directly. Which?`;
  const w = words(n);
  return `${w[0].toUpperCase()}${w.slice(1)} parts of the system talk to ${name} directly. Which?`;
}
