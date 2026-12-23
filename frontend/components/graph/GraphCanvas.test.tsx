import { render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { GraphCanvas } from "./GraphCanvas";

vi.mock("@/hooks/useRepoGraph", () => ({
  useRepoGraph: vi.fn().mockReturnValue({
    status: "success",
    data: { layers: [], files: [], edges: [], containers: [], portals: [] },
  }),
}));

vi.mock("@/lib/graph/elkLayout", () => ({
  warmElkLayout: vi.fn(),
  layoutOverviewLayers: async () => ({ positions: {} }),
}));

vi.mock("@xyflow/react", async (importOriginal) => ({
  ...await importOriginal<typeof import("@xyflow/react")>(),
  ReactFlow: () => <div data-testid="canvas" />,
}));

it("renders a loaded overview with the file inspector closed", async () => {
  render(<GraphCanvas repoId="repo" />);
  expect(await screen.findByTestId("canvas")).toBeTruthy();
  expect(screen.getByText("All layers")).toBeTruthy();
});
