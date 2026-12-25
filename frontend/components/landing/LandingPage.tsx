"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { LoginDialog } from "./LoginDialog";
import { Suspense, useEffect, useRef, useState } from "react";
import "./landing.css";
import { useAuth } from "@/lib/auth-context";
import { validateRepoUrl } from "@/lib/validation";

import { RepositoryGraph } from "./RepositoryGraph";

const STEPS: [name: string, detail: string][] = [
  ["Clone", "Copy the repository"],
  ["Traverse", "Skip dependencies and build files"],
  ["Analyze", "Read source files"],
  ["Classify", "Identify file roles"],
  ["Graph", "Map dependencies"],
  ["Select", "Find key files"],
  ["Index", "Make code searchable"],
  ["Complete", "Workspace ready"],
];

const reducedMotion = () =>
  typeof window !== "undefined" &&
  window.matchMedia("(prefers-reduced-motion: reduce)").matches;

export default function LandingPage() {
  const navRef = useRef<HTMLElement>(null);

  const router = useRouter();
  const { user } = useAuth();
  const [repoInput, setRepoInput] = useState("");
  const [repoError, setRepoError] = useState<string | null>(null);

  const [loginNext, setLoginNext] = useState<string | null>(null);

  const submitRepo = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    const result = validateRepoUrl(repoInput);
    if (!result.valid) {
      setRepoError(result.error);
      return;
    }

    setRepoError(null);
    const destination = `/dashboard?analyze=${encodeURIComponent(result.normalized)}`;

    if (user) router.push(destination);
    else setLoginNext(destination);
  };

  /* ── the pill nav hides on the way down, returns on the way up ── */
  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    let lastY = window.scrollY;
    let queued = false;

    const onScroll = () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        const y = window.scrollY;
        const delta = y - lastY;
        if (y < 80 || delta < -6) nav.classList.remove("is-hidden");
        else if (delta > 6) nav.classList.add("is-hidden");
        if (Math.abs(delta) > 6 || y < 80) lastY = y;
        queued = false;
      });
    };

    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

  /* ── pipeline ── */
  const [step, setStep] = useState(-1);
  const stagesRef = useRef<HTMLElement>(null);
  const stepTimer = useRef<ReturnType<typeof setTimeout> | undefined>(
    undefined,
  );

  useEffect(() => {
    const section = stagesRef.current;
    if (!section) return;
    const calm = reducedMotion();
    let current = -1;

    const tick = () => {
      current += 1;
      setStep(current);
      if (current < STEPS.length) {
        stepTimer.current = setTimeout(tick, calm ? 0 : 850);
      }
    };

    const observer = new IntersectionObserver(
      ([entry]) => {
        clearTimeout(stepTimer.current);
        current = -1;
        setStep(-1);
        if (!entry.isIntersecting) return;
        if (calm) {
          current = STEPS.length;
          setStep(STEPS.length);
          return;
        }
        stepTimer.current = setTimeout(tick, 0);
      },
      { threshold: 0.55 },
    );
    observer.observe(section);

    return () => {
      clearTimeout(stepTimer.current);
      observer.disconnect();
    };
  }, []);

  const jumpToStep = (index: number) => {
    clearTimeout(stepTimer.current);
    setStep(index);
  };

  const finished = step >= STEPS.length;

  return (
    <div className="lp">
      <header className="pill-nav" aria-label="Main Navigation" ref={navRef}>
        <a className="pill-nav__logo" href="#top">
          <svg width="20" height="20" viewBox="0 0 26 26" aria-hidden="true">
            <path
              d="M5 20 13 6l8 14M5 20h16"
              fill="none"
              stroke="#CF9D7B"
              strokeWidth="2"
            />
            <circle cx="13" cy="6" r="3.4" fill="#CF9D7B" />
            <circle cx="5" cy="20" r="3" fill="#F1E6DA" />
            <circle
              cx="21"
              cy="20"
              r="3"
              fill="none"
              stroke="#E0674B"
              strokeWidth="2"
            />
          </svg>
          <span>CodeKAVI</span>
        </a>
        <nav aria-label="Main">
          <a href="#stages">Pipeline</a>
        </nav>
        {user ? (
          <Link className="pill-nav__btn" href="/dashboard">Dashboard</Link>
        ) : (
          <button
            className="pill-nav__btn"
            aria-haspopup="dialog"
            onClick={() => setLoginNext("/dashboard")}
          >
            Launch app
          </button>
        )}
      </header>

      <Suspense fallback={null}>
        <LoginDialog destination={loginNext} onDismiss={() => setLoginNext(null)} />
      </Suspense>

      <main id="top">
        <section className="hero" aria-labelledby="h1">
          <RepositoryGraph />
          <div className="wrap">
            <div className="hero__text">
              <h1 id="h1">Read any repository like you wrote it.</h1>
              <p className="lead">
                Map a public repository and trace answers back to the code.
              </p>
              <form className="repo" onSubmit={submitRepo} noValidate>
                <label htmlFor="lp-repo" className="sr">
                  Repository URL
                </label>
                <div className={repoError ? "repo__field is-bad" : "repo__field"}>
                  <input
                    id="lp-repo"
                    type="text"
                    value={repoInput}
                    onChange={(event) => {
                      setRepoInput(event.target.value);
                      if (repoError) setRepoError(null);
                    }}
                    placeholder="owner/repository"
                    spellCheck={false}
                    autoComplete="off"
                    autoCapitalize="off"
                    aria-invalid={repoError ? true : undefined}
                    aria-describedby={repoError ? "lp-repo-error" : undefined}
                  />
                  <button className="btn btn--p" type="submit">
                    Analyze
                  </button>
                </div>
                {repoError && (
                  <p className="repo__err" id="lp-repo-error" role="alert">
                    {repoError}
                  </p>
                )}
              </form>

            </div>
          </div>
        </section>

        <section
          className="pipe"
          id="stages"
          aria-labelledby="p-h"
          ref={stagesRef}
        >
          <div className="pipe__in wrap">
            <div className="head" style={{ margin: 0 }}>
              <h2 id="p-h">How analysis works</h2>
              <div className="bar" aria-hidden="true">
                <i
                  style={{
                    width: `${Math.min(
                      100,
                      ((step + 1) / STEPS.length) * 100,
                    )}%`,
                  }}
                />
              </div>
            </div>
            <div>
              <ol className="st">
                {STEPS.map(([name, detail], index) => {
                  const on = step === index && !finished;
                  const done = step > index || finished;
                  return (
                    <li
                      key={name}
                      className={on ? "on" : done ? "done" : undefined}
                    >
                      <button
                        type="button"
                        className="stb"
                        aria-current={on ? "step" : undefined}
                        onClick={() => jumpToStep(index)}
                      >
                        <b>{String(index + 1).padStart(2, "0")}</b>
                        <em>{name}</em>
                        <span>{detail}</span>
                      </button>
                    </li>
                  );
                })}
              </ol>
            </div>
          </div>
        </section>
      </main>

      <footer className="close" aria-labelledby="c-h">
        <div className="wrap">
          <div className="head" style={{ margin: 0 }}>
            <h2 id="c-h">Point it at the repository you inherited.</h2>
            <p>
              Start exploring in under 30 seconds. It works with public GitHub,
              GitLab and Bitbucket repositories, there is nothing to install,
              and you can wipe an analyzed repository with one click.
            </p>
            <p>
              <a className="btn btn--p" href="#report">
                See a report
              </a>
            </p>
          </div>
          <p className="big" aria-hidden="true">
            CodeKAVI
          </p>
          <div className="foot">
            <span>
              &copy; 2026 CodeKAVI · Powered by Rune Architecture Engine
            </span>
            <nav aria-label="Footer">
              <Link href="/privacy">Privacy</Link>
              <Link href="/terms">Terms</Link>
              <a href="https://github.com/your-org/codekavi">GitHub</a>
            </nav>
          </div>
        </div>
      </footer>
    </div>
  );
}
