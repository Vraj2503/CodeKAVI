/** The "nosearch" state words the server's reason itself, so a failed index says to analyse again. */

import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { TourCtx } from "../context";
import { StatePanel } from "./Core";

afterEach(cleanup);

const nosearch = (searchReason: string) =>
  ({ model: {}, view: { state: "nosearch" }, searchReason, go: () => {}, startMode: () => {} }) as unknown as TourCtx;

describe("the nosearch state", () => {
  it("tells a failed index to analyse again", () => {
    render(<StatePanel ctx={nosearch("failed")} />);
    expect(screen.getByRole("heading", { name: "Code search isn't available for this analysis" })).toBeTruthy();
    expect(screen.getByText(/Analyse it again to retry\. The Learn, Recall and Changes tours don't need it\./)).toBeTruthy();
  });

  it("tells a running index to wait", () => {
    render(<StatePanel ctx={nosearch("indexing")} />);
    expect(screen.getByRole("heading", { name: "Still indexing this repository's code" })).toBeTruthy();
    expect(screen.getByText(/Try again in a minute/)).toBeTruthy();
  });
});
