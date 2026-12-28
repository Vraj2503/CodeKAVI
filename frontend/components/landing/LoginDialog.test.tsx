import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { LoginDialog } from "./LoginDialog";

const replace = vi.fn();
const params = new URLSearchParams();
const auth = { loading: false, user: null as object | null };
vi.mock("next/navigation", () => ({
  useRouter: () => ({ replace }),
  useSearchParams: () => params,
}));
vi.mock("@/lib/auth-context", () => ({ useAuth: () => auth }));
vi.mock("@/lib/supabase", () => ({ supabase: {} }));

afterEach(() => {
  cleanup();
  params.delete("login");
  params.delete("error");
  auth.user = null;
  vi.clearAllMocks();
});

it("opens on demand and dismisses without navigation", () => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
    this.dispatchEvent(new Event("close"));
  };
  const onDismiss = vi.fn();
  const { rerender } = render(<LoginDialog destination={null} onDismiss={onDismiss} />);
  expect(screen.queryByRole("dialog")).toBeNull();
  rerender(<LoginDialog destination="/dashboard" onDismiss={onDismiss} />);
  const dialog = screen.getByRole("dialog", { name: "Open your workbench" });
  fireEvent.click(screen.getByText("Open your workbench"));
  expect(onDismiss).not.toHaveBeenCalled();
  fireEvent.click(dialog);
  expect(onDismiss).toHaveBeenCalledOnce();
  expect(replace).not.toHaveBeenCalled();
});

it.each([
  ["/settings", "/settings"],
  ["//example.com", "/dashboard"],
  ["/\\example.com", "/dashboard"],
])("resumes a signed-in visit to %s safely", (path, expected) => {
  auth.user = {};
  params.set("login", path);
  render(<LoginDialog destination={null} onDismiss={vi.fn()} />);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(replace).toHaveBeenCalledWith(expected);
});
