import { describe, expect, it } from "vitest";
import { bboxOf, clipEnd, clipStart, hull, inside, iso, pointAlong, polyLen, roundLine, roundLineSamples, roundPoly, UNIT } from "./geometry";
import type { Pt } from "./types";

const near = (a: Pt, b: Pt, eps = 0.01) => {
  expect(Math.abs(a[0] - b[0])).toBeLessThan(eps);
  expect(Math.abs(a[1] - b[1])).toBeLessThan(eps);
};

describe("iso", () => {
  it("projects plan space 2:1, z straight up", () => {
    expect(iso(0, 0)).toEqual([0, 0]);
    expect(iso(1, 0)).toEqual([14, 7]);
    expect(iso(0, 1)).toEqual([14, -7]);
    expect(iso(1, 1, 5)).toEqual([28, -5]);
    expect(iso(2, -1, 0)).toEqual([14, 21]);
  });

  it("moves one UNIT of screen px per plan unit along either axis", () => {
    const [x, y] = iso(1, 0);
    expect(Math.hypot(x, y)).toBeCloseTo(UNIT, 9);
    const [x2, y2] = iso(0, 1);
    expect(Math.hypot(x2, y2)).toBeCloseTo(UNIT, 9);
  });
});

describe("roundPoly", () => {
  const square: Pt[] = [
    [0, 0],
    [10, 0],
    [10, 10],
    [0, 10],
  ];

  it("rounds every corner with a quadratic and closes the path", () => {
    const d = roundPoly(square, 2);
    expect(d.startsWith("M0,2 Q0,0 2,0 ")).toBe(true);
    expect(d.match(/Q/g)).toHaveLength(4);
    expect(d.match(/L/g)).toHaveLength(3);
    expect(d.endsWith("Z")).toBe(true);
    expect(d).toContain("L8,0 Q10,0 10,2");
  });

  it("never cuts more than half a side", () => {
    expect(roundPoly(square, 100).startsWith("M0,5 Q0,0 5,0 ")).toBe(true);
  });

  it("takes one radius per corner", () => {
    const d = roundPoly(square, [0, 3, 0, 0]);
    expect(d.startsWith("M0,0 Q0,0 0,0 ")).toBe(true);
    expect(d).toContain("L7,0 Q10,0 10,3");
  });

  it("rounds coordinates to two decimals", () => {
    const d = roundPoly(
      [
        [0.123456, 0],
        [10, 0],
        [10, 10],
      ],
      1,
    );
    expect(d).not.toMatch(/\d\.\d{3}/);
  });
});

describe("roundLine and its samples", () => {
  const pts: Pt[] = [
    [0, 0],
    [30, 0],
    [30, 30],
  ];

  it("draws an open path with a rounded bend", () => {
    const d = roundLine(pts, 9);
    expect(d).toBe("M0,0 L21,0 Q30,0 30,9 L30,30");
    expect(roundLine([])).toBe("");
  });

  it("samples a straight line every step px, ending on the last point", () => {
    const { samples, len } = roundLineSamples(
      [
        [0, 0],
        [9, 0],
      ],
      9,
      3,
    );
    expect(len).toBeCloseTo(9, 9);
    expect(samples[0]).toEqual([0, 0]);
    near(samples[1], [3, 0]);
    expect(samples[samples.length - 1]).toEqual([9, 0]);
  });

  it("cuts the corner, so the curve is shorter than the polyline", () => {
    const { samples, len } = roundLineSamples(pts, 9, 3);
    expect(len).toBeLessThan(polyLen(pts));
    expect(len).toBeGreaterThan(polyLen(pts) - 9);
    expect(samples[samples.length - 1]).toEqual([30, 30]);
  });
});

describe("hull and inside", () => {
  it("drops interior points", () => {
    const h = hull([
      [0, 0],
      [4, 0],
      [2, 1],
      [4, 4],
      [0, 4],
      [2, 2],
    ]);
    expect(h).toHaveLength(4);
    expect(h).not.toContainEqual([2, 2]);
  });

  it("counts the edge as inside", () => {
    const sq: Pt[] = [
      [0, 0],
      [4, 0],
      [4, 4],
      [0, 4],
    ];
    expect(inside([2, 2], sq)).toBe(true);
    expect(inside([4, 2], sq)).toBe(true);
    expect(inside([5, 2], sq)).toBe(false);
  });
});

describe("clipStart / clipEnd", () => {
  const box: Pt[] = [
    [-5, -5],
    [5, -5],
    [5, 5],
    [-5, 5],
  ];

  it("trims the start to the polygon's edge plus the gap", () => {
    const out = clipStart(
      [
        [0, 0],
        [20, 0],
      ],
      box,
      2,
    );
    expect(out).toHaveLength(2);
    near(out[0], [7, 0]);
    expect(out[1]).toEqual([20, 0]);
  });

  it("drops whole segments that stay inside", () => {
    const out = clipStart(
      [
        [0, 0],
        [3, 0],
        [3, 20],
      ],
      box,
      2,
    );
    expect(out).toHaveLength(2);
    near(out[0], [3, 7]);
  });

  it("trims the end the same way", () => {
    const out = clipEnd(
      [
        [-20, 0],
        [0, 0],
      ],
      box,
      2,
    );
    near(out[out.length - 1], [-7, 0]);
    expect(out[0]).toEqual([-20, 0]);
  });

  it("leaves a line that starts outside alone, as a copy", () => {
    const pts: Pt[] = [
      [10, 0],
      [20, 0],
    ];
    const out = clipStart(pts, box, 2);
    expect(out).toEqual(pts);
    expect(out).not.toBe(pts);
    expect(out[0]).not.toBe(pts[0]);
    expect(clipStart(pts, null, 2)).toEqual(pts);
  });
});

describe("pointAlong", () => {
  const pts: Pt[] = [
    [0, 0],
    [10, 0],
    [10, 10],
  ];

  it("walks the segments and reports the direction", () => {
    expect(pointAlong(pts, 0)).toEqual({ p: [0, 0], dir: [1, 0] });
    expect(pointAlong(pts, 5)).toEqual({ p: [5, 0], dir: [1, 0] });
    expect(pointAlong(pts, 15)).toEqual({ p: [10, 5], dir: [0, 1] });
  });

  it("clamps past the end and copes with nothing", () => {
    expect(pointAlong(pts, 100).p).toEqual([10, 10]);
    expect(pointAlong(pts, -4).p).toEqual([0, 0]);
    expect(pointAlong([], 3)).toEqual({ p: [0, 0], dir: [1, 0] });
  });
});

describe("bboxOf", () => {
  it("bounds the points", () => {
    expect(
      bboxOf([
        [3, -1],
        [-2, 4],
        [0, 0],
      ]),
    ).toEqual([-2, -1, 3, 4]);
  });
});
