import { act, fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import type { AnalyzeResponse, ChatMessage } from "@/lib/api";
import { getMessages } from "@/lib/sessions";
import { ChatPanel } from "../ChatPanel";

vi.mock("@/lib/sessions", () => ({
  getMessages: vi.fn(),
  saveMessage: vi.fn().mockRejectedValue(new Error("Offline")),
}));
vi.mock("@/lib/api", () => ({
  chatWithRepo: async () => ({ success: true, answer: "Answer", sources: [] }),
}));
vi.mock("../ui/ScrollArea", () => ({ ScrollArea: "div" }));

it("waits for history before sending and reports failed writes", async () => {
  const history = Promise.withResolvers<ChatMessage[]>();
  vi.mocked(getMessages).mockReturnValue(history.promise);
  const repo = { repo_id: "abc", repo_name: "kavi", owner: "owner" } as AnalyzeResponse;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  render(<ChatPanel repoData={repo} sessionId="saved" />);
  const input = screen.getByRole<HTMLTextAreaElement>("textbox");
  expect(input.disabled).toBe(true);
  await act(async () => history.resolve([]));
  expect(input.disabled).toBe(false);
  fireEvent.change(input, { target: { value: "Question" } });
  fireEvent.click(screen.getByRole("button", { name: "Send" }));
  expect((await screen.findByRole("alert")).textContent).toContain("could not be saved");
  expect(screen.getByText("Question")).toBeTruthy();
});
