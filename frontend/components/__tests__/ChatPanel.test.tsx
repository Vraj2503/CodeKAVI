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

it("renders regular and collapsed tables in saved replies and preserves fenced examples", async () => {
  const content = [
    "| Store | Purpose |",
    "| --- | --- |",
    "| MongoDB | Messages |",
    "",
    String.raw`\| Aspect | Choice | | --- | --- | | **Search** | Milvus |`,
    "\\| Block | Library | | --- | --- | | API | `FastAPI` |",
    "",
    "```markdown",
    "| A | B | | --- | --- | | C | D |",
    "```",
  ].join("\n");
  vi.mocked(getMessages).mockResolvedValue([{ role: "assistant", content, timestamp: 1 }]);
  const repo = { repo_id: "abc", repo_name: "kavi", owner: "owner" } as AnalyzeResponse;
  HTMLElement.prototype.scrollIntoView = vi.fn();
  const { container } = render(<ChatPanel repoData={repo} sessionId="saved" />);

  expect(await screen.findAllByRole("table")).toHaveLength(3);
  expect(screen.getByRole("columnheader", { name: "Aspect" })).toBeTruthy();
  expect(screen.getByRole("cell", { name: "Milvus" })).toBeTruthy();
  expect(screen.getByRole("cell", { name: "FastAPI" })).toBeTruthy();
  expect(container.querySelector("pre code")?.textContent).toContain("| A | B | | --- | --- | | C | D |");
});
