/**
 * The tour's fetchers keep the backend's machine-readable `error` code and `reason` for the page,
 * which words them itself (the server's own text is for logs only).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { askTour, TourApiError } from "./api";

vi.mock("../supabase", () => ({
  supabase: { auth: { getSession: async () => ({ data: { session: null } }) } },
}));

const respond = (status: number, body: unknown) =>
  vi.fn().mockResolvedValue({ ok: status >= 200 && status < 300, status, json: async () => body });

beforeEach(() => {
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("tour API errors", () => {
  it("carry the code and reason of a search_unavailable answer", async () => {
    vi.stubGlobal(
      "fetch",
      respond(503, { detail: { error: "search_unavailable", reason: "failed", message: "Indexing didn't finish." } }),
    );

    const err = await askTour("abc123", "Where are items listed?").catch((e: unknown) => e);

    expect(err).toBeInstanceOf(TourApiError);
    expect(err).toMatchObject({ status: 503, code: "search_unavailable", reason: "failed" });
  });

  it("leave the reason empty when the server sends none", async () => {
    vi.stubGlobal("fetch", respond(429, { detail: { error: "quota_exceeded", message: "Out of questions." } }));

    const err = await askTour("abc123", "Where are items listed?").catch((e: unknown) => e);

    expect(err).toMatchObject({ status: 429, code: "quota_exceeded", reason: "" });
  });
});
