/**
 * A question handed from another view to Chat ("Ask about this in Chat" on a tour stop).
 *
 * Kept in sessionStorage for one read: Chat takes it when its input mounts, so a reload or a
 * later visit to Chat doesn't paste it again. Per repo, so a prefill never lands in another
 * repo's chat.
 */

const key = (repoId: string) => `codekavi-chat-prefill-${repoId}`;

export function setChatPrefill(repoId: string, text: string): void {
  try {
    window.sessionStorage.setItem(key(repoId), text.slice(0, 2000));
  } catch {
    /* storage blocked: Chat opens with an empty box */
  }
}

/** The pending prefill for this repo, removed as it's read. */
export function takeChatPrefill(repoId: string): string {
  try {
    const v = window.sessionStorage.getItem(key(repoId));
    if (v !== null) window.sessionStorage.removeItem(key(repoId));
    return v ?? "";
  } catch {
    return "";
  }
}
