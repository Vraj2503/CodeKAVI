import { expect, it, vi } from "vitest";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { DeleteAccount } from "./DeleteAccount";

const { rpc } = vi.hoisted(() => ({ rpc: vi.fn() }));
vi.mock("@/lib/supabase", () => ({ supabase: { rpc } }));

it("requires confirmation and keeps the account dialog open on failure", async () => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  rpc.mockResolvedValue({ error: new Error("offline") });
  render(<DeleteAccount userId="current-user" />);
  const trigger = screen.getByRole("button", { name: "Delete account" });
  fireEvent.click(trigger);
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(rpc).not.toHaveBeenCalled();
  fireEvent.click(trigger);
  const dialog = within(screen.getByRole("dialog"));
  fireEvent.click(dialog.getByRole("button", { name: "Delete account" }));
  expect(rpc).toHaveBeenCalledWith("delete_own_account", { expected_user: "current-user" });
  expect(await dialog.findByRole("alert")).toBeTruthy();
  expect(dialog.getByRole("button", { name: "Cancel" }).hasAttribute("disabled")).toBe(false);
});
