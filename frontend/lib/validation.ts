/**
 * Repository input validation.
 *
 * Separate from `lib/repoUrl.ts`, which *rewrites* whatever someone types into
 * a URL the backend's `detect_source()` can parse. This module answers a
 * different question — is this input one of the shapes we advertise? — so the
 * field can refuse garbage before it spends a clone on it.
 *
 * Accepted, for github.com, gitlab.com and bitbucket.org:
 *   https://github.com/owner/repo
 *   https://github.com/owner/repo.git
 *   github.com/owner/repo
 *   git@github.com:owner/repo.git
 *   owner/repo                      (GitHub)
 *
 * All of them normalise to the repository's https address.
 */

import { normalizeRepoUrl } from "./repoUrl";

/** The field's own ceiling. Longer input is refused before it is validated. */
export const REPO_INPUT_MAX_LENGTH = 2048;

const OWNER_PATTERN = "[A-Za-z0-9_-]{1,100}";
/** GitLab groups nest and may carry dots. None starts with "-": `/-/` leads to a page, not a repo. */
const GITLAB_GROUPS_PATTERN = "[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}(?:/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99})*";
/** Repo names legitimately carry dots (`next.js`, `python-dateutil.git`). */
const REPO_PATTERN = "[A-Za-z0-9_.-]{1,100}";

const REPO_ADDRESS = new RegExp(
  `^https://(?:(?:github\\.com|bitbucket\\.org)/${OWNER_PATTERN}|gitlab\\.com/${GITLAB_GROUPS_PATTERN})/${REPO_PATTERN}$`,
);

export const REPO_ERROR_EMPTY = "Please enter a repository URL";
export const REPO_ERROR_INVALID =
  "Please enter a valid repository URL (e.g., owner/repo or https://github.com/owner/repo)";
export const REPO_ERROR_TOO_LONG = `Please keep the repository URL under ${REPO_INPUT_MAX_LENGTH} characters`;

export interface RepoUrlValidation {
  valid: boolean;
  /** The repository's https address when valid, empty string otherwise. */
  normalized: string;
  error: string | null;
}

const invalid = (error: string): RepoUrlValidation => ({
  valid: false,
  normalized: "",
  error,
});

/**
 * Trim, match, normalise. Whitespace is stripped first so a pasted URL that
 * picked up a trailing space behaves exactly like a typed one.
 */
export function validateRepoUrl(input: string): RepoUrlValidation {
  const trimmed = (input ?? "").trim();

  if (!trimmed) return invalid(REPO_ERROR_EMPTY);
  if (trimmed.length > REPO_INPUT_MAX_LENGTH) return invalid(REPO_ERROR_TOO_LONG);

  // One address per repository: no closing slash or `.git`, scheme and host in lower case.
  const address = normalizeRepoUrl(trimmed)
    .replace(/\/$/, "")
    .replace(/\.git$/i, "")
    .replace(/^https:\/\/[^/]*/i, (start) => start.toLowerCase());

  return REPO_ADDRESS.test(address)
    ? { valid: true, normalized: address, error: null }
    : invalid(REPO_ERROR_INVALID);
}
