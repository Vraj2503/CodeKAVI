import { afterEach, describe, expect, it, vi } from "vitest";
import { analyzeRepoStream } from "../api";
import { validateRepoUrl } from "../validation";

vi.mock("../supabase", () => ({
  supabase: { auth: { getSession: async () => ({ data: { session: null } }) } },
}));

afterEach(() => vi.unstubAllGlobals());

describe("validateRepoUrl", () => {
  it.each([
    ["owner/repo", "https://github.com/owner/repo"],
    ["github.com/owner/next.js", "https://github.com/owner/next.js"],
    ["https://GitHub.com/Owner/repo.git/", "https://github.com/Owner/repo"],
    ["git@github.com:owner/repo.git", "https://github.com/owner/repo"],
    ["https://gitlab.com/group/sub.group/repo", "https://gitlab.com/group/sub.group/repo"],
    ["git@gitlab.com:group/repo.git", "https://gitlab.com/group/repo"],
    ["bitbucket.org/team/repo", "https://bitbucket.org/team/repo"],
  ])("accepts %s", (input, address) => {
    expect(validateRepoUrl(input)).toEqual({ valid: true, normalized: address, error: null });
  });

  it.each([
    "owner",
    "https://github.com/owner",
    "https://github.com/owner/.git",
    "http://github.com/owner/repo",
    "example.com/repo",
    "https://example.com/owner/repo",
    "https://github.com.example.com/owner/repo",
    "https://user:secret@github.com/owner/repo",
    "https://gitlab.com/group/repo/-/tree/main",
  ])("refuses %s", (input) => {
    expect(validateRepoUrl(input).valid).toBe(false);
  });
});

it("sends the server a full address, whichever form asked for the analysis", async () => {
  // "Analyze another" passes its text straight through, and its own example has no https://.
  const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 500 }));
  vi.stubGlobal("fetch", fetchMock);

  await expect(analyzeRepoStream("github.com/user/repo", () => {})).rejects.toThrow();

  expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toEqual({
    github_url: "https://github.com/user/repo",
  });
});
