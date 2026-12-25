"use client";

import { useEffect, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  BookMarked,
  Search,
  Trash2,
  MessageSquare,
  RotateCw,
} from "lucide-react";
import { toast } from "sonner";
import { deleteSession, type Session } from "@/lib/sessions";
import { RepositoryListSkeleton } from "./skeletons";

export const ITEMS_PER_PAGE = 20;

interface RepositoryHistoryProps {
  /** Newest first — `getSessions` already orders by `updated_at` descending. */
  sessions: Session[];
  loading: boolean;
  error: string | null;
  onRetry: () => void;
  onDeleted: (id: string) => void;
  onOpen: (session: Session) => void;
}

function topLanguages(languages: Record<string, number> | null): string {
  if (!languages) return "";
  return Object.entries(languages)
    .sort(([, a], [, b]) => b - a)
    .slice(0, 3)
    .map(([language]) => language)
    .join(" · ");
}

export function RepositoryHistory({
  sessions,
  loading,
  error,
  onRetry,
  onOpen,
  onDeleted,
}: RepositoryHistoryProps) {
  const [rawPage, setRawPage] = useState(1);

  const panel = useRef<HTMLElement>(null);
  const [capacity, setCapacity] = useState(ITEMS_PER_PAGE);
  const [query, setQuery] = useState("");
  const [target, setTarget] = useState<Session | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [failed, setFailed] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    if (target) dialog.current?.showModal();
  }, [target]);

  function changePage(next: number) {
    setRawPage(next);
    heading.current?.focus();

  }

  async function confirmDelete() {
    if (!target || deleting) return;
    setDeleting(true);
    setFailed(false);
    const deleted = await deleteSession(target.id).catch(() => false);
    setDeleting(false);
    if (!deleted) {
      setFailed(true);
      return;
    }
    const row = trigger.current?.parentElement;
    const neighbor = row?.nextElementSibling ?? row?.previousElementSibling;
    dialog.current?.close();
    onDeleted(target.id);
    const next = neighbor?.querySelector<HTMLButtonElement>(".db-row") ?? heading.current;
    next?.focus();
    toast.success(`Deleted the analysis for ${target.owner}/${target.repo_name}`);
    try {
      const key = `codekavi-session-${target.repo_id}`;
      if (sessionStorage.getItem(key) === target.id) {
        sessionStorage.removeItem(key);
        sessionStorage.removeItem(`codekavi-session-meta-${target.repo_id}`);
      }
    } catch {
      // Storage may be disabled. The server has already confirmed deletion.
    }
  }

  // Frozen at first render: a relative timestamp computed during the server
  // pass and again on the client would differ by a second and hydrate wrong.
  const [now] = useState(() => Date.now());

  const term = query.trim().toLowerCase();
  const matches = sessions.filter(({ owner, repo_name }) =>
    `${owner}/${repo_name}`.toLowerCase().includes(term),
  );
  useEffect(() => {
    const history = panel.current;
    const grid = history?.parentElement;
    const bar = history?.firstElementChild;
    if (!grid || !bar || !history || typeof ResizeObserver === "undefined") return;
    function measure() {
      const available = grid!.clientHeight - bar!.getBoundingClientRect().height - 2;
      if (available <= 0) return;
      const rowHeight = parseFloat(getComputedStyle(history!).getPropertyValue("--history-row-height"));
      if (!rowHeight) return;
      const fits = Math.min(ITEMS_PER_PAGE, Math.floor(available / rowHeight));
      const pager = matches.length > fits ? 52 : 0;
      setCapacity(Math.max(1, Math.min(ITEMS_PER_PAGE, Math.floor((available - pager) / rowHeight))));
    }
    const observer = new ResizeObserver(measure);
    observer.observe(grid);
    observer.observe(bar);
    measure();
    return () => observer.disconnect();
  }, [matches.length]);

  const totalPages = Math.max(1, Math.ceil(matches.length / capacity));
  const page = Math.min(rawPage, totalPages);
  const start = (page - 1) * capacity;
  const visible = matches.slice(start, start + capacity);

  const relativeTime = (iso: string) => {
    const then = new Date(iso).getTime();
    if (Number.isNaN(then)) return "unknown";
    const minutes = Math.floor((now - then) / 60_000);
    if (minutes < 1) return "just now";
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    if (days < 30) return `${days}d ago`;
    return new Date(iso).toLocaleDateString();
  };

  const absoluteTime = (iso: string) => {
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? iso : date.toLocaleString();
  };

  return (
    <section ref={panel} className="db-win db-history" aria-labelledby="history-heading">
      <div className="db-win__bar">
        <h2 id="history-heading" ref={heading} tabIndex={-1}>Recent analyses</h2>
        {!loading && !error && sessions.length > 0 && (
          <>
            <em aria-live="polite">{matches.length}</em>
            <label className="db-search">
              <Search size={16} aria-hidden />
              <input type="search" aria-label="Find a repository" placeholder="Find a repository"
                value={query} onChange={(event) => {
                  setQuery(event.target.value);
                  setRawPage(1);
                }} />
            </label>
          </>
        )}
      </div>

      {loading ? (
        <RepositoryListSkeleton />
      ) : error ? (
        <div className="db-fail" role="alert">
          <p className="db-fail__t">Repository history unavailable.</p>
          <p className="db-fail__b">{error}</p>
          <button type="button" className="db-sbtn" onClick={onRetry}>
            <RotateCw size={13} aria-hidden />
            Try again
          </button>
        </div>
      ) : sessions.length === 0 ? (
        <div className="db-empty">
          <p className="db-empty__t">No repositories analyzed yet</p>
          <p className="db-empty__b">
            Paste a repository above. The analysis lands here, and stays until
            you remove it.
          </p>
        </div>
      ) : (
        <>
          {!matches.length && (
            <div className="db-empty" role="status">
              <p>No matching repositories</p>
              <button className="db-sbtn" onClick={() => setQuery("")}>Clear search</button>
            </div>
          )}
          <div className="db-rows">
            {visible.map((session) => {
              const languages = topLanguages(session.languages);
              return (
                <div key={session.id} className="db-entry">
                  <button type="button" onClick={() => onOpen(session)} className="db-row">
                    <BookMarked className="db-row__n" size={18} aria-hidden />
                    <span className="db-row__stack">
                      <span className="db-row__repo">
                        <span>{session.owner}/</span>
                        {session.repo_name}
                      </span>
                      {languages && (
                        <span className="db-row__langs">{languages}</span>
                      )}
                    </span>

                    <span className="db-row__aside">
                      <span className="db-row__msgs">
                        <MessageSquare size={12} aria-hidden />
                        {session.message_count ?? 0}
                      </span>
                      <time
                        className="db-row__time"
                        dateTime={session.updated_at}
                        title={absoluteTime(session.updated_at)}
                        aria-label={`Last analyzed ${absoluteTime(session.updated_at)}`}
                      >
                        {relativeTime(session.updated_at)}
                      </time>
                      <ChevronRight
                        size={14}
                        className="db-row__go"
                        aria-hidden
                      />
                    </span>
                  </button>
                  <button type="button" className="db-trash"
                    aria-label={`Delete analysis for ${session.owner}/${session.repo_name}`}
                    title="Delete analysis"
                    aria-haspopup="dialog"
                    onClick={(event) => {
                      trigger.current = event.currentTarget;
                      setTarget(session);
                      setFailed(false);
                    }}>
                    <Trash2 size={16} aria-hidden />
                  </button>
                </div>
              );
            })}
          </div>

          {totalPages > 1 && (
            <nav className="db-pager" aria-label="Repository history pages">
              <span>
                {start + 1}–{Math.min(start + capacity, matches.length)}{" "}
                of {matches.length}
              </span>
              <span className="db-pager__btns">
                <button
                  type="button"
                  className="db-sbtn"
                  onClick={() => changePage(page - 1)}
                  disabled={page === 1}
                  aria-label="Previous page"
                >
                  <ChevronLeft size={14} aria-hidden />
                </button>
                <span>
                  {page} / {totalPages}
                </span>
                <button
                  type="button"
                  className="db-sbtn"
                  onClick={() => changePage(page + 1)}
                  disabled={page === totalPages}
                  aria-label="Next page"
                >
                  <ChevronRight size={14} aria-hidden />
                </button>
              </span>
            </nav>
          )}
        </>
      )}
      <dialog ref={dialog} className="db-confirm" aria-labelledby="delete-title"
        aria-describedby="delete-detail" onClose={() => setTarget(null)} onCancel={(event) => {
          if (deleting) event.preventDefault();
        }}>
        <h2 id="delete-title">Delete analysis?</h2>
        <p id="delete-detail">
          This permanently deletes the saved analysis and chat for{" "}
          <strong>{target?.owner}/{target?.repo_name}</strong>.
          The GitHub repository stays unchanged.
        </p>
        {failed && <p role="alert" className="db-err">Could not delete this analysis. Try again.</p>}
        <div>
          <button className="db-sbtn" disabled={deleting} onClick={() => dialog.current?.close()}>Cancel</button>
          <button className="db-btn" disabled={deleting} onClick={confirmDelete}>
            {deleting ? "Deleting..." : "Delete analysis"}
          </button>
        </div>
      </dialog>
    </section>
  );
}

export default RepositoryHistory;
