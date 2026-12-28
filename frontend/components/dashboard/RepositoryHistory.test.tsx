import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { deleteSession, type Session } from "@/lib/sessions";
import { RepositoryHistory } from "./RepositoryHistory";

vi.mock("@/lib/sessions", () => ({ deleteSession: vi.fn() }));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("filters by owner, confirms the selected analysis and allows retry after failure", async () => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; this.dispatchEvent(new Event("close")); };
  const onOpen = vi.fn();
  const onDeleted = vi.fn();
  const sessions = ["one", "two"].map((owner) => ({
    owner, repo_name: "app", id: owner, repo_id: owner, updated_at: new Date().toISOString(),
  } as Session));
  render(<RepositoryHistory sessions={sessions} loading={false} error={null}
    onOpen={onOpen} onRetry={vi.fn()} onDeleted={onDeleted} />);
  fireEvent.change(screen.getByRole("searchbox"), { target: { value: "TWO" } });
  expect(screen.queryByText("one/")).toBeNull();
  const trash = screen.getByRole("button", { name: "Delete analysis for two/app" });
  fireEvent.click(trash);
  expect(screen.getByText("two/app")).toBeTruthy();
  fireEvent.click(screen.getByText("Cancel"));
  expect(deleteSession).not.toHaveBeenCalled();
  expect(onOpen).not.toHaveBeenCalled();

  vi.mocked(deleteSession).mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  fireEvent.click(trash);
  fireEvent.click(screen.getByText("Delete analysis"));
  expect((screen.getByText("Deleting...") as HTMLButtonElement).disabled).toBe(true);
  await screen.findByRole("alert");
  expect(onDeleted).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText("Delete analysis"));
  await vi.waitFor(() => expect(onDeleted).toHaveBeenCalledWith("two"));
  expect(deleteSession).toHaveBeenCalledWith("two");
  expect(document.activeElement).toBe(screen.getByText("Recent analyses"));
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("returns to the previous page after deleting the only result on page two", async () => {
  const sessions = Array.from({ length: 21 }, (_, i) => ({
    id: String(i), owner: "owner", repo_name: "repo-" + i, updated_at: new Date().toISOString(),
  } as Session));
  const props = { loading: false, error: null, onOpen: vi.fn(), onRetry: vi.fn(), onDeleted: vi.fn() };
  const { rerender } = render(<RepositoryHistory {...props} sessions={sessions} />);
  const heading = screen.getByText("Recent analyses");
  heading.scrollIntoView = vi.fn();
  fireEvent.click(screen.getByLabelText("Next page"));
  expect(document.activeElement).toBe(heading);
  expect(screen.getByText("repo-20")).toBeTruthy();
  rerender(<RepositoryHistory {...props} sessions={sessions.slice(0, 20)} />);
  expect(screen.getByText("repo-0")).toBeTruthy();
  expect(screen.queryByLabelText("Next page")).toBeNull();
});
