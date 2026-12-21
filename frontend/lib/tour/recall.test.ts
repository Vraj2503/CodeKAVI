import { describe, expect, it } from "vitest";
import {
  cardStatus,
  DAY,
  dayLabel,
  decideLine,
  dueCards,
  emptyStore,
  nextDue,
  normalizeStore,
  parseCard,
  record,
  refreshOrder,
  scheduleLine,
} from "./recall";
import type { RecallStore } from "./types";

/** Noon, so adding whole days never crosses midnight in any time zone's rounding. */
const NOW = new Date(2026, 11, 21, 12, 0, 0).getTime();

/** A card answered right, `rights` times, each time once it was due. */
function climb(id: string, rights: number, start = NOW): { store: RecallStore; at: number } {
  let store = emptyStore();
  let at = start;
  for (let n = 0; n < rights; n++) {
    store = record(store, id, true, at).store;
    at = store.cards[id].due ?? at;
  }
  return { store, at };
}

describe("record: the schedule", () => {
  it("brings a miss back after a day, and a first right answer after three days", () => {
    const wrong = record(emptyStore(), "map:0", false, NOW).card;
    expect(wrong).toMatchObject({ box: 0, due: NOW + DAY, early: false });
    const right = record(emptyStore(), "map:0", true, NOW).card;
    expect(right).toMatchObject({ box: 1, due: NOW + 3 * DAY, early: false });
  });

  it("goes 3 days, then 7, then retires the card on the third right answer in a row", () => {
    const { store } = climb("map:1", 2);
    expect(store.cards["map:1"]).toMatchObject({ box: 2 });
    const second = store.cards["map:1"];
    const third = record(store, "map:1", true, second.due ?? NOW).card;
    expect(third).toMatchObject({ box: 3, due: null });
  });

  it("keeps the date when a right answer comes before the card is due (R16)", () => {
    const first = record(emptyStore(), "map:2", true, NOW);
    const early = record(first.store, "map:2", true, NOW + DAY).card;
    expect(early).toMatchObject({ box: 1, due: NOW + 3 * DAY, early: true });
  });

  it("resets the box on any miss, due or not", () => {
    const { store } = climb("map:3", 2);
    const missed = record(store, "map:3", false, NOW).card;
    expect(missed).toMatchObject({ box: 0, due: NOW + DAY });
  });

  it("keeps the last twenty answers and leaves the old store alone", () => {
    let store = emptyStore();
    for (let n = 0; n < 25; n++) store = record(store, "why:x", n % 2 === 0, NOW + n).store;
    expect(store.cards["why:x"].history).toHaveLength(20);
    const before = JSON.stringify(store);
    record(store, "why:x", true, NOW + 100);
    expect(JSON.stringify(store)).toBe(before);
  });
});

describe("due cards", () => {
  it("lists due cards, the longest overdue first, and skips learned and later ones", () => {
    let store = emptyStore();
    store = record(store, "a", false, NOW - 3 * DAY).store; // due 2 days ago
    store = record(store, "b", false, NOW - 2 * DAY).store; // due yesterday
    store = record(store, "c", true, NOW).store; // due in 3 days
    store = { ...store, cards: { ...store.cards, d: { box: 3, due: null, history: [] } } };
    expect(dueCards(store, NOW)).toEqual(["a", "b"]);
    expect(nextDue(store, NOW)).toBe(NOW + 3 * DAY);
  });

  it("has nothing next when every card is learned", () => {
    const store: RecallStore = { ...emptyStore(), cards: { d: { box: 3, due: null, history: [] } } };
    expect(dueCards(store, NOW)).toEqual([]);
    expect(nextDue(store, NOW)).toBeNull();
  });
});

describe("normalizeStore", () => {
  it("drops malformed cards and history, and keeps the predict switch", () => {
    const store = normalizeStore({
      predict: false,
      cards: {
        good: { box: 1, due: NOW, history: [{ t: 1, ok: true }, { t: "x", ok: true }, null] },
        badBox: { box: 7, due: NOW, history: [] },
        notObject: 4,
        noDue: { box: 2, due: "soon", history: "nope" },
      },
    });
    expect(store.predict).toBe(false);
    expect(Object.keys(store.cards).sort()).toEqual(["good", "noDue"]);
    expect(store.cards.good.history).toEqual([{ t: 1, ok: true }]);
    expect(store.cards.noDue).toEqual({ box: 2, due: null, history: [] });
  });

  it("returns an empty store for anything else", () => {
    expect(normalizeStore(null)).toEqual(emptyStore());
    expect(normalizeStore("cards")).toEqual(emptyStore());
  });
});

describe("words for when a card comes back", () => {
  it("names today, tomorrow, a weekday within the week, then a date", () => {
    expect(dayLabel(NOW, NOW)).toBe("today");
    expect(dayLabel(NOW + DAY, NOW)).toBe("tomorrow");
    expect(dayLabel(NOW + 3 * DAY, NOW)).toBe(new Date(NOW + 3 * DAY).toLocaleDateString("en-US", { weekday: "long" }));
    expect(dayLabel(NOW + 10 * DAY, NOW)).toBe(
      new Date(NOW + 10 * DAY).toLocaleDateString("en-US", { month: "short", day: "numeric" }),
    );
  });

  it("says why a just-answered card returns when it does", () => {
    expect(scheduleLine(record(emptyStore(), "x", false, NOW).card, NOW)).toBe(
      "It comes back tomorrow (a miss returns after a day).",
    );
    expect(scheduleLine(record(emptyStore(), "x", true, NOW).card, NOW)).toMatch(/\(right once: three days\)\.$/);
    expect(scheduleLine(null)).toBe("");
  });

  it("gives each card a status", () => {
    const store = record(emptyStore(), "x", false, NOW - 2 * DAY).store;
    expect(cardStatus(store, "x", NOW)).toEqual({ state: "due", text: "due" });
    expect(cardStatus(store, "y", NOW)).toEqual({ state: "new", text: "new" });
  });
});

describe("decideLine: what Got it and Not yet would do", () => {
  it("follows the real schedule for a new card, not a fixed three days", () => {
    const three = dayLabel(NOW + 3 * DAY, NOW);
    expect(decideLine(emptyStore(), "why:q", NOW)).toBe(
      `“Got it” brings it back ${three}; “Not yet” brings it back tomorrow.`,
    );
  });

  it("says a week once the card has been right once", () => {
    const { store, at } = climb("why:q", 1);
    expect(decideLine(store, "why:q", at)).toBe(
      `“Got it” brings it back ${dayLabel(at + 7 * DAY, at)}; “Not yet” brings it back tomorrow.`,
    );
  });

  it("says the card retires on a third right answer", () => {
    const { store, at } = climb("why:q", 2);
    expect(decideLine(store, "why:q", at)).toMatch(/^“Got it” makes three right in a row, so it won't come back;/);
  });

  it("keeps the date when the card isn't due yet", () => {
    const { store } = climb("why:q", 1);
    expect(decideLine(store, "why:q", NOW + DAY)).toBe(
      `It isn't due yet, so “Got it” keeps its date (${dayLabel(NOW + 3 * DAY, NOW + DAY)}); “Not yet” brings it back tomorrow.`,
    );
  });
});

describe("refreshOrder", () => {
  const stops = [{ id: "api" }, { id: "core" }, { id: "db" }, { id: "ui" }, { id: "recap" }];

  it("is tour order, recap left out, without a recall order", () => {
    expect(refreshOrder(stops)).toEqual([0, 1, 2, 3]);
    expect(refreshOrder(stops, [])).toEqual([0, 1, 2, 3]);
  });

  it("puts the model's recall order first, then the rest in tour order", () => {
    expect(refreshOrder(stops, ["db", "api"])).toEqual([2, 0, 1, 3]);
  });

  it("ignores unknown ids, repeats and the recap", () => {
    expect(refreshOrder(stops, ["gone", "core", "core", "recap", "ui"])).toEqual([1, 3, 0, 2]);
  });
});

describe("parseCard", () => {
  it("splits each kind of card id, routes with colons included", () => {
    expect(parseCard("map:2")).toEqual({ kind: "map", ch: 2 });
    expect(parseCard("street:GET /files/{path:path}:r.2")).toEqual({
      kind: "street",
      route: "GET /files/{path:path}",
      key: "r.2",
    });
    expect(parseCard("stands:app/db.py::get_session")).toEqual({ kind: "stands", sym: "app/db.py::get_session" });
    expect(parseCard("why:stop:api")).toEqual({ kind: "why", ref: "stop:api" });
    expect(parseCard("odd")).toEqual({ kind: "unknown", ref: "odd" });
  });
});
