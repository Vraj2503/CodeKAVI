"use client";

import { useEffect, useRef } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { X } from "lucide-react";
import { useAuth } from "@/lib/auth-context";
import { loginDestination } from "@/lib/login-destination";
import { LoginForm } from "@/components/ui/login-form";

/**
 * A first sign-in is the only time `last_sign_in_at` is within seconds of
 * `created_at`. There is no counter to read, and waiting for a second visit to
 * show the welcome would be too late to be useful.
 */
function isFirstTimeAccount(
  user: { created_at?: string; last_sign_in_at?: string } | null,
): boolean {
  if (!user) return false;
  const created = user.created_at ? Date.parse(user.created_at) : NaN;
  if (Number.isNaN(created)) return false;
  const lastSignIn = user.last_sign_in_at
    ? Date.parse(user.last_sign_in_at)
    : NaN;
  if (Number.isNaN(lastSignIn)) return true;
  return Math.abs(lastSignIn - created) < 60_000;
}

export function LoginDialog({ destination, onDismiss }: {
  destination: string | null;
  onDismiss: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const { user, loading } = useAuth();
  const router = useRouter();
  const params = useSearchParams();
  const target = destination ?? params.get("login");
  const next = loginDestination(target);

  useEffect(() => {
    if (loading || target === null) return;
    if (user) {
      router.replace(
        next === "/dashboard" && isFirstTimeAccount(user)
          ? "/dashboard?firstTime=true"
          : next,
      );
    } else {
      dialog.current?.showModal();
    }
  }, [loading, user, target, next, router]);

  if (loading || user || target === null) return null;

  function dismiss() {
    if (params.has("login")) {
      const url = new URL(window.location.href);
      url.searchParams.delete("login");
      url.searchParams.delete("error");
      window.history.replaceState(null, "", url);
    }
    onDismiss();
  }

  return (
    <dialog
      className="login-dialog"
      ref={dialog}
      aria-labelledby="login-heading"
      aria-describedby="login-description"
      onClose={dismiss}
      onClick={(event) => {
        if (event.target === event.currentTarget) event.currentTarget.close();
      }}
    >
      <svg
        width="100%"
        height="96"
        viewBox="0 0 432 96"
        preserveAspectRatio="xMidYMid slice"
        fill="var(--acc)"
        aria-hidden
      >
        <g fill="none" stroke="var(--acc)" strokeWidth="1.25">
          <path d="M0 68H432" strokeOpacity=".35" />
          <path d="M88 68C112 68 110 44 134 44H154C180 44 178 68 204 68" strokeOpacity=".8" />
          <path d="M134 44C162 44 158 24 186 24H214C256 24 248 68 292 68" strokeOpacity=".6" />
          <path d="M204 68C232 68 230 86 258 86H294C320 86 318 68 344 68" strokeOpacity=".55" />
        </g>
        <circle cx="88" cy="68" r="3.5" />
        <circle cx="134" cy="44" r="4" />
        <circle cx="152" cy="68" r="3" />
        <circle cx="204" cy="68" r="4" fill="var(--ink)" />
        <circle cx="292" cy="68" r="4" fill="var(--amb)" />
        <circle cx="344" cy="68" r="3.5" />
        <g fill="var(--paper)" stroke="var(--acc)" strokeWidth="1.5">
          <circle cx="186" cy="24" r="3.5" />
          <circle cx="258" cy="86" r="3.5" />
        </g>
      </svg>
      <div>
        <h2 id="login-heading">Open your workbench</h2>
        <p id="login-description">Sign in to save your code maps and reports.</p>
        <LoginForm
          next={next}
          callbackFailed={params.get("error") === "auth_callback_failed"}
        />
        <button
          className="login-close"
          aria-label="Close sign-in"
          onClick={() => dialog.current?.close()}
        >
          <X size={18} aria-hidden />
        </button>
      </div>
    </dialog>
  );
}
