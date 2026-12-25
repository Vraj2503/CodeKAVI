import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { LoginForm } from "./login-form";

const oauth = vi.hoisted(() => vi.fn());
vi.mock("@/lib/supabase", () => ({
  supabase: { auth: { signInWithOAuth: oauth } },
}));

afterEach(cleanup);

it("offers one Google action, preserves the destination and allows retry", async () => {
  const next = "/repo/abc/visualize?type=mindmap";
  oauth.mockRejectedValueOnce(new Error("Offline"));
  render(<LoginForm next={next} callbackFailed={false} />);

  expect(screen.queryByRole("link")).toBeNull();
  const button = screen.getByRole<HTMLButtonElement>("button");
  expect(button.textContent).toBe("Continue with Google");
  fireEvent.click(button);
  expect(button.disabled).toBe(true);
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(button.disabled).toBe(false);
  const { provider, options } = oauth.mock.lastCall![0];
  expect(provider).toBe("google");
  expect(new URL(options.redirectTo).searchParams.get("next")).toBe(next);
});
