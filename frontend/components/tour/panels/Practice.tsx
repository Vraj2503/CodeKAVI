"use client";

/**
 * What the tour asks: predict the next hop on the map (A1) and on the street, which endpoints
 * break (the blast-radius pick), the due-card review (A2), and answering a question for the
 * grader (A3). Ported from docs/mockups/v2/recall.js and grader.js.
 */

import { TwinOrbit } from "@/components/twin-orbit";
import { AlertTriangle, Check, ChevronLeft, ChevronRight, HelpCircle, RefreshCw } from "lucide-react";
import type { StreetModel } from "@/lib/tour/engine/types";
import { fmt, ghUrl, plural, RichText } from "@/lib/tour/format";
import { gradeRetryable, type GradeFailure } from "@/lib/tour/practice";
import {
  cardStatus, dayLabel, decideLine, mapAnswer, mapPrompts, mapQuestion, nextDue, parseCard, scheduleLine,
} from "@/lib/tour/recall";
import type { GradePoint } from "@/lib/tour/types";
import type { MapPromptState, PickPromptState, StreetPromptState } from "@/lib/tour/view";
import type { TourCtx } from "../context";
import { Chip, CiteLink, shortPath, tone } from "../parts";
import { Frame, TourHeader } from "./Core";
import { Method, splitRoute } from "./Depth";

function StorageBanner({ ctx }: { ctx: TourCtx }) {
  if (ctx.recall.persist) return null;
  return (
    <div className="banner warn">
      <AlertTriangle aria-hidden="true" />
      <span>This browser won&apos;t let the page store anything, so recall works for this visit only.</span>
    </div>
  );
}

function reviewTag(ctx: TourCtx): string | null {
  const r = ctx.view.review;
  return r && r.i < r.queue.length ? `Review · card ${r.i + 1} of ${r.queue.length}` : null;
}

function nextCardLabel(ctx: TourCtx): string {
  const r = ctx.view.review;
  return r && r.i < r.queue.length - 1 ? `Next card (${r.i + 2} of ${r.queue.length})` : "Finish the review";
}

/* ── Predict on the map ────────────────────────────────────────────── */

export function MapPromptPanel({ ctx, pr }: { ctx: TourCtx; pr: MapPromptState }) {
  const { model } = ctx;
  const p = { ch: pr.ch, at: pr.at, dir: pr.dir };
  const ans = mapAnswer(model, p);
  const ansIds = new Set(ans.map((a) => a.id));
  const done = pr.answered;
  const inLearn = !pr.review;
  const sel = new Set(pr.sel);
  const all = mapPrompts(model);
  const nth = all.findIndex((x) => x.ch === pr.ch) + 1;
  const where = pr.review
    ? "From an earlier tour"
    : `Predict · map question ${nth || 1} of ${Math.max(all.length, nth, 1)} in this tour`;
  const returnStop = model.stops[pr.returnStep];
  const header = inLearn ? (
    <TourHeader ctx={ctx} />
  ) : (
    <div className="row">
      <span className="eyebrow grow">{reviewTag(ctx) ?? "Predict"}</span>
    </div>
  );
  const keys = (
    <div className="keys desk-only">
      {inLearn && (
        <span>
          <kbd>←</kbd> <kbd>Esc</kbd> back
        </span>
      )}
      <span>
        <kbd>→</kbd> {done ? "continue" : sel.size ? "check" : "skip"}
      </span>
    </div>
  );
  return (
    <Frame
      header={header}
      footer={
        <>
          <div className="navrow">
            {inLearn && (
              <button type="button" className="btn" onClick={ctx.leaveMapPrompt}>
                <ChevronLeft aria-hidden="true" />
                Back
              </button>
            )}
            {done ? (
              <button type="button" className="btn primary" onClick={() => ctx.finishPrompt()}>
                <span className="nx">
                  {pr.review
                    ? nextCardLabel(ctx)
                    : `Continue to ${returnStop ? (returnStop.id === "recap" ? "the recap" : ctx.stageName(returnStop.id)) : "the tour"}`}
                </span>
                <ChevronRight aria-hidden="true" />
              </button>
            ) : (
              <>
                <button type="button" className="btn" onClick={() => ctx.finishPrompt({ skipped: true })}>
                  Skip
                </button>
                <button type="button" className="btn primary" onClick={ctx.answerMap} disabled={!sel.size}>
                  <span className="nx">Check</span>
                </button>
              </>
            )}
          </div>
          {keys}
        </>
      }
    >
      <StorageBanner ctx={ctx} />
      <div className="sec">
        <span className="eyebrow">{where}</span>
        <h2 className="question">{mapQuestion(model, p)}</h2>
        {!done && (
          <p className="muted small">
            Choose them on the map or in the list, then check.{inLearn ? " The ⋯ menu turns these prompts off." : ""}
          </p>
        )}
      </div>
      <div className="sec">
        <span className="eyebrow">
          <span>Your answer</span>
          <span>{done ? "" : `${sel.size} chosen`}</span>
        </span>
        <div className="picks stages" role="group" aria-label="Parts of the system">
          {model.system.nodes
            .filter((n) => n.id !== p.at && n.id !== "client")
            .map((n) => {
              const on = sel.has(n.id);
              const cls = done ? (ansIds.has(n.id) ? (on ? "ok" : "miss") : on ? "bad" : "") : "";
              return (
                <button
                  key={n.id}
                  type="button"
                  aria-pressed={on}
                  className={cls}
                  disabled={!!done}
                  onClick={() => ctx.toggleStage(n.id)}
                >
                  {n.label}
                </button>
              );
            })}
        </div>
      </div>
      {done && (
        <div className={`feedback ${done.ok ? "ok" : "bad"}`} role="status">
          <span>
            <b>{done.ok ? "Right." : "Not quite."}</b> {ctx.stageName(p.at)} {p.dir === "out" ? "sends to" : "is reached by"}:
          </span>
          <span>
            {ans.map((a, i) => (
              <span key={a.id}>
                {i > 0 ? ", " : ""}
                <b>{ctx.stageName(a.id)}</b>{" "}
                <span className="muted">
                  ({a.label}
                  {a.back ? `, answered with ${a.back}` : ""})
                </span>
              </span>
            ))}
          </span>
          {pr.sel.some((x) => !ansIds.has(x)) && (
            <span>Not directly: {pr.sel.filter((x) => !ansIds.has(x)).map(ctx.stageName).join(", ")}.</span>
          )}
          <span className="muted small">{scheduleLine(pr.card)}</span>
        </div>
      )}
    </Frame>
  );
}

/* ── Predict on the street ─────────────────────────────────────────── */

export function StreetPromptPanel({ ctx, pr, street }: { ctx: TourCtx; pr: StreetPromptState; street: StreetModel | null }) {
  const cm = ctx.calls;
  if (!cm) return null;
  const sp = pr.sp;
  const done = pr.answered;
  const parentSym = cm.syms[sp.parentS];
  const answer = cm.syms[sp.s];
  const parent = `${parentSym.n}()`;
  const prev = sp.prevS != null ? `${cm.syms[sp.prevS].n}()` : null;
  const order = street?.order.length ?? 0;
  const href = sp.lines.length ? ghUrl(ctx.model.repo, parentSym.path, sp.lines[0]) : null;
  const tag = reviewTag(ctx);
  return (
    <Frame
      header={
        <div className="row">
          {pr.review ? (
            <span className="eyebrow grow">{tag}</span>
          ) : (
            <button type="button" className="btn ghost sm" onClick={() => ctx.go("follow")}>
              <ChevronLeft aria-hidden="true" /> All requests
            </button>
          )}
        </div>
      }
      footer={
        done ? (
          <div className="navrow">
            <button type="button" className="btn primary" onClick={() => ctx.finishPrompt()}>
              <span className="nx">{pr.review ? nextCardLabel(ctx) : "Continue"}</span>
              <ChevronRight aria-hidden="true" />
            </button>
          </div>
        ) : (
          <div className="navrow">
            <button type="button" className="btn" onClick={() => ctx.finishPrompt({ skipped: true })}>
              Skip
            </button>
            {!pr.review && (
              <button type="button" className="btn" onClick={ctx.predictOff}>
                Turn Predict off
              </button>
            )}
          </div>
        )
      }
    >
      <StorageBanner ctx={ctx} />
      <div className="sec">
        <span className="eyebrow">{pr.review ? `From ${pr.route}` : `Predict · step ${sp.i + 1} of ${order}`}</span>
        <h2 className="question">
          {prev ? (
            <>
              After <code>{prev}</code>, what does <code>{parent}</code> call next?
            </>
          ) : (
            <>
              What does <code>{parent}</code> call first?
            </>
          )}
        </h2>
        <p className="muted small">
          The next block is hidden. It&apos;s in {ctx.stageName(answer.stage)}, a different stage from <code>{parent}</code>.
        </p>
      </div>
      <div className="opts" role="group" aria-label="Choices">
        {sp.opts.map((name, k) => {
          const cls = done ? (name === answer.n ? "ok" : name === done.choice ? "bad" : "") : "";
          return (
            <button key={name} type="button" className={`opt ${cls}`} disabled={!!done} onClick={() => ctx.answerStreet(name)}>
              <i>{"ABCD"[k]}</i>
              {name}()
            </button>
          );
        })}
      </div>
      {done && (
        <div className={`feedback ${done.ok ? "ok" : "bad"}`} role="status">
          <span>
            <b>{done.ok ? "Right." : "Not quite."}</b> It calls <code>{answer.n}()</code>
            {answer.path !== parentSym.path ? (
              <>
                {" "}
                in <code>{answer.path.split("/").pop()}</code>
              </>
            ) : null}
            : called{" "}
            {sp.lines.length ? (
              <>
                at line {sp.lines.join(", ")} of{" "}
                {href ? (
                  <a className="cite" href={href} target="_blank" rel="noreferrer noopener">
                    {shortPath(parentSym.path)}
                  </a>
                ) : (
                  shortPath(parentSym.path)
                )}
                , inside <code>{parentSym.n}</code>
              </>
            ) : (
              <>
                inside <code>{parentSym.n}</code>
              </>
            )}
            .
          </span>
          {!done.ok && (
            <span>
              You picked <code>{done.choice}()</code>, which {parent} doesn&apos;t call.
            </span>
          )}
          <span className="muted small">{scheduleLine(pr.card)}</span>
        </div>
      )}
      {street && !pr.review && <p className="fine">The street behind this card is paused at step {street.step + 1}.</p>}
    </Frame>
  );
}

/* ── Which endpoints break ─────────────────────────────────────────── */

export function PickPanel({ ctx, pr }: { ctx: TourCtx; pr: PickPromptState }) {
  const cm = ctx.calls;
  if (!cm) return null;
  const done = pr.answered;
  const fn = `${cm.syms[pr.pk.s].n}()`;
  const sel = new Set(pr.sel);
  const v = ctx.view;
  const back = pr.inStack ? (
    <button type="button" className="btn ghost sm" onClick={() => ctx.patch({ prompt: null })}>
      <ChevronLeft aria-hidden="true" /> Back to the stack
    </button>
  ) : v.from ? (
    <button type="button" className="btn ghost sm" onClick={() => ctx.go("street", { route: v.from ?? undefined })}>
      <ChevronLeft aria-hidden="true" /> Back to {v.from}
    </button>
  ) : v.ret ? (
    <button type="button" className="btn ghost sm" onClick={() => ctx.goRet(v.ret)}>
      <ChevronLeft aria-hidden="true" /> Back to {v.ret.label}
    </button>
  ) : (
    <button type="button" className="btn ghost sm" onClick={() => ctx.go("home")}>
      <ChevronLeft aria-hidden="true" /> Tour home
    </button>
  );
  return (
    <Frame
      header={<div className="row">{pr.review ? <span className="eyebrow grow">{reviewTag(ctx)}</span> : back}</div>}
      footer={
        done ? (
          <div className="navrow">
            <button type="button" className="btn primary" onClick={() => ctx.finishPrompt()}>
              <span className="nx">{pr.review ? nextCardLabel(ctx) : "See the whole stack"}</span>
              <ChevronRight aria-hidden="true" />
            </button>
          </div>
        ) : (
          <div className="navrow">
            <button type="button" className="btn" onClick={() => ctx.finishPrompt({ skipped: true })}>
              Skip
            </button>
            <button type="button" className="btn primary" onClick={ctx.answerPick} disabled={!sel.size}>
              <span className="nx">Check</span>
            </button>
          </div>
        )
      }
    >
      <StorageBanner ctx={ctx} />
      <div className="sec">
        <span className="eyebrow">Blast radius</span>
        <h2 className="question">
          Which endpoints break if <code>{fn}</code> changes?
        </h2>
        {!done && (
          <p className="muted small">
            Pick every endpoint that stands on it. Some do, some don&apos;t. The stack stays hidden until you check.
          </p>
        )}
      </div>
      <div className="picks" role="group" aria-label="Endpoints">
        {pr.chips.map((c) => {
          const on = sel.has(c.r);
          const cls = done ? (c.t && on ? "ok" : !c.t && on ? "bad" : c.t && !on ? "miss" : "") : "";
          const [m, p] = splitRoute(c.r);
          return (
            <button key={c.r} type="button" aria-pressed={on} className={cls} disabled={!!done} onClick={() => ctx.togglePickChip(c.r)}>
              <Method m={m} />
              {p}
            </button>
          );
        })}
      </div>
      {done && (
        <div className={`feedback ${done.ok ? "ok" : "bad"}`} role="status">
          <span>
            <b>
              {done.right} of {pr.chips.length} right.
            </b>
            {done.missed.length > 0 && (
              <>
                {" "}
                You missed{" "}
                {done.missed.map((r, i) => (
                  <span key={r}>
                    {i > 0 ? ", " : ""}
                    <code>{r}</code>
                  </span>
                ))}
                .
              </>
            )}
            {done.extra.length > 0 && (
              <>
                {" "}
                {done.extra.map((r, i) => (
                  <span key={r}>
                    {i > 0 ? ", " : ""}
                    <code>{r}</code>
                  </span>
                ))}{" "}
                {done.extra.length === 1 ? "doesn't" : "don't"} touch it.
              </>
            )}
          </span>
          <span>
            In all, {fmt(pr.pk.eps.length)} endpoint{pr.pk.eps.length === 1 ? "" : "s"} stand on it; the stack shows why.
          </span>
          <span className="muted small">{scheduleLine(pr.card)}</span>
        </div>
      )}
    </Frame>
  );
}

/* ── Review (due cards) ────────────────────────────────────────────── */

export function ReviewPanel({ ctx }: { ctx: TourCtx }) {
  const { recall, model } = ctx;
  const r = ctx.view.review;
  // A summary needs at least one card answered or skipped; an empty queue is "Nothing due" (spec §11).
  const done = r && r.i >= r.queue.length && r.results.length > 0 ? r : null;
  const graded = done ? done.results.filter((x) => x.ok != null) : [];
  const right = graded.filter((x) => x.ok).length;
  const skippedN = done ? done.results.length - graded.length : 0;
  const nd = nextDue(recall.store);
  const anyCards = Object.keys(recall.store.cards).length > 0;
  const title = (id: string) => {
    const c = parseCard(id);
    if (c.kind === "map") {
      const ch = model.chapters[c.ch];
      return `Map · ${ch ? ch.title : "a chapter"}`;
    }
    if (c.kind === "street") return `Street · ${c.route}`;
    if (c.kind === "stands") return `Blast radius · ${c.sym.split("::").pop()}()`;
    if (c.kind === "why") return `Answer · ${ctx.stageName(c.ref.replace(/^stop:/, "").replace(/^design:/, ""))}`;
    return id;
  };
  return (
    <Frame
      header={
        <div className="row">
          <span className="eyebrow grow">Refresh my memory</span>
        </div>
      }
      footer={
        <div className="navrow">
          <button type="button" className="btn" onClick={() => ctx.go("home")}>
            <ChevronLeft aria-hidden="true" />
            Tour home
          </button>
          <button type="button" className="btn primary" onClick={() => ctx.go("recall", { step: 0 })}>
            <span className="nx">Continue to the refresher</span>
            <ChevronRight aria-hidden="true" />
          </button>
        </div>
      }
    >
      <StorageBanner ctx={ctx} />
      {done ? (
        <>
          <div className="sec">
            <span className="eyebrow">Due cards done</span>
            <h2>{graded.length ? `${right} of ${graded.length} right` : `${plural(skippedN, "card")} skipped`}</h2>
            <p className="muted small">
              {nd ? `Next card due ${dayLabel(nd)}.` : "Nothing else is scheduled."}
              {graded.length > right ? " The ones you missed come back tomorrow." : ""}
              {skippedN ? " Skipped cards stay due." : ""}
            </p>
          </div>
          <div className="t-list">
            {done.results.map((x) => {
              const s = cardStatus(recall.store, x.id);
              return (
                <div key={x.id} className="row">
                  <Chip token={x.ok === true ? "viz-cat-2" : x.ok === false ? "signal" : "viz-ink-dim"}>
                    {x.ok === true ? "right" : x.ok === false ? "missed" : "skipped"}
                  </Chip>
                  <span className="p">{title(x.id)}</span>
                  <span className={`status ${s.state}`}>{s.text}</span>
                </div>
              );
            })}
          </div>
        </>
      ) : (
        <div className="state">
          <span className="ico">
            <Check aria-hidden="true" />
          </span>
          <h2>Nothing due</h2>
          <p className="muted">
            {r?.queue.length
              ? "The due cards ask about parts of the analysis that aren't available right now, so they can't open."
              : nd
                ? `Next card due ${dayLabel(nd)}.`
                : anyCards
                  ? "Every card you've answered is learned, so none come back."
                  : "No cards yet. They come from the predict prompts in Learn and on a call street, from the blast-radius picks, and from answers you check."}
          </p>
        </div>
      )}
    </Frame>
  );
}

/* ── Answer it (the grader) ────────────────────────────────────────── */

/** Why a check came back without a verdict, in the UI's words (never the server's). */
const FAILURE_TEXT: Record<GradeFailure, string> = {
  gone: "This question changed since the tour loaded, so it can't be checked. Reload the tour to get the current questions.",
  reanalyzing: "The repository is being analysed again, so answers can't be checked for a moment. Try again shortly, or judge it yourself.",
  quota: "Today's quota is used up, so answers can't be checked until tomorrow. Judge this one yourself.",
  rate: "That's 60 checks this hour. Try again later, or judge this one yourself.",
  unavailable: "Couldn't grade it: neither grading model answered. Try again, or judge it yourself.",
  signin: "Your session has ended, so the answer couldn't be checked. Sign in again, or judge it yourself.",
  server: "The server couldn't check it. Try again, or judge it yourself.",
  timeout: "The check took too long. Try again, or judge it yourself.",
  network: "Couldn't reach the server. Check your connection and try again, or judge it yourself.",
};

const VERDICT: Record<string, [string, string]> = {
  correct: ["correct", "viz-cat-2"],
  partly: ["partly", "signal"],
  incorrect: ["incorrect", "destructive"],
  cannot_tell: ["can't tell", "viz-ink-dim"],
};

function PointCite({ ctx, p }: { ctx: TourCtx; p: GradePoint }) {
  const m = /^(.+):(\d+)$/.exec(p.cite || "");
  return (
    <>
      {m ? <CiteLink repo={ctx.model.repo} cite={{ file: m[1], line: Number(m[2]) }} /> : null}
      {!p.verified && <span className="unv">unverified cite</span>}
    </>
  );
}

export function Verdict({ ctx }: { ctx: TourCtx }) {
  const a = ctx.view.answer;
  if (!a) return null;
  if (a.busy) {
    return (
      <div className="g-wait" role="status">
        <TwinOrbit className="size-[12px]" aria-hidden="true" />
        <span>Checking your answer against the cited code…</span>
      </div>
    );
  }
  const r = a.result;
  if (!r || !r.ok) return null;
  const [vt, vc] = VERDICT[r.verdict] ?? [r.verdict, "viz-ink-dim"];
  const list = (cls: string, mark: string, label: string, pts: GradePoint[]) =>
    pts.length ? (
      <>
        <h4>{label}</h4>
        <ul>
          {pts.map((p, i) => (
            <li key={i} className={cls}>
              <i aria-hidden="true">{mark}</i>
              <span>
                {p.point} <PointCite ctx={ctx} p={p} />
              </span>
            </li>
          ))}
        </ul>
      </>
    ) : null;
  return (
    <div className="g-card" style={tone(vc)}>
      <header>
        <b className="tour-verdict-title">{vt}</b>
        <span className="mono">{r.model}</span>
      </header>
      {list("r", "✓", "Right", r.right)}
      {list("m", "–", "Missing", r.missing)}
      {list("w", "✗", "Wrong", r.wrong)}
      {r.note && <p className="note">{r.note}</p>}
      {!r.right.length && !r.missing.length && !r.wrong.length && !r.note && <p className="note">No points given.</p>}
    </div>
  );
}

export function AnswerPanel({ ctx }: { ctx: TourCtx }) {
  const a = ctx.view.answer;
  const tag = reviewTag(ctx);
  const header = (
    <div className="row">
      {tag && a?.review ? (
        <span className="eyebrow grow">{tag}</span>
      ) : (
        <button type="button" className="btn ghost sm" onClick={() => ctx.goRet(a?.back ?? null)}>
          <ChevronLeft aria-hidden="true" /> Back
        </button>
      )}
    </div>
  );
  if (!a) {
    return (
      <Frame header={header}>
        <p className="muted small">That question isn&apos;t here any more.</p>
      </Frame>
    );
  }
  const q = a.q;
  const r = a.result;
  const graded = !!r && r.ok;
  const refused = r && !r.ok ? r.error : null;
  const len = a.answer.trim().length;
  const short = a.tried && len < 15;
  const correct = graded && r.ok && r.verdict === "correct";
  const retry = refused === "unavailable" || gradeRetryable(a.failure);
  const gone = a.failure === "gone";
  const decide = (
    <>
      <button type="button" className={`btn${correct ? "" : " primary"}`} onClick={() => ctx.decide(false)}>
        <span className="nx">Not yet</span>
      </button>
      <button type="button" className={`btn${correct ? " primary" : ""}`} onClick={() => ctx.decide(true)}>
        <span className="nx">Got it</span>
        <ChevronRight aria-hidden="true" />
      </button>
    </>
  );
  const failureText = a.failure
    ? FAILURE_TEXT[a.failure]
    : refused === "unavailable"
      ? FAILURE_TEXT.unavailable
      : refused === "no_evidence"
        ? "The code this question cites couldn't be read, so there's nothing to check against. Judge it yourself."
        : null;
  return (
    <Frame
      header={header}
      footer={
        <div className="navrow">
          {retry && (
            <button type="button" className="btn" onClick={ctx.checkAnswer} disabled={a.busy}>
              <RefreshCw aria-hidden="true" />
              Try again
            </button>
          )}
          {gone ? (
            <button type="button" className="btn primary" onClick={() => window.location.reload()}>
              <RefreshCw aria-hidden="true" />
              <span className="nx">Reload the tour</span>
            </button>
          ) : graded || failureText ? (
            decide
          ) : (
            <button type="button" className="btn primary" onClick={ctx.checkAnswer} disabled={a.busy}>
              <span className="nx">{a.busy ? "Checking…" : "Check my answer"}</span>
            </button>
          )}
        </div>
      }
    >
      <div className="sec">
        <span className="eyebrow">Answer it · {q.title}</span>
        <h2 className="question">
          <RichText text={q.text} />
        </h2>
      </div>
      {q.cites.length > 0 && (
        <div className="sec">
          <span className="eyebrow">The check reads these lines</span>
          <div className="g-cites">
            {q.cites.map((c, i) => (
              <CiteLink key={`${c.file}:${c.line}:${i}`} repo={ctx.model.repo} cite={c} label={shortPath(c.file)} />
            ))}
          </div>
        </div>
      )}
      <div className="sec">
        <label className="eyebrow" htmlFor="tour-answer">
          Your answer
        </label>
        <textarea
          id="tour-answer"
          className="g-ta"
          placeholder="In your own words, as you'd say it to an interviewer…"
          value={a.answer}
          readOnly={graded || a.busy}
          maxLength={4000}
          onChange={(e) => ctx.setAnswerText(e.target.value)}
          aria-describedby="tour-answer-meta"
        />
        <div className={`g-meta${short ? " short" : ""}`} id="tour-answer-meta">
          <span>
            {short
              ? "Say a bit more: at least 15 characters."
              : "Checked against the cited code and the tour's own explanation."}
          </span>
          <span className="tnum">{len} chars</span>
        </div>
      </div>
      {failureText && (
        <div className="banner warn" role="status">
          <AlertTriangle aria-hidden="true" />
          <span>{failureText}</span>
        </div>
      )}
      <Verdict ctx={ctx} />
      {(graded || failureText) && q.reference && (
        <div className="sec">
          <span className="eyebrow">What the tour says</span>
          <p className="why">
            <RichText text={q.reference} />
          </p>
        </div>
      )}
      {(graded || (failureText && !gone)) && (
        <p className="muted small">
          {graded && !correct && "Review the feedback, then decide. "}
          {decideLine(ctx.recall.store, q.id)}
        </p>
      )}
      {!graded && !failureText && (
        <p className="fine">
          <HelpCircle className="i inline" aria-hidden="true" /> Checking an answer uses a little of your daily quota.
        </p>
      )}
    </Frame>
  );
}
