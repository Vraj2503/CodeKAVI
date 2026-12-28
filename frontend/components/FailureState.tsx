"use client";

/**
 * The one screen every classified failure renders.
 *
 * Before this, each surface improvised: the Graph page printed the backend's
 * `detail` string in red with no action at all (QA-003), and the visualization
 * panel printed `err.message` under a fixed "Generation Failed" heading. Both
 * showed transport facts and neither offered the fix — even for the auth case,
 * where the fix is a single button.
 *
 * Keep retries brief. Explain failures that need a different action.
 */

import Link from "next/link";
import { usePathname, useSearchParams } from "next/navigation";
import { AlertCircle, LogIn, RefreshCw, Search } from "lucide-react";
import type { HumanFailure } from "@/lib/errors";

const BTN =
  "wb-action inline-flex items-center gap-2 rounded-lg bg-foreground px-5 py-2.5 " +
  "text-[13px] font-medium text-background shadow-pop " +
  "transition-colors duration-150 ease-out hover:bg-foreground/88 " +
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background";

function ErrorMark() {
  return (
    <svg
      aria-hidden="true"
      className="mb-4 text-destructive"
      width="116"
      height="64"
      viewBox="0 0 116 64"
      fill="currentColor"
    >
      <path opacity=".12" d="M58 6 89 58H27Z" />
      <g fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round">
        <path d="M43 30 56 8Q58 5 60 8L73 30" />
        <path d="M34 45 29 54Q27 58 32 58H84Q89 58 87 54L82 45" />
        <path d="M58 24V33M44 35 41 40M80 35 83 40M62 37V40" />
      </g>
      <circle cx="58" cy="48" r="2.4" />
      <path d="M18 34H34V36H18ZM86 39H98V41H86ZM90 29H94V31H90Z" />
      <path opacity=".45" d="M6 39H22V41H6ZM25 27H30V29H25ZM96 34H111V36H96Z" />
    </svg>
  );
}

export function FailureState({
  failure,
  onRetry,
  retryTitle,
}: {
  failure: HumanFailure;
  onRetry?: () => void;
  retryTitle: string;
}) {
  const pathname = usePathname();
  const search = useSearchParams().toString();

  // Come back to exactly this chart after signing in. `/auth/callback` already
  // honours `next`; T17 is what started sending it.
  const next = encodeURIComponent(search ? `${pathname}?${search}` : pathname);
  const canRetry = failure.action === "retry" && !!onRetry;

  return (
    <div className="flex h-full w-full flex-col items-center justify-center p-10 text-center">
      {canRetry ? (
        <ErrorMark />
      ) : (
        <div className="mb-4 flex items-center gap-2 text-destructive">
          <AlertCircle size={15} aria-hidden="true" />
          <span className="font-mono text-[10px] uppercase tracking-[0.14em]">
            Failed
          </span>
        </div>
      )}
      <h3 role="alert" className="max-w-md text-xl font-semibold tracking-[-0.02em] text-foreground">
        {canRetry ? retryTitle : failure.title}
      </h3>
      {!canRetry && (
        <p className="mt-2 max-w-md text-[14px] leading-relaxed text-muted-foreground">
          {failure.body}
        </p>
      )}

      <div className="mt-7">
        {failure.action === "sign-in" && (
          <Link href={`/login?next=${next}`} className={BTN}>
            <LogIn size={16} aria-hidden="true" />
            Sign in
          </Link>
        )}

        {failure.action === "reanalyze" && (
          <Link href="/dashboard" className={BTN}>
            <Search size={16} aria-hidden="true" />
            Analyze it again
          </Link>
        )}

        {canRetry && (
          <button type="button" onClick={onRetry} className={BTN}>
            <RefreshCw size={16} aria-hidden="true" />
            Try again
          </button>
        )}
      </div>
    </div>
  );
}
