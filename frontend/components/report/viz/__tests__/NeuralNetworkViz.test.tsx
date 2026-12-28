import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { NNModel } from "@/lib/api";
import nanogpt from "@/lib/nn/__fixtures__/bench/nanogpt.json";
import patterns from "@/lib/nn/__fixtures__/bench/patterns.json";
import { NeuralNetworkViz } from "../NeuralNetworkViz";

const older = (name: string, file = "model.py"): NNModel => ({
  name,
  file,
  line: 1,
  framework: "pytorch",
  type: "class",
  layers: [{ id: "a", type: "linear", category: "fully_connected", params: {} }],
  connections: [],
});
const show = (data: object) => render(<NeuralNetworkViz workbench data={data} />);
const picker = () => screen.getByRole("combobox", { name: "Neural network model" });
const options = () => within(picker()).getAllByRole("option").map((o) => o.textContent);
/** What's on screen: the picker hides the other models. */
const visible = () => screen.getAllByRole("img").map((svg) => svg.getAttribute("aria-label")?.split(".")[0]);

afterEach(cleanup);

/** Loading the layout library takes a while on a busy machine. */
const DRAWN = { timeout: 15_000 };

describe("the app's neural network view", { timeout: 20_000 }, () => {
  it("draws a model that was read in full, and keeps the older view for the rest", async () => {
    show({ models: [older("Block"), older("GPT"), older("GPT", "other.py")], records: [patterns.unet, nanogpt] });
    expect(screen.getByRole("status").textContent).toContain("Drawing the model");
    // The U-Net can't be drawn yet and has no older diagram here. The other file's GPT isn't the one drawn.
    await waitFor(() => expect(options()).toEqual(["GPT (GPTConfig defaults)", "Block", "GPT"]), DRAWN);
    expect(visible()).toEqual(["GPT (GPTConfig defaults)"]);

    // The older views aren't put on the page until they're picked.
    expect(screen.queryByRole("button", { name: "Quick edit" })).toBeNull();
    fireEvent.change(picker(), { target: { value: "1" } });
    expect(screen.getAllByRole("button", { name: "Quick edit" })).toHaveLength(1);
  });

  it("opens the editable sketch, and comes back", async () => {
    show({ models: [older("GPT")], records: [nanogpt] });
    fireEvent.click(await screen.findByRole("button", { name: "Editable sketch" }, DRAWN));
    expect(screen.getByRole("button", { name: "Quick edit" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Back to figure" }));
    expect(visible()).toEqual(["GPT (GPTConfig defaults)"]);
    expect(screen.queryByRole("button", { name: "Quick edit" })).toBeNull();
  });

  it("keeps changes to a sketch while the figure or another model is showing", async () => {
    show({ models: [older("GPT"), older("Block")], records: [nanogpt] });
    const layers = () => screen.getAllByRole("button", { name: "Duplicate" }).length;
    const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
    await screen.findByRole("button", { name: "Editable sketch" }, DRAWN);
    press("Editable sketch");
    press("Quick edit");
    press("Duplicate");
    expect(layers()).toBe(2);
    press("Back to figure");
    fireEvent.change(picker(), { target: { value: "1" } });
    fireEvent.change(picker(), { target: { value: "0" } });
    press("Editable sketch");
    press("Quick edit");
    expect(layers()).toBe(2);
    press("Reset to detected model");
    expect(layers()).toBe(1);
  });

  it("shows only the older view for an analysis made before there were figures", async () => {
    show({ models: [older("GPT"), older("Block"), older("Block", "other.py")] });
    expect(options()).toEqual(["GPT", "Block · model.py", "Block · other.py"]);
    await waitFor(() => expect(screen.queryByRole("status")).toBeNull());
  });

  it("falls back to the older view when nothing can be drawn", async () => {
    show({ models: [older("UNet", "patterns.py")], records: [patterns.unet] });
    expect(await screen.findByRole("button", { name: "Quick edit" }, DRAWN)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Back to figure" })).toBeNull();
  });
});
