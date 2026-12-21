import { afterEach, describe, expect, it } from "vitest";
import { estimateTextWidth, fitW, setTextMeasurer, splitAfterSeparators, textW, wrap } from "./text";

/** 5 px a character at 10 px: easy arithmetic. */
const fixed = (text: string, size: number) => text.length * size * 0.5;

afterEach(() => setTextMeasurer(null));

describe("measuring without a canvas (jsdom)", () => {
  it("falls back to the per-character estimate", () => {
    setTextMeasurer(null);
    expect(textW("abc", 10, 600, "mono")).toBeCloseTo(18, 9);
    expect(textW("Hello", 14)).toBeCloseTo(estimateTextWidth("Hello", 14, 600, "sans"), 9);
  });

  it("estimates narrow letters narrower and bold wider", () => {
    expect(estimateTextWidth("iiii", 10, 400, "sans")).toBeLessThan(estimateTextWidth("mmmm", 10, 400, "sans"));
    expect(estimateTextWidth("data", 10, 600, "sans")).toBeGreaterThan(estimateTextWidth("data", 10, 400, "sans"));
    expect(estimateTextWidth("", 10, 600, "sans")).toBe(0);
  });

  it("uses an injected measurer, and forgets it again", () => {
    setTextMeasurer(fixed);
    expect(textW("abcd", 10)).toBe(20);
    setTextMeasurer(null);
    expect(textW("abcd", 10)).not.toBe(20);
  });
});

describe("splitAfterSeparators", () => {
  it("keeps the separator on the left piece", () => {
    expect(splitAfterSeparators("a_b/c-d")).toEqual(["a_", "b/", "c-", "d"]);
    expect(splitAfterSeparators("plain")).toEqual(["plain"]);
    expect(splitAfterSeparators("trail_")).toEqual(["trail_"]);
  });
});

describe("wrap", () => {
  it("fills lines word by word", () => {
    setTextMeasurer(fixed);
    expect(wrap("alpha beta gamma", 10, 60)).toEqual(["alpha beta", "gamma"]);
    expect(wrap("short", 10, 60)).toEqual(["short"]);
  });

  it("breaks one long identifier after _ / - and ellipsizes the overflow", () => {
    setTextMeasurer(fixed);
    expect(wrap("very_long_identifier_name", 10, 60)).toEqual(["very_long_", "identifier_…"]);
    expect(wrap("app/api/routes", 10, 40, 3)).toEqual(["app/api/", "routes"]);
  });

  it("keeps the space when overflow rejoins the last line", () => {
    setTextMeasurer(fixed);
    expect(wrap("aa bbbbbbbb", 10, 30, 1)).toEqual(["aa bb…"]);
  });

  it("puts a word wider than the line on its own line", () => {
    setTextMeasurer(fixed);
    expect(wrap("a bbbbbbbbbbbbbb c", 10, 30, 3)).toEqual(["a", "bbbbbbbbbbbbbb", "c"]);
  });

  it("returns nothing for empty labels and coerces non-strings", () => {
    setTextMeasurer(fixed);
    expect(wrap("   ", 10, 60)).toEqual([]);
    expect(wrap(12345 as unknown as string, 10, 60)).toEqual(["12345"]);
  });

  it("wraps with the jsdom estimate too", () => {
    setTextMeasurer(null);
    const lines = wrap("authentication middleware layer", 14, 120);
    expect(lines.length).toBeGreaterThan(1);
    expect(lines.length).toBeLessThanOrEqual(2);
    for (const l of lines) expect(textW(l, 14)).toBeLessThanOrEqual(120);
  });
});

describe("fitW", () => {
  it("keeps text that fits, and cuts the rest to fit with an ellipsis", () => {
    setTextMeasurer(fixed);
    expect(fitW("short", 100, 10)).toBe("short");
    // 5 px a character: 40 px holds seven characters and the ellipsis
    expect(fitW("a long label here", 40, 10)).toBe("a long…");
    expect(textW(fitW("a long label here", 40, 10), 10)).toBeLessThanOrEqual(40);
    // no trailing space before the ellipsis, and nothing left but the ellipsis when nothing fits
    expect(fitW("ab cdefgh", 20, 10)).toBe("ab…");
    expect(fitW("abcdef", 4, 10)).toBe("…");
  });
});
