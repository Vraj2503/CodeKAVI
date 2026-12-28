"use client";

/**
 * The tour's main screens: home, Learn (with the recap), the refresher, what changed,
 * a question tour, the question deck, done, inside a stage, and the state screens.
 * Ported from the mockup's panels (docs/mockups/tour-iso-v2.html); copy follows it.
 */

import { TwinOrbit } from "@/components/twin-orbit";
import {
  AlertTriangle,
  BookOpen,
  Box,
  Check,
  ChevronLeft,
  ChevronRight,
  FileText,
  GitCompare,
  HelpCircle,
  Info,
  Layers,
  MessageSquare,
  Network,
  RefreshCw,
  RotateCcw,
  Search,
  Trophy,
  Workflow,
} from "lucide-react";
import type { ReactNode } from "react";
import { base, fmt, ghUrl, plural, RichText } from "@/lib/tour/format";
import { GROUP_NAMES } from "@/lib/tour/practice";
import { cardStatus, dayLabel, dueCards, nextDue } from "@/lib/tour/recall";
import type { DeckQuestion, Stop, TourModel } from "@/lib/tour/types";
import { searchUnavailableCopy } from "@/lib/tour/view";
import type { TourCtx } from "../context";
import {
  AskBox,
  Callout,
  Chip,
  CiteLink,
  CodeBlock,
  FilesList,
  FlowBox,
  MenuButton,
  NavFooter,
  ProseSkeleton,
  QuestionCard,
  shortPath,
  tone,
  TourTabs,
  type TabKey,
} from "../parts";

/* ── Frame ─────────────────────────────────────────────────────────── */

export function Frame({ header, children, footer }: { header: ReactNode; children: ReactNode; footer?: ReactNode }) {
  return (
    <>
      <div className="ph">{header}</div>
      <div className="pc" aria-live="polite">
        {children}
      </div>
      {footer ? <div className="pf">{footer}</div> : null}
    </>
  );
}

const tabOf = (screen: string): TabKey | null =>
  screen === "learn" || screen === "done" || screen === "predict"
    ? "learn"
    : screen === "recall" || screen === "review"
      ? "recall"
      : screen === "changes"
        ? "changes"
        : screen === "deck"
          ? "deck"
          : null;

/** The tabs row and, under it, the ask box (or the current question's banner). */
export function TourHeader({ ctx }: { ctx: TourCtx }) {
  const { view: v } = ctx;
  return (
    <>
      <TourTabs
        current={tabOf(v.screen)}
        onTab={(t) => ctx.startMode(t)}
        onMenu={ctx.openMenu}
        onExit={() => ctx.go("home")}
        menuOpen={ctx.menuOpen}
      />
      {v.screen === "ask" && ctx.question ? (
        <div className="qbanner">
          <Search aria-hidden="true" />
          <span>Results for “{ctx.question.question}”</span>
          <button type="button" onClick={ctx.clearQuestion} aria-label="Back to the tour">
            ×
          </button>
        </div>
      ) : (
        <AskBox busy={ctx.asking} onAsk={ctx.ask} />
      )}
    </>
  );
}

function PlainHeader({ ctx, label, menu = true }: { ctx: TourCtx; label: string; menu?: boolean }) {
  return (
    <div className="row">
      <span className="eyebrow grow">{label}</span>
      {menu && <MenuButton onMenu={ctx.openMenu} open={ctx.menuOpen} />}
    </div>
  );
}

/* ── Helpers over the model ────────────────────────────────────────── */

const KIND_TOKEN: Record<string, string> = {
  Entry: "viz-ink-dim",
  Process: "viz-cat-1",
  Transform: "viz-cat-2",
  "Data store": "viz-cat-3",
  Recap: "signal",
};

const isRecap = (s: Stop | undefined) => !s || s.id === "recap";

function chapterOf(model: TourModel, stop: Stop) {
  return model.chapters.find((c) => c.id === stop.chapter) ?? null;
}

function stageQuestions(model: TourModel, stageId: string): DeckQuestion[] {
  const design = model.deck.filter((d) => d.group === "design" && d.stage === stageId);
  const rest = model.deck.filter((d) => d.group !== "design" && d.stage === stageId);
  return [...design, ...rest].slice(0, 4);
}

function largestFile(model: TourModel) {
  let best: { path: string; lines: number } | null = null;
  for (const s of Object.values(model.stages))
    for (const f of s.files) if (!best || f.lines > best.lines) best = { path: f.path, lines: f.lines };
  return best;
}

function mostImported(model: TourModel) {
  let best: { path: string; n: number } | null = null;
  for (const s of Object.values(model.stages))
    for (const f of s.files) if (!best || f.in > best.n) best = { path: f.path, n: f.in };
  return best;
}

function ProseState({ ctx, what }: { ctx: TourCtx; what: string }) {
  if (ctx.textStatus === "failed") {
    return (
      <Callout icon={<AlertTriangle className="i" aria-hidden="true" />} kind="warn">
        Couldn&apos;t write {what}. The map, the files and the questions still work.{" "}
        <button type="button" className="lnk strong" onClick={ctx.retryText}>
          Try again
        </button>
      </Callout>
    );
  }
  if (ctx.textStatus === "none") {
    return (
      <Callout icon={<Info className="i" aria-hidden="true" />}>
        The written explanations aren&apos;t here: today&apos;s quota is used up. They&apos;re written the next time
        the tour opens with quota left.
      </Callout>
    );
  }
  if (ctx.textStalled) {
    return (
      <Callout icon={<Info className="i" aria-hidden="true" />}>
        Still writing {what}: this is taking longer than usual. The map, the files and the questions work
        meanwhile.{" "}
        <button type="button" className="lnk strong" onClick={ctx.recheckText}>
          Check again
        </button>
      </Callout>
    );
  }
  return (
    <div className="writing" role="status">
      <TwinOrbit className="size-[12px]" aria-hidden="true" />
      <span>
        Writing {what} from the code. The first time takes a few minutes; the map, the files and the questions work
        meanwhile.
      </span>
    </div>
  );
}

/* ── Home ──────────────────────────────────────────────────────────── */

const tourSentences = new Intl.Segmenter("en", { granularity: "sentence" });

function TourProse({ text }: { text: string }) {
  if (!text.trim()) return null;
  // Preserve sentence offsets while keeping inline code together.
  const masked = text.replace(/`[^`\n]+`/g, (code) => "x".repeat(code.length));
  const paragraphs: string[] = [];
  let start = 0;
  for (const { index } of tourSentences.segment(masked)) {
    if (index - start < 150 || text.length - index < 55) continue;
    paragraphs.push(text.slice(start, index).trim());
    start = index;
  }
  paragraphs.push(text.slice(start).trim());
  return (
    <div className="tour-prose">
      {paragraphs.map((paragraph, index) => (
        <p className="lede" key={index}><RichText text={paragraph} /></p>
      ))}
    </div>
  );
}

export function HomePanel({ ctx }: { ctx: TourCtx }) {
  const { model, progress, recall } = ctx;
  const stops = model.stops;
  const learnSeen = progress.seen.learn.filter((id) => stops.some((s) => s.id === id)).length;
  const resume = !!progress.last && learnSeen > 0 && learnSeen < stops.length;
  const deck = model.deck;
  const count = (g: string) => deck.filter((d) => d.group === g).length;
  const cycles = deck.filter((d) => d.group === "cycle");
  const large = largestFile(model);
  const hub = mostImported(model);
  const entries = deck.filter((d) => d.group === "entry");
  const orphanTotal = model.orphans.reduce((a, b) => a + b.count, 0);
  const unexplained = model.orphans.find((o) => o.label === "unexplained")?.count ?? 0;
  const due = dueCards(recall.store).length;
  const nd = nextDue(recall.store);
  const changes = model.changes;
  const routes = ctx.calls?.routes.length ?? null;
  const services = model.system.nodes.filter((n) => n.type === "service" || n.type === "db").length;
  const stages = model.stops.filter((s) => s.id !== "recap").length;
  const readyN = progress.ready.filter((id) => deck.some((d) => d.id === id)).length;
  const goDeck = (g: string) => {
    ctx.patch({ deckFilter: g });
    ctx.go("deck");
  };

  return (
    <Frame
      header={<PlainHeader ctx={ctx} label="Tour" />}
    >
      <div className="tour-home-hero">
        <span className="eyebrow">
          {model.repo.owner}/{model.repo.name}
          {model.repo.sha ? ` · ${model.repo.sha.slice(0, 7)}` : ""}
        </span>
        <h1>Get to know <span>{model.repo.name}</span></h1>
        {model.intro ? (
          <TourProse text={model.intro} />
        ) : (
          <p className="lede">
            {fmt(model.repo.shown)} source files in {plural(stages, "stage")}
            {services ? `, talking to ${plural(services, "outside service")}` : ""}.{" "}
            {ctx.textStatus === "pending" ? "A written overview is on its way." : ""}
          </p>
        )}
        <div className="tour-home-start">
          <span>{plural(stops.length, "stop")} &middot; {plural(model.chapters.filter((c) => c.id !== "recap").length, "chapter")}</span>
          <button type="button" className="btn primary" onClick={() => ctx.startMode("learn")}>
            <BookOpen aria-hidden="true" />
            <span className="nx">{resume ? "Continue learning" : "Start learning"}</span>
            <ChevronRight aria-hidden="true" />
          </button>
        </div>
        {resume && (
          <progress className="tour-home-progress" aria-label="Stops visited" value={learnSeen} max={stops.length} />
        )}
      </div>

      <div className="sec">
        <span className="eyebrow">Explore the repository</span>
        <div className="tours">
          <button type="button" className="tc" style={tone("viz-cat-3")} onClick={() => ctx.startMode("recall")}>
            <span className="ic">
              <RotateCcw aria-hidden="true" />
            </span>
            <span>
              <span className="tt">Refresh my memory</span>
              <span className="td">
                {ctx.refreshRanked
                  ? "Review due cards, then revisit the stages, most important first."
                  : "Review due cards, then revisit each stage."}
              </span>
            </span>
            <span className="tm">
              {due ? <span className="due-badge">{due} due</span> : nd ? `next ${dayLabel(nd)}` : "~5 min"}
            </span>
          </button>
          <button
            type="button"
            className="tc"
            style={tone("viz-cat-1")}
            onClick={() => ctx.startMode("changes")}
          >
            <span className="ic">
              <GitCompare aria-hidden="true" />
            </span>
            <span>
              <span className="tt">What changed</span>
              <span className="td">
                {!changes
                  ? "This is the first analysis of the repo, so there's nothing to compare with yet."
                  : changes.total
                    ? `Since the last analysis: ${[
                        changes.total > changes.deleted ? `${plural(changes.total - changes.deleted, "file")} changed` : "",
                        changes.deleted ? `${plural(changes.deleted, "file")} deleted` : "",
                      ]
                        .filter(Boolean)
                        .join(", ")}.`
                    : "Nothing changed since the last analysis."}
              </span>
            </span>
            <span className="tm">{changes?.steps.length ? plural(changes.steps.length, "stop") : "—"}</span>
          </button>
          <button
            type="button"
            className="tc"
            style={tone("viz-cat-4")}
            onClick={() => ctx.go("follow")}
            disabled={ctx.callsStatus === "missing"}
          >
            <span className="ic">
              <Workflow aria-hidden="true" />
            </span>
            <span>
              <span className="tt">Follow a request</span>
              <span className="td">
                {ctx.callsStatus === "missing"
                  ? "Needs call traces, which this analysis predates. Analyse the repo again to get them."
                  : "Trace a route through the functions it calls."}
              </span>
            </span>
            <span className="tm">{routes != null ? plural(routes, "route") : ""}</span>
          </button>
          <button type="button" className="tc" style={tone("viz-cat-2")} onClick={() => ctx.startMode("deck")}>
            <span className="ic">
              <HelpCircle aria-hidden="true" />
            </span>
            <span>
              <span className="tt">Prepare for questions</span>
              <span className="td">
                {plural(deck.length, "question")} with hints and links to the code.
              </span>
              {readyN > 0 && (
                <span className="prog green">
                  <i style={{ width: `${Math.round((readyN / Math.max(1, deck.length)) * 100)}%` }} />
                </span>
              )}
            </span>
            <span className="tm tnum">
              {readyN}/{deck.length} ready
            </span>
          </button>
        </div>
      </div>

      <div className="sec">
        <span className="eyebrow">Ask about the code</span>
        <AskBox busy={ctx.asking} onAsk={ctx.ask} />
        {!!model.examples?.length && (
          <div className="examples">
            {model.examples.map((q) => (
              <button key={q} type="button" onClick={() => ctx.ask(q)} disabled={ctx.asking}>
                {q}
              </button>
            ))}
          </div>
        )}
        <p className="fine">
          A question tour searches the code for you, so it counts toward your daily quota. The tours above don&apos;t.
        </p>
      </div>
      <details className="tour-findings">
        <summary>Analysis findings <ChevronRight size={16} aria-hidden="true" /></summary>
        <div className="found">
          <button type="button" className="fc" onClick={() => goDeck("cycle")} disabled={!cycles.length}>
            <b className="tnum">{cycles.length}</b>
            <span>{cycles.length === 1 ? "import loop" : "import loops"}</span>
            <small>{cycles.length ? "files that import each other" : "none found"}</small>
          </button>
          <button type="button" className="fc" onClick={() => goDeck("large")} disabled={!count("large")}>
            <b className="tnum">{count("large")}</b>
            <span>files over 790 lines</span>
            <small>{large && count("large") ? `largest: ${base(large.path)}, ${fmt(large.lines)}` : "none"}</small>
          </button>
          <button type="button" className="fc" onClick={() => goDeck("hub")} disabled={!count("hub")}>
            <b className="tnum">{count("hub")}</b>
            <span>files imported by 10+ others</span>
            <small>{hub && count("hub") ? `${base(hub.path)} by ${fmt(hub.n)}` : "none"}</small>
          </button>
          <button type="button" className="fc" onClick={() => goDeck("entry")} disabled={!entries.length}>
            <b className="tnum">{entries.length}</b>
            <span>{entries.length === 1 ? "entry point" : "entry points"}</span>
            <small>{entries[0]?.cites[0] ? shortPath(entries[0].cites[0].file) : "none found"}</small>
          </button>
          <button type="button" className="fc wide" onClick={() => goDeck("orphan")} disabled={!orphanTotal}>
            <b className="tnum">
              {fmt(orphanTotal)} <span className="fc-unit">files nothing imports</span>
            </b>
            <small>
              {unexplained
                ? `Most are expected. ${fmt(unexplained)} have no importer and no convention that explains them.`
                : "Each one is explained by a convention: tests, docs, routes, config or scripts."}
            </small>
            <span className="buckets">
              {model.orphans.filter((o) => o.count > 0).map((o) => (
                <span key={o.label} className={o.label === "unexplained" ? "warn" : ""}>
                  {fmt(o.count)} {o.label}
                </span>
              ))}
            </span>
          </button>
        </div>
      </details>
    </Frame>
  );
}

/* ── Learn ─────────────────────────────────────────────────────────── */

export function LearnPanel({ ctx }: { ctx: TourCtx }) {
  const { model, view: v, progress } = ctx;
  const stop = model.stops[v.step];
  if (!stop) return null;
  if (isRecap(stop)) return <RecapPanel ctx={ctx} />;
  const t = stop.text ?? null;
  const n = model.system.nodes.find((x) => x.id === stop.id);
  const sd = model.stages[stop.id];
  const ch = chapterOf(model, stop);
  const services = stop.reveals
    .map((id) => model.system.nodes.find((x) => x.id === id))
    .filter((x): x is NonNullable<typeof x> => !!x && (x.type === "service" || x.type === "db"));
  const qs = stageQuestions(model, stop.id);
  const ready = qs.filter((q) => progress.ready.includes(q.id)).length;
  const nextStop = model.stops[v.step + 1];
  const nextLabel = nextStop ? (isRecap(nextStop) ? "Next: Recap" : `Next: ${ctx.stageName(nextStop.id)}`) : "Finish";
  const route = ctx.calls?.routes
    .filter((r) => ctx.calls?.syms[r.h]?.stage === stop.id)
    .sort((a, b) => b.total - a.total)[0];
  const whyCard = `why:stop:${stop.id}`;
  const label = t?.label || n?.label || stop.label;

  return (
    <Frame
      header={<TourHeader ctx={ctx} />}
      footer={
        <NavFooter
          nextLabel={nextLabel}
          onPrev={ctx.prev}
          onNext={ctx.next}
          prevDisabled={v.step === 0}
        />
      }
    >
      <header className="tour-lesson-intro" style={n ? tone(n.cat ? `viz-cat-${n.cat}` : "viz-ink-dim") : undefined}>
        <div className="stephead">
          <span className="eyebrow">
            {ch?.title ?? "Learn"} · Stop {v.step + 1} of {model.stops.length}
          </span>
          <Chip token={KIND_TOKEN[stop.kind] ?? "viz-ink-dim"}>{stop.kind}</Chip>
        </div>
        <h2>{label}</h2>
        {t ? (
          <TourProse text={t.lede} />
        ) : (
          <>
            <ProseState ctx={ctx} what="this stop" />
            {ctx.textStatus === "pending" && !ctx.textStalled && <ProseSkeleton lines={3} />}
          </>
        )}
      </header>
      {services.length > 0 && (
        <Callout icon={<Info className="i" aria-hidden="true" />}>
          {services.length === 1 ? "External service" : "External services"} · <b>{services.map((s) => s.label).join(", ")}</b>
        </Callout>
      )}
      {t && t.how.length > 0 && (
        <div className="sec">
          <span className="eyebrow">How it works</span>
          <ol className="how">
            {t.how.map((h, i) => (
              <li key={i}>
                <span className="t">
                  <RichText text={h.text} />
                  <CiteLink repo={model.repo} cite={h.cite} />
                </span>
              </li>
            ))}
          </ol>
        </div>
      )}
      {t?.code && (
        <div className="sec">
          <span className="eyebrow">The code</span>
          <CodeBlock repo={model.repo} code={t.code} onCopied={(ok) => ctx.toast(ok ? "Code copied" : "Couldn't copy")} />
        </div>
      )}
      {t?.why && (
        <div className="sec tour-rationale">
          <span className="eyebrow">Why it&apos;s built this way</span>
          {ctx.gradable(whyCard) && (
            <button
              type="button"
              className="btn sm self-start"
              onClick={() => ctx.openAnswer(whyCard, { screen: "learn", step: v.step, label: "the tour" })}
            >
              <HelpCircle aria-hidden="true" />
              Explain it yourself first
            </button>
          )}
          <p className="why">
            <RichText text={t.why} />
            <CiteLink repo={model.repo} cite={t.whyCite} />
          </p>
        </div>
      )}
      <div className="sec">
        <span className="eyebrow">Data in and out</span>
        <FlowBox model={model} stageId={stop.id} />
      </div>
      {sd && (
        <div className="sec">
          <span className="eyebrow">
            <span>Files in this stage · {fmt(sd.files.length + sd.more)}</span>
            <button type="button" className="btn ghost xs" onClick={() => ctx.go("stage", { stage: stop.id })}>
              <Layers aria-hidden="true" />
              Look inside
            </button>
          </span>
          <FilesList
            repo={model.repo}
            files={sd.files}
            more={sd.more}
            limit={4}
            onFile={(path) => {
              ctx.go("stage", { stage: stop.id });
              ctx.patch({ openFile: path });
            }}
            onMore={() => ctx.go("stage", { stage: stop.id })}
          />
        </div>
      )}
      {qs.length > 0 && (
        <div className="sec">
          <span className="eyebrow">
            <span>You may be asked</span>
            <span>
              {ready}/{qs.length} ready
            </span>
          </span>
          <ul className="qs">
            {qs.map((q) => (
              <DeckCard key={q.id} ctx={ctx} q={q} showWhere={false} />
            ))}
          </ul>
        </div>
      )}
      <div className="actions">
        {route && (
          <button type="button" className="btn sm" onClick={() => ctx.go("street", { route: route.r })}>
            <Workflow aria-hidden="true" />
            Follow {route.r}
          </button>
        )}
        <button
          type="button"
          className="btn sm"
          onClick={() =>
            ctx.handoff(
              "chat",
              `How does the ${label} part of this repo work? Start from ${sd?.files
                .slice(0, 3)
                .map((f) => base(f.path))
                .join(", ")}.`,
            )
          }
        >
          <MessageSquare aria-hidden="true" />
          Ask about {label} in Chat
        </button>
        <button type="button" className="btn sm" onClick={() => ctx.handoff("graph")}>
          <Network aria-hidden="true" />
          Open the Graph
        </button>
      </div>
    </Frame>
  );
}

function RecapPanel({ ctx }: { ctx: TourCtx }) {
  const { model } = ctx;
  const chapters = model.chapters.filter((c) => c.id !== "recap");
  const cycles = model.deck.filter((d) => d.group === "cycle");
  const large = model.deck.filter((d) => d.group === "large");
  return (
    <Frame
      header={<TourHeader ctx={ctx} />}
      footer={<NavFooter nextLabel="Finish the tour" onPrev={ctx.prev} onNext={ctx.finish} />}
    >
      <div className="stephead">
        <span className="eyebrow">
          Stop {model.stops.length} of {model.stops.length}
        </span>
        <Chip token="signal">Recap</Chip>
      </div>
      <h2>The whole flow</h2>
      {model.intro ? (
        <p className="lede">
          <RichText text={model.intro} />
        </p>
      ) : (
        <p className="lede">
          Requests come in at {chapters[0]?.stops.map(ctx.stageName).join(" and ") || "the entry stages"}, the work
          happens in the stages after them, and the outside services are where data leaves the repo.
        </p>
      )}
      <div className="sec">
        <span className="eyebrow">You can now explain</span>
        <ul className="bits">
          {chapters.map((c) => (
            <li key={c.id}>
              <span>
                <b>{c.title}</b>: <span className="muted">{c.stops.map(ctx.stageName).join(", ")}</span>
              </span>
            </li>
          ))}
        </ul>
      </div>
      {(cycles.length > 0 || large.length > 0) && (
        <div className="sec">
          <span className="eyebrow">Worth a second look</span>
          <Callout icon={<AlertTriangle className="i" aria-hidden="true" />} kind="warn">
            {cycles.length > 0 && (
              <>
                <b>{plural(cycles.length, "import loop")}</b>
                {large.length ? " and " : "."}
              </>
            )}
            {large.length > 0 && (
              <>
                <b>{plural(large.length, "file")} over 790 lines</b>.
              </>
            )}{" "}
            The questions deck has one question for each.{" "}
            <button
              type="button"
              className="lnk strong"
              onClick={() => {
                ctx.patch({ deckFilter: "structure" });
                ctx.go("deck");
              }}
            >
              Open them
            </button>
          </Callout>
        </div>
      )}
    </Frame>
  );
}

/* ── A deck card wired to the context ──────────────────────────────── */

function DeckCard({ ctx, q, showWhere = true }: { ctx: TourCtx; q: DeckQuestion; showWhere?: boolean }) {
  const { view: v, progress } = ctx;
  const card = `why:${q.id}`;
  const gradable = ctx.gradable(card);
  return (
    <QuestionCard
      text={q.text}
      hint={q.hint}
      ready={progress.ready.includes(q.id)}
      readyMode={!gradable ? "manual" : ctx.graderOffline ? "offline" : "checked"}
      hintOpen={v.openHints.includes(q.id)}
      stageLabel={q.stage ? ctx.stageName(q.stage) : null}
      onReady={() => ctx.toggleReady(q.id)}
      onHint={() => ctx.toggleHint(q.id)}
      onWhere={
        showWhere && q.stage
          ? () => {
              if (v.screen === "deck") ctx.patch({ hover: v.hover === q.id ? null : q.id });
              else {
                const k = ctx.model.stops.findIndex((s) => s.id === q.stage);
                if (k >= 0) ctx.go("learn", { step: k });
              }
            }
          : undefined
      }
      onAnswer={gradable ? () => ctx.openAnswer(card, ctx.retHere()) : undefined}
    />
  );
}

/* ── Refresher ─────────────────────────────────────────────────────── */

export function RecallPanel({ ctx }: { ctx: TourCtx }) {
  const { model, view: v, progress } = ctx;
  const order = ctx.refresh;
  const stop = model.stops[order[v.step]];
  if (!stop) return null;
  const t = stop.text ?? null;
  const design = model.deck.find((d) => d.group === "design" && d.stage === stop.id);
  const seen = new Set(progress.seen.recall);
  const last = v.step >= order.length - 1;
  const bits = t?.recall.length ? t.recall : (t?.how.slice(0, 2) ?? []);
  return (
    <Frame
      header={<TourHeader ctx={ctx} />}
      footer={
        <NavFooter
          nextLabel={last ? "Done" : `Next: ${ctx.stageName(model.stops[order[v.step + 1]].id)}`}
          onPrev={ctx.prev}
          onNext={ctx.next}
          prevDisabled={v.step === 0}
        />
      }
    >
      <div className="stephead">
        <span className="eyebrow">
          Recall · {v.step + 1} of {order.length}
          {ctx.refreshRanked ? " · most important first" : ""}
        </span>
        <Chip token="viz-cat-3">Remind</Chip>
      </div>
      <h2>{t?.label || stop.label}</h2>
      {bits.length ? (
        <ul className="bits">
          {bits.map((b, i) => (
            <li key={i}>
              <span>
                <RichText text={b.text} />
                <CiteLink repo={model.repo} cite={b.cite} />
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <>
          <ProseState ctx={ctx} what="the reminders" />
          {ctx.textStatus === "pending" && !ctx.textStalled && <ProseSkeleton lines={2} />}
        </>
      )}
      {design && (
        <div className="sec">
          <span className="eyebrow">The question it raises</span>
          <ul className="qs">
            <DeckCard ctx={ctx} q={design} showWhere={false} />
          </ul>
        </div>
      )}
      <div className="sec">
        <span className="eyebrow">Jump to</span>
        <div className="recall-list">
          {order.map((k, i) => {
            const s = model.stops[k];
            return (
              <button key={s.id} type="button" onClick={() => ctx.go("recall", { step: i })} aria-current={i === v.step}>
                <i className="tnum">{i + 1}</i>
                <span>{ctx.stageName(s.id)}</span>
                {seen.has(s.id) ? <Check className="seen" aria-label="seen" /> : <span />}
              </button>
            );
          })}
        </div>
      </div>
      <button type="button" className="btn sm self-start" onClick={() => ctx.go("learn", { step: order[v.step] })}>
        <BookOpen aria-hidden="true" />
        Open the full Learn stop
      </button>
    </Frame>
  );
}

/* ── What changed ──────────────────────────────────────────────────── */

const CHANGE_LABEL: Record<string, string> = { changed: "structure", cosmetic: "style only", added: "new", deleted: "deleted" };
const CHANGE_TOKEN: Record<string, string> = {
  changed: "signal",
  cosmetic: "viz-ink-dim",
  added: "success",
  deleted: "destructive",
};

export function ChangesPanel({ ctx }: { ctx: TourCtx }) {
  const { model, view: v } = ctx;
  const changes = model.changes;
  const step = changes?.steps[v.step];
  if (!changes || !step) return null;
  const structural = step.files.filter((f) => f.change === "changed").length;
  const cosmetic = step.files.filter((f) => f.change === "cosmetic").length;
  const added = step.files.filter((f) => f.change === "added").length;
  const deleted = step.files.filter((f) => f.change === "deleted").length;
  const kind = structural || added || deleted ? "Structural" : "Style only";
  const last = v.step >= changes.steps.length - 1;
  return (
    <Frame
      header={<TourHeader ctx={ctx} />}
      footer={
        <NavFooter
          nextLabel={last ? "Done" : `Next: ${ctx.stageName(changes.steps[v.step + 1].stage)}`}
          onPrev={ctx.prev}
          onNext={ctx.next}
          prevDisabled={v.step === 0}
        />
      }
    >
      {v.step === 0 && changes.deleted > 0 && (
        <Callout icon={<FileText className="i" aria-hidden="true" />} kind="bad">
          <b>{plural(changes.deleted, "file")} deleted</b> since the last analysis.
        </Callout>
      )}
      <div className="stephead">
        <span className="eyebrow">
          Changed {v.step + 1} of {changes.steps.length}
        </span>
        <Chip token={kind === "Structural" ? "signal" : "viz-ink-dim"}>{kind}</Chip>
      </div>
      <h2>{ctx.stageName(step.stage)}</h2>
      <p className="lede">
        {[
          structural ? `${plural(structural, "file")} changed shape: imports, exports or structure` : "",
          added ? `${plural(added, "file")} added` : "",
          cosmetic ? `${plural(cosmetic, "file")} changed only in style` : "",
          deleted ? `${plural(deleted, "file")} deleted` : "",
        ]
          .filter(Boolean)
          .join("; ")}
        .
      </p>
      <div className="sec">
        <span className="eyebrow">Files</span>
        <div className="chg">
          {step.files.map((f) => {
            const href = f.change === "deleted" ? null : ghUrl(model.repo, f.path);
            return (
              <div key={f.path} className="r">
                {href ? (
                  <a className="p" href={href} target="_blank" rel="noreferrer noopener">
                    {shortPath(f.path)}
                  </a>
                ) : (
                  <span className="p">{shortPath(f.path)}</span>
                )}
                <Chip token={CHANGE_TOKEN[f.change]}>{CHANGE_LABEL[f.change]}</Chip>
              </div>
            );
          })}
        </div>
      </div>
      {cosmetic > 0 && (
        <p className="fine">
          “Style only” means the file&apos;s imports, exports and structure hashes match the last analysis: the code
          inside changed, not what it connects to.
        </p>
      )}
    </Frame>
  );
}

/* ── A question tour ───────────────────────────────────────────────── */

export function AskPanel({ ctx }: { ctx: TourCtx }) {
  const { model, view: v, question: q } = ctx;
  const step = q?.steps[v.step];
  if (!q || !step) return null;
  const last = v.step >= q.steps.length - 1;
  const at = q.route.indexOf(step.focus);
  return (
    <Frame
      header={<TourHeader ctx={ctx} />}
      footer={
        <NavFooter
          nextLabel={last ? "Done" : `Next: ${q.steps[v.step + 1].title}`}
          onPrev={ctx.prev}
          onNext={ctx.next}
          prevDisabled={v.step === 0}
        />
      }
    >
      {v.step === 0 && (
        <div className="sec">
          <span className="eyebrow">Matched in the code</span>
          <div className="chg">
            {q.matched.map(([p, score], i) => {
              const href = ghUrl(model.repo, p);
              return (
                <div key={p} className="r three">
                  {href ? (
                    <a className="p" href={href} target="_blank" rel="noreferrer noopener">
                      {shortPath(p)}
                    </a>
                  ) : (
                    <span className="p">{shortPath(p)}</span>
                  )}
                  <span className="mono muted small">#{i + 1}</span>
                  <span className="mono small tnum">{score.toFixed(2)}</span>
                </div>
              );
            })}
          </div>
          <p className="fine">Ranked by similarity to your question, then put in the order data moves through them.</p>
        </div>
      )}
      <div className="stephead">
        <span className="eyebrow">
          Step {v.step + 1} of {q.steps.length} · {ctx.stageName(step.focus)}
        </span>
        <Chip token="signal">Route</Chip>
      </div>
      <h2>{step.title}</h2>
      <p className="lede">
        <RichText text={step.text} />
        <CiteLink repo={model.repo} cite={step.cite} />
      </p>
      <div className="sec">
        <span className="eyebrow">The route</span>
        <div className="strip wrap">
          {q.route.map((id, i) => {
            const k = q.steps.findIndex((s) => s.focus === id);
            return (
              <button
                key={id}
                type="button"
                className={`${i < at ? "done" : ""}${id === step.focus ? " cur" : ""}`}
                onClick={() => k >= 0 && ctx.go("ask", { step: k })}
                disabled={k < 0}
              >
                <i className="tnum">{i + 1}</i>
                {ctx.stageName(id)}
              </button>
            );
          })}
        </div>
      </div>
      <Callout icon={<Info className="i" aria-hidden="true" />}>
        This tour searched the code once, which counts toward your daily quota.
      </Callout>
      <button type="button" className="btn sm self-start" onClick={() => ctx.handoff("chat", q.question)}>
        <MessageSquare aria-hidden="true" />
        Continue in Chat
      </button>
    </Frame>
  );
}

/* ── The question deck ─────────────────────────────────────────────── */

const FILTERS: [string, string][] = [
  ["all", "All"],
  ["structure", "Structure"],
  ["design", "Design"],
  ["entry", "Entry points"],
  ["large", "Large files"],
  ["hub", "Most imported"],
  ["cycle", "Import loops"],
  ["orphan", "Not imported"],
];

export function DeckPanel({ ctx }: { ctx: TourCtx }) {
  const { model, view: v, progress, recall } = ctx;
  const deck = model.deck;
  const present = new Set(deck.map((d) => d.group));
  const f = v.deckFilter;
  const groups = ["entry", "hub", "large", "cycle", "orphan", "design"].filter(
    (g) => present.has(g as DeckQuestion["group"]) && (f === "all" || f === g || (f === "structure" && g !== "design")),
  );
  const ready = progress.ready.filter((id) => deck.some((d) => d.id === id)).length;
  const showPicks = ctx.picks.length > 0 && (f === "all" || f === "structure");
  return (
    <Frame
      header={<TourHeader ctx={ctx} />}
      footer={
        <div className="navrow">
          <button type="button" className="btn" onClick={() => ctx.go("home")}>
            <ChevronLeft aria-hidden="true" />
            Tour home
          </button>
          <button type="button" className="btn primary" onClick={() => ctx.startMode("learn")}>
            <span className="nx">Learn the parts first</span>
            <ChevronRight aria-hidden="true" />
          </button>
        </div>
      }
    >
      <div className="sec">
        <span className="eyebrow">Prepare for questions</span>
        <h2>What you&apos;re likely to be asked</h2>
        <p className="muted small">
          Structure questions come from what the analysis measured: sizes and import counts are exact. Design questions
          come from the Learn stops. A question is ready once you answer it, have it checked against the code and
          choose “Got it”. A question the grader can&apos;t check has a tick to mark it yourself.
        </p>
        {ctx.graderOffline && (
          <div className="banner warn" role="status">
            <AlertTriangle aria-hidden="true" />
            <span>The grader is offline, so each question has a tick to mark it yourself for now.</span>
          </div>
        )}
        <div className="readybar">
          <span className="bar">
            <i style={{ width: `${Math.round((ready / Math.max(1, deck.length)) * 100)}%` }} />
          </span>
          <span className="mono tnum">
            {ready} / {deck.length} ready
          </span>
        </div>
      </div>
      <div className="filterchips" role="group" aria-label="Show">
        {FILTERS.filter(([k]) => k === "all" || k === "structure" || present.has(k as DeckQuestion["group"])).map(
          ([k, n]) => (
            <button key={k} type="button" aria-pressed={f === k} onClick={() => ctx.patch({ deckFilter: k, hover: null })}>
              {n}
            </button>
          ),
        )}
      </div>
      {!present.has("design") && ctx.textStatus === "pending" && (f === "all" || f === "design") && (
        <ProseState ctx={ctx} what="the design questions" />
      )}
      {groups.map((g) => {
        const qs = deck.filter((d) => d.group === g);
        return (
          <div key={g} className="qgroup">
            <header>
              <b>{GROUP_NAMES[g] ?? g}</b>
              <span>{model.groups[g]}</span>
            </header>
            {g === "orphan" && (
              <div className="buckets">
                {model.orphans.map((o) => (
                  <span key={o.label} className={o.label === "unexplained" ? "warn" : ""}>
                    {fmt(o.count)} {o.label}
                  </span>
                ))}
              </div>
            )}
            <ul className="qs">
              {qs.map((q) => (
                <DeckCard key={q.id} ctx={ctx} q={q} />
              ))}
            </ul>
          </div>
        );
      })}
      {showPicks && ctx.calls && (
        <div className="qgroup">
          <header>
            <b>Blast radius</b>
            <span>{plural(ctx.picks.length, "function")} that 5 or more endpoints stand on</span>
          </header>
          <div className="t-list">
            {ctx.picks.map((p) => {
              const s = cardStatus(recall.store, `stands:${p.id}`);
              return (
                <div key={p.id} className="row">
                  <span className={`status ${s.state}`}>{s.text}</span>
                  <span className="p">
                    Which endpoints break if <b>{ctx.calls?.syms[p.s].n}()</b> changes?
                  </span>
                  <button type="button" className="btn ghost xs" onClick={() => ctx.openPick(p.id)}>
                    Try it <ChevronRight aria-hidden="true" />
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </Frame>
  );
}

/* ── Done ──────────────────────────────────────────────────────────── */

export function DonePanel({ ctx }: { ctx: TourCtx }) {
  const { model, progress, recall } = ctx;
  const seen = progress.seen.learn.filter((id) => model.stops.some((s) => s.id === id)).length;
  const ready = progress.ready.filter((id) => model.deck.some((d) => d.id === id)).length;
  const stages = model.stops.filter((s) => s.id !== "recap").length;
  const services = model.system.nodes.filter((n) => n.type === "service" || n.type === "db").length;
  const scheduled = Object.values(recall.store.cards).filter((c) => c.box < 3 && c.due != null).length;
  const nd = nextDue(recall.store);
  const stores = model.stops.some((s) => s.kind === "Data store");
  return (
    <Frame
      header={<TourHeader ctx={ctx} />}
      footer={
        <div className="navrow">
          <button type="button" className="btn" onClick={ctx.restart}>
            <RefreshCw aria-hidden="true" />
            Start over
          </button>
          <button type="button" className="btn primary" onClick={() => ctx.go("home")}>
            <span className="nx">Tour home</span>
            <ChevronRight aria-hidden="true" />
          </button>
        </div>
      }
    >
      <div className="done-hero">
        <span className="badge">
          <Trophy aria-hidden="true" />
        </span>
        <h2>You walked the whole system</h2>
        <p className="muted small">
          {plural(model.stops.length, "stop")}, {stores ? "from the way in to the stores" : "start to finish"}.
        </p>
      </div>
      <div className="stats3">
        <div>
          <b className="tnum">
            {seen}/{model.stops.length}
          </b>
          <span>stops seen</span>
        </div>
        <div>
          <b className="tnum">
            {ready}/{model.deck.length}
          </b>
          <span>questions ready</span>
        </div>
        <div>
          <b className="tnum">{stages}</b>
          <span>
            stages · {services} service{services === 1 ? "" : "s"}
          </span>
        </div>
      </div>
      {scheduled > 0 && (
        <p className="muted small center">
          {plural(scheduled, "card")} scheduled{nd ? `, next due ${dayLabel(nd)}` : ""}.
        </p>
      )}
      <div className="sec">
        <span className="eyebrow">Next</span>
        <div className="tours">
          <button type="button" className="tc" style={tone("viz-cat-2")} onClick={() => ctx.startMode("deck")}>
            <span className="ic">
              <HelpCircle aria-hidden="true" />
            </span>
            <span>
              <span className="tt">Prepare for questions</span>
              <span className="td">{plural(model.deck.length - ready, "question")} not ready yet.</span>
            </span>
            <span className="tm tnum">
              {ready}/{model.deck.length}
            </span>
          </button>
          <button type="button" className="tc" style={tone("viz-cat-3")} onClick={() => ctx.startMode("recall")}>
            <span className="ic">
              <RotateCcw aria-hidden="true" />
            </span>
            <span>
              <span className="tt">Recall it tomorrow</span>
              <span className="td">
                Five minutes{ctx.refreshRanked ? ", most important first" : ", stage by stage"}. Coming back a day later
                is what makes it stick.
              </span>
            </span>
            <span className="tm">~5 min</span>
          </button>
        </div>
      </div>
    </Frame>
  );
}

/* ── Inside a stage ────────────────────────────────────────────────── */

export function StagePanel({ ctx, symbolExtra }: { ctx: TourCtx; symbolExtra?: (path: string, name: string) => ReactNode }) {
  const { model, view: v } = ctx;
  const id = v.stage ?? "";
  const sd = model.stages[id];
  const n = model.system.nodes.find((x) => x.id === id);
  if (!sd || !n) return null;
  const total = sd.files.reduce((a, f) => a + (f.lines || 0), 0);
  const talks = (obj: Record<string, number>) => {
    const entries = Object.entries(obj).sort((a, b) => b[1] - a[1]);
    if (!entries.length) return <span className="muted small">Nothing in the tour&apos;s stages.</span>;
    return entries.map(([sid, c]) => (
      <button key={sid} type="button" className="btn sm" onClick={() => ctx.go("stage", { stage: sid })} disabled={!model.stages[sid]}>
        {ctx.stageName(sid)} <span className="mono muted">{c}</span>
      </button>
    ));
  };
  const backToTour = () => ctx.go(v.prev === "stage" ? "home" : v.prev, { step: v.prevStep });
  return (
    <Frame
      header={
        <div className="row">
          <button type="button" className="btn ghost sm" onClick={backToTour}>
            <ChevronLeft aria-hidden="true" /> Back to the tour
          </button>
          <span className="grow" />
          <MenuButton onMenu={ctx.openMenu} open={ctx.menuOpen} />
        </div>
      }
      footer={
        <div className="navrow">
          <button type="button" className="btn" onClick={() => ctx.go("home")}>
            <ChevronLeft aria-hidden="true" />
            System map
          </button>
          <button type="button" className="btn primary" onClick={backToTour}>
            <span className="nx">Back to the tour</span>
            <ChevronRight aria-hidden="true" />
          </button>
        </div>
      }
    >
      <div className="stephead">
        <span className="eyebrow">Inside the stage</span>
        <Chip>
          {plural(sd.files.length + sd.more, "file")} · {fmt(total)} lines
        </Chip>
      </div>
      <h2>{n.label}</h2>
      <p className="muted small">
        Each block is one file; its height is its line count. Arrows are imports inside this stage, labelled with the
        names each import takes. Choose a file to see what it imports.
      </p>
      <div className="sec">
        <span className="eyebrow">Files</span>
        <FilesList
          repo={model.repo}
          files={sd.files}
          more={sd.more}
          interactive
          openFile={v.openFile}
          onFile={(path) => ctx.patch({ openFile: v.openFile === path ? null : path })}
          symbolExtra={symbolExtra}
        />
        {v.openFile && ctx.calls?.fileIdx.has(v.openFile) && (
          <button type="button" className="btn sm self-start" onClick={() => {
            ctx.go("stands", { file: v.openFile, ret: ctx.retHere() });
          }}>
            <Network aria-hidden="true" /> See what imports this file
          </button>
        )}
        {sd.more > 0 && (
          <p className="fine">
            The {fmt(sd.files.length)} most important files are drawn; {fmt(sd.more)} smaller ones are left out.
          </p>
        )}
      </div>
      <div className="sec">
        <span className="eyebrow">Imports inside the stage · {sd.internal.length}</span>
        {sd.internal.length ? (
          <div className="chg">
            {sd.internal.slice(0, 8).map(([a, b, names]) => (
              <div key={`${a}>${b}`} className="r one">
                <span className="p">
                  {base(a)} → {base(b)}
                  {names.length > 0 && <span className="muted"> ({names.join(", ")})</span>}
                </span>
              </div>
            ))}
          </div>
        ) : (
          <p className="muted small">None: these files don&apos;t import each other.</p>
        )}
      </div>
      <div className="sec">
        <span className="eyebrow">Imports from other stages</span>
        <div className="actions">{talks(sd.importsFrom)}</div>
      </div>
      <div className="sec">
        <span className="eyebrow">Imported by other stages</span>
        <div className="actions">{talks(sd.importedBy)}</div>
      </div>
    </Frame>
  );
}

/* ── States ────────────────────────────────────────────────────────── */

function StateBox({ icon, title, children, actions }: { icon: ReactNode; title: string; children: ReactNode; actions?: ReactNode }) {
  return (
    <div className="state">
      <span className="ico">{icon}</span>
      <h2>{title}</h2>
      {children}
      {actions}
    </div>
  );
}

export function StatePanel({ ctx }: { ctx: TourCtx }) {
  const { model, view: v } = ctx;
  const home = (
    <div className="navrow">
      <button type="button" className="btn" onClick={() => ctx.go("home")}>
        <ChevronLeft aria-hidden="true" />
        Tour home
      </button>
    </div>
  );
  let body: ReactNode = null;
  switch (v.state) {
    case "empty":
      body = (
        <StateBox icon={<Box aria-hidden="true" />} title="Nothing to tour yet">
          <p className="muted">
            This repository has docs and config but no source files with imports between them, so there is no flow to
            walk through.
          </p>
          <div className="navrow">
            <button type="button" className="btn primary" onClick={() => ctx.handoff("report")}>
              <span className="nx">Open the Report</span>
            </button>
          </div>
        </StateBox>
      );
      break;
    case "changes-none":
      body = (
        <StateBox icon={<GitCompare aria-hidden="true" />} title={model.changes ? "Nothing changed" : "No earlier analysis to compare with"}>
          <p className="muted">
            {model.changes
              ? "The last analysis was of the same code, so there's nothing to walk through."
              : `This is the first analysis of ${model.repo.name}, so there's nothing to compare yet. Come back after the repo changes and is analysed again.`}
          </p>
          <div className="navrow">
            <button type="button" className="btn primary" onClick={() => ctx.startMode(model.changes ? "recall" : "learn")}>
              <span className="nx">{model.changes ? "Refresh your memory instead" : "Take the Learn tour instead"}</span>
            </button>
          </div>
        </StateBox>
      );
      break;
    case "quota":
      body = (
        <StateBox icon={<AlertTriangle aria-hidden="true" />} title="You're out of questions for today">
          <p className="muted">
            A question tour searches the code for you, and that counts toward your daily quota. The Learn, Recall and
            Changes tours don&apos;t, so they&apos;re still open.
          </p>
          <div className="navrow">
            <button type="button" className="btn primary" onClick={() => ctx.startMode("learn")}>
              <span className="nx">Take the Learn tour</span>
            </button>
          </div>
        </StateBox>
      );
      break;
    case "nomatch": {
      const example = model.examples?.find((q) => q.trim())?.trim();
      body = (
        <StateBox icon={<Search aria-hidden="true" />} title="No files matched">
          <p className="muted">
            Nothing in the code is close to that question.{" "}
            {example
              ? `Try naming a feature or a file, like “${example}”${/[.?!]$/.test(example) ? "" : "."}`
              : "Try naming a feature or a file from this repo."}
          </p>
          <AskBox busy={ctx.asking} onAsk={ctx.ask} />
        </StateBox>
      );
      break;
    }
    case "nosearch": {
      const copy = searchUnavailableCopy(ctx.searchReason);
      body = (
        <StateBox icon={<Search aria-hidden="true" />} title={copy.title}>
          <p className="muted">
            {copy.body} The Learn, Recall and Changes tours don&apos;t need it.
          </p>
          <div className="navrow">
            <button type="button" className="btn primary" onClick={() => ctx.startMode("learn")}>
              <span className="nx">Take the Learn tour</span>
            </button>
          </div>
        </StateBox>
      );
      break;
    }
    case "asking":
      body = (
        <StateBox icon={<Search aria-hidden="true" />} title="Searching the code">
          <p className="muted">Finding the files closest to your question, then the route data takes through them.</p>
          <div className="writing" role="status">
            <TwinOrbit className="size-[12px]" aria-hidden="true" />
            <span>Usually a few seconds.</span>
          </div>
        </StateBox>
      );
      break;
    case "nocalls":
      body = (
        <StateBox icon={<Workflow aria-hidden="true" />} title="No call traces for this analysis">
          <p className="muted">
            Following a request needs the call traces the analysis writes, and this analysis predates them. Analyse the
            repo again to get them; the rest of the tour works without.
          </p>
        </StateBox>
      );
      break;
    default:
      body = null;
  }
  return (
    <Frame header={<PlainHeader ctx={ctx} label="Tour" menu={false} />} footer={home}>
      {body}
    </Frame>
  );
}
