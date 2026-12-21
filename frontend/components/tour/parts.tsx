"use client";

/** Small pieces the tour panels share: citations, code, file lists, question cards, footers. */

import {
  ArrowDownLeft,
  ArrowUpRight,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  ExternalLink,
  FileCode2,
  MoreHorizontal,
  Search,
  X,
} from "lucide-react";
import { useState, type CSSProperties, type FormEvent, type ReactNode } from "react";
import { base, dedent, fmt, ghUrl, highlight, RichText } from "@/lib/tour/format";
import type { Cite, CodeExcerpt, StageFile, TourModel } from "@/lib/tour/types";

export type Repo = TourModel["repo"];

/** `--c` for chips and cards: a token name such as `viz-cat-2` or `signal`. */
export const tone = (token: string): CSSProperties => ({ ["--c" as string]: `var(--${token})` });

/** Stage colour token: categories 1–8, or neutral ink for 0. */
export const catToken = (cat: number) => (cat >= 1 && cat <= 8 ? `viz-cat-${cat}` : "viz-ink-dim");

export const shortPath = (p: string) =>
  p.replace(/^backend\/rune\//, "rune/").replace(/^backend\//, "").replace(/^frontend\//, "");

export function Chip({ token, children }: { token?: string; children: ReactNode }) {
  return (
    <span className="chip" style={token ? tone(token) : undefined}>
      {children}
    </span>
  );
}

/** A link to the cited lines on GitHub (plain text when the repo has no GitHub URL). */
export function CiteLink({ repo, cite, label }: { repo: Repo; cite: Cite | null | undefined; label?: string }) {
  if (!cite) return null;
  const text = `${label ?? base(cite.file)}${cite.line ? `:${cite.line}` : ""}`;
  const href = ghUrl(repo, cite.file, cite.line || undefined, cite.end);
  if (!href) {
    return (
      <span className="cite" title={cite.file}>
        {text}
      </span>
    );
  }
  return (
    <a className="cite" href={href} target="_blank" rel="noreferrer noopener" title={`${cite.file}${cite.line ? `:${cite.line}` : ""}`}>
      {text}
      <ExternalLink aria-hidden="true" />
      <span className="sr-only"> (opens GitHub)</span>
    </a>
  );
}

export function CodeBlock({ repo, code, onCopied }: { repo: Repo; code: CodeExcerpt; onCopied: (ok: boolean) => void }) {
  const end = code.start + code.lines.length - 1;
  const lang = code.lang.toLowerCase().startsWith("py") ? "py" : "js";
  const shown = dedent(code.lines);
  const tokens = highlight(shown, lang);
  const hl = new Set(code.hl);
  const href = ghUrl(repo, code.file, code.start, end);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(shown.join("\n"));
      onCopied(true);
    } catch {
      onCopied(false);
    }
  };
  return (
    <div className="code">
      <header>
        <span className="p" title={code.file}>
          {shortPath(code.file)}
          <span className="muted">
            :{code.start}–{end}
          </span>
        </span>
        <button type="button" onClick={copy}>
          <Copy aria-hidden="true" />
          Copy
        </button>
        {href && (
          <a href={href} target="_blank" rel="noreferrer noopener">
            GitHub
            <ExternalLink aria-hidden="true" />
          </a>
        )}
      </header>
      <pre tabIndex={0} aria-label={`${code.file}, lines ${code.start} to ${end}`}>
        {tokens.map((line, i) => (
          <div key={i} className={`ln${hl.has(code.start + i) ? " hl" : ""}`}>
            <span className="n" aria-hidden="true">
              {code.start + i}
            </span>
            <span className="c">
              {line.length ? line.map((t, j) => (t.k ? <span key={j} className={`tk-${t.k}`}>{t.s}</span> : t.s)) : " "}
            </span>
          </div>
        ))}
      </pre>
    </div>
  );
}

/** One file per row: path, line count and bar, purpose, and (interactive) its top symbols. */
export function FilesList({
  repo,
  files,
  more = 0,
  limit = 99,
  interactive = false,
  openFile = null,
  onFile,
  onMore,
  symbolExtra,
}: {
  repo: Repo;
  files: readonly StageFile[];
  more?: number;
  limit?: number;
  interactive?: boolean;
  openFile?: string | null;
  onFile: (path: string) => void;
  onMore?: () => void;
  /** Rendered after each symbol link (the "what stands on it" jump). */
  symbolExtra?: (path: string, name: string) => ReactNode;
}) {
  const max = Math.max(1, ...files.map((f) => f.lines || 0));
  const hidden = files.length - Math.min(limit, files.length) + more;
  return (
    <div className="files">
      {files.slice(0, limit).map((f) => {
        const big = (f.lines || 0) >= 790;
        return (
          <div key={f.path} data-file={f.path} className={`file${openFile === f.path ? " open" : ""}`}>
            <button
              type="button"
              className="file-main"
              onClick={() => onFile(f.path)}
              aria-pressed={interactive ? openFile === f.path : undefined}
            >
              <span className="fp"><FileCode2 aria-hidden="true" />{shortPath(f.path)}</span>
              <span className="fl tnum">{fmt(f.lines)} lines</span>
              {f.purpose && <span className="fd">{f.purpose}</span>}
              <span className="lines-bar" aria-hidden="true">
                <i className={big ? "big" : ""} style={{ width: `${Math.round(((f.lines || 0) / max) * 100)}%` }} />
              </span>
            </button>
            {interactive && f.symbols.length > 0 && (
              <span className="fs">
                {f.symbols.slice(0, 3).map(([n, k, line]) => {
                  const href = ghUrl(repo, f.path, line);
                  return (
                    <span key={`${n}:${line}`} className="sym">
                      {href ? (
                        <a href={href} target="_blank" rel="noreferrer noopener" title={`${k} at line ${line}`}>
                          {n}:{line}
                        </a>
                      ) : (
                        <span title={`${k} at line ${line}`}>
                          {n}:{line}
                        </span>
                      )}
                      {symbolExtra?.(f.path, n)}
                    </span>
                  );
                })}
              </span>
            )}
          </div>
        );
      })}
      {hidden > 0 && onMore && (
        <div className="file">
          <button type="button" className="file-main" onClick={onMore}>
            <span className="fp muted">+ {fmt(hidden)} more · look inside</span>
          </button>
        </div>
      )}
    </div>
  );
}

/** What a stage receives and sends, from the system edges. */
export function FlowBox({ model, stageId }: { model: TourModel; stageId: string }) {
  const name = (id: string) => model.system.nodes.find((n) => n.id === id)?.label ?? id;
  const ins: [string, string][] = [];
  const outs: [string, string][] = [];
  for (const e of model.system.edges) {
    if (e.target === stageId) ins.push([e.label, e.source]);
    if (e.source === stageId) outs.push([e.label, e.target]);
    if (e.back && e.source === stageId) ins.push([e.back, e.target]);
    if (e.back && e.target === stageId) outs.push([e.back, e.source]);
  }
  const rows = (arr: [string, string][]) =>
    arr.length ? (
      arr.map(([lab, other], i) => (
        <div className="tour-flow-edge" key={`${lab}-${other}-${i}`}>
          <b>{name(other)}</b>
          <span className="via">{lab}</span>
        </div>
      ))
    ) : (
      <div className="via">Nothing in the tour&apos;s stages</div>
    );
  return (
    <div className="flow">
      <div className="f">
        <span className="tour-flow-label"><ArrowDownLeft aria-hidden="true" /> Incoming</span>
        {rows(ins)}
      </div>
      <div className="f">
        <span className="tour-flow-label"><ArrowUpRight aria-hidden="true" /> Outgoing</span>
        {rows(outs)}
      </div>
    </div>
  );
}

/**
 * How a deck question becomes ready (spec §10). `checked`: answered and "Got it" chosen, so
 * the tick only shows the state. `manual`: the grader can't take this question, so the tick
 * marks it. `offline`: the grader is down for now, so the manual tick comes back, labelled.
 */
export type ReadyMode = "checked" | "manual" | "offline";

/** A deck question: answer it for grading (or tick it), open the hint, or jump to its stage. */
export function QuestionCard({
  text,
  hint,
  ready,
  readyMode,
  hintOpen,
  stageLabel,
  onReady,
  onHint,
  onWhere,
  onAnswer,
}: {
  text: string;
  hint: string;
  ready: boolean;
  readyMode: ReadyMode;
  hintOpen: boolean;
  stageLabel?: string | null;
  onReady: () => void;
  onHint: () => void;
  onWhere?: () => void;
  /** Present when the grader can take this question. */
  onAnswer?: () => void;
}) {
  const offlineLabel = "Grader offline: mark it yourself";
  return (
    <li className="q" data-ready={ready}>
      {readyMode === "checked" ? (
        <span className="ck" aria-hidden="true">
          <Check aria-hidden="true" />
        </span>
      ) : (
        <button
          type="button"
          className="ck"
          aria-pressed={ready}
          onClick={onReady}
          title={readyMode === "offline" ? offlineLabel : undefined}
          aria-label={ready ? "Marked ready. Unmark" : readyMode === "offline" ? offlineLabel : "Mark as ready"}
        >
          <Check aria-hidden="true" />
        </button>
      )}
      <span className="qb">
        <span className="qt">
          <RichText text={text} />
        </span>
        <span className="qm">
          {ready && <span className="tour-ready">Ready</span>}
          {readyMode === "offline" && !ready && <span>{offlineLabel}</span>}
          {onAnswer && (
            <button type="button" className="lnk strong" onClick={onAnswer}>
              {ready ? "Answer again" : "Answer it"}
            </button>
          )}
          {hint && (
            <button type="button" className="lnk" onClick={onHint} aria-expanded={hintOpen}>
              {hintOpen ? "Hide hint" : "Hint"}
            </button>
          )}
          {onWhere && stageLabel && (
            <button type="button" className="lnk" onClick={onWhere}>
              Show {stageLabel}
            </button>
          )}
        </span>
        {hintOpen && hint && (
          <span className="hint">
            <RichText text={hint} />
          </span>
        )}
      </span>
    </li>
  );
}

export function NavFooter({
  prevLabel = "Back",
  nextLabel,
  onPrev,
  onNext,
  prevDisabled = false,
  nextDisabled = false,
  keys = true,
  extra,
}: {
  prevLabel?: string;
  nextLabel: string;
  onPrev?: () => void;
  onNext: () => void;
  prevDisabled?: boolean;
  nextDisabled?: boolean;
  keys?: boolean | ReactNode;
  extra?: ReactNode;
}) {
  return (
    <>
      <div className="navrow">
        {onPrev && (
          <button type="button" className="btn" onClick={onPrev} disabled={prevDisabled}>
            <ChevronLeft aria-hidden="true" />
            {prevLabel}
          </button>
        )}
        {extra}
        <button type="button" className="btn primary" onClick={onNext} disabled={nextDisabled}>
          <span className="nx">{nextLabel}</span>
          <ChevronRight aria-hidden="true" />
        </button>
      </div>
      {keys === true ? (
        <div className="keys desk-only">
          <span>
            <kbd>←</kbd> <kbd>→</kbd> step
          </span>
          <span>
            <kbd>Space</kbd> pause packets
          </span>
          <span>
            <kbd>?</kbd> shortcuts
          </span>
        </div>
      ) : (
        keys || null
      )}
    </>
  );
}

export type TabKey = "learn" | "recall" | "changes" | "deck";

/** The panel header inside a tour: the four tours, the ⋯ menu and the exit. */
export function TourTabs({
  current,
  onTab,
  onMenu,
  onExit,
  menuOpen,
}: {
  current: TabKey | null;
  onTab: (t: TabKey) => void;
  onMenu: (anchor: HTMLElement) => void;
  onExit: () => void;
  menuOpen: boolean;
}) {
  const tabs: [TabKey, string][] = [
    ["learn", "Learn"],
    ["recall", "Recall"],
    ["changes", "Changes"],
    ["deck", "Questions"],
  ];
  return (
    <div className="row">
      <div className="tabs" role="group" aria-label="Tour type">
        {tabs.map(([k, n]) => (
          <button key={k} type="button" aria-pressed={current === k} onClick={() => onTab(k)}>
            {n}
          </button>
        ))}
      </div>
      <MenuButton onMenu={onMenu} open={menuOpen} />
      <button type="button" className="ibtn" onClick={onExit} aria-label="Exit to tour home" title="Tour home">
        <X aria-hidden="true" />
      </button>
    </div>
  );
}

export function MenuButton({ onMenu, open }: { onMenu: (anchor: HTMLElement) => void; open: boolean }) {
  return (
    <button
      type="button"
      className="ibtn"
      aria-label="Tour options"
      aria-haspopup="menu"
      aria-expanded={open}
      onClick={(e) => onMenu(e.currentTarget)}
    >
      <MoreHorizontal aria-hidden="true" />
    </button>
  );
}

/** "Ask a question about this repo…" */
export function AskBox({
  initial = "",
  busy = false,
  onAsk,
}: {
  initial?: string;
  busy?: boolean;
  onAsk: (q: string) => void;
}) {
  const [value, setValue] = useState(initial);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    const q = value.trim();
    if (q && !busy) onAsk(q);
  };
  return (
    <form className="ask" onSubmit={submit} role="search">
      <Search aria-hidden="true" />
      <input
        type="text"
        name="q"
        value={value}
        onChange={(e) => setValue(e.target.value)}
        placeholder="Ask a question about this repo…"
        aria-label="Ask a question about this repo"
        maxLength={300}
        enterKeyHint="search"
      />
      <button type="submit" aria-label="Ask" disabled={busy || !value.trim()}>
        <ChevronRight aria-hidden="true" />
      </button>
    </form>
  );
}

/** A note with an icon: neutral, warn or bad. */
export function Callout({ icon, kind, children }: { icon: ReactNode; kind?: "warn" | "bad"; children: ReactNode }) {
  return (
    <div className={`callout${kind ? ` ${kind}` : ""}`}>
      {icon}
      <span>{children}</span>
    </div>
  );
}

/** The skeleton lines shown where the written prose will go. */
export function ProseSkeleton({ lines = 3 }: { lines?: number }) {
  return (
    <div className="prose-skel" aria-hidden="true">
      {Array.from({ length: lines }, (_, i) => (
        <span key={i} className="skel" style={{ width: `${i === lines - 1 ? 62 : 100}%` }} />
      ))}
    </div>
  );
}
