"use client";

/**
 * Follow a request (route picker), the call street (C1), what stands on a function (C2)
 * and its file-ripple fallback. Ported from docs/mockups/v2/street.js.
 */

import { TwinOrbit } from "@/components/twin-orbit";
import { AlertTriangle, ChevronLeft, ChevronRight, Eye, Flag, HelpCircle, Info, Layers, Network, Pause, Play, Search, Workflow } from "lucide-react";
import type { ReactNode } from "react";
import { callText, tagText } from "@/lib/tour/engine";
import type {
  CallsModel, CallsNode, CallsRoute, RippleModel, StandsModel, StreetBlock, StreetModel,
} from "@/lib/tour/engine/types";
import { fmt, ghUrl, plural } from "@/lib/tour/format";
import { cardStatus } from "@/lib/tour/recall";
import type { TourCtx } from "../context";
import { catToken, Chip, MenuButton, shortPath, tone } from "../parts";
import { Frame } from "./Core";

const METHOD_TOKEN: Record<string, string> = {
  GET: "viz-cat-2",
  POST: "viz-cat-1",
  DELETE: "destructive",
  PUT: "viz-cat-3",
  PATCH: "viz-cat-3",
};

export const splitRoute = (r: string): [string, string] => {
  const i = r.indexOf(" ");
  return i < 0 ? ["", r] : [r.slice(0, i), r.slice(i + 1)];
};

export function Method({ m }: { m: string }) {
  if (!m) return null;
  return (
    <span className="method" style={tone(METHOD_TOKEN[m] ?? "viz-ink-dim")}>
      {m}
    </span>
  );
}

const TAG_TOKEN: Record<string, string> = {
  error: "destructive",
  thread: "viz-cat-1",
  after: "viz-cat-3",
  later: "viz-cat-3",
  background: "viz-cat-3",
  before: "viz-cat-2",
};

function StageChip({ ctx, stage }: { ctx: TourCtx; stage: string }) {
  const node = ctx.model.system.nodes.find((n) => n.id === stage);
  return <Chip token={catToken(node?.cat ?? 6)}>{node?.label ?? (stage === "other" ? "Shared code" : stage)}</Chip>;
}

function SymLink({ ctx, cm, s, children }: { ctx: TourCtx; cm: CallsModel; s: number; children?: ReactNode }) {
  const sym = cm.syms[s];
  const href = ghUrl(ctx.model.repo, sym.path, sym.l);
  const text = children ?? `${shortPath(sym.path)}:${sym.l}`;
  return href ? (
    <a className="cite" href={href} target="_blank" rel="noreferrer noopener">
      {text}
    </a>
  ) : (
    <span className="cite">{text}</span>
  );
}

function NoCalls({ ctx }: { ctx: TourCtx }) {
  if (ctx.callsStatus === "loading" || ctx.callsStatus === "idle") {
    return (
      <div className="writing" role="status">
        <TwinOrbit className="size-[12px]" aria-hidden="true" />
        <span>Loading the call traces…</span>
      </div>
    );
  }
  if (ctx.callsStatus === "error") {
    return (
      <div className="state">
        <span className="ico">
          <AlertTriangle aria-hidden="true" />
        </span>
        <h2>Couldn&apos;t load the call traces</h2>
        <p className="muted">The rest of the tour still works.</p>
        <div className="navrow">
          <button type="button" className="btn primary" onClick={ctx.retryCalls}>
            <span className="nx">Try again</span>
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="state">
      <span className="ico">
        <Workflow aria-hidden="true" />
      </span>
      <h2>No call traces for this analysis</h2>
      <p className="muted">
        Following a request needs the call traces the analysis writes, and this analysis predates them. Analyse the repo
        again to get them.
      </p>
    </div>
  );
}

/* ── Picker ────────────────────────────────────────────────────────── */

export function PickerPanel({ ctx }: { ctx: TourCtx }) {
  const cm = ctx.calls;
  const header = (
    <div className="row">
      <button type="button" className="btn ghost sm" onClick={() => ctx.go("home")}>
        <ChevronLeft aria-hidden="true" /> Tour home
      </button>
    </div>
  );
  if (!cm) {
    return (
      <Frame header={header}>
        <NoCalls ctx={ctx} />
      </Frame>
    );
  }
  const q = ctx.view.routeFilter.toLowerCase();
  const groups = new Map<string, typeof cm.routes>();
  for (const r of cm.routes) {
    const f = cm.syms[r.h]?.path ?? "";
    const list = groups.get(f) ?? [];
    groups.set(f, [...list, r]);
  }
  const main = [...cm.routes].sort((a, b) => b.total - a.total)[0];
  const shown = [...groups]
    .map(([f, rs]) => [f, rs.filter((r) => !q || r.r.toLowerCase().includes(q) || cm.syms[r.h]?.n.toLowerCase().includes(q))] as const)
    .filter(([, rs]) => rs.length);
  return (
    <Frame
      header={header}
      footer={
        main ? (
          <div className="navrow">
            <button type="button" className="btn primary" onClick={() => ctx.go("street", { route: main.r })}>
              <span className="nx">Follow {main.r}</span>
              <ChevronRight aria-hidden="true" />
            </button>
          </div>
        ) : undefined
      }
    >
      <div className="tour-lesson-intro">
        <span className="eyebrow">{plural(cm.routes.length, "route")}</span>
        <h2>Pick a request to follow</h2>
        <p className="lede">Follow the functions called by an endpoint.</p>
      </div>
      <label className="tour-route-search">
        <Search size={16} aria-hidden="true" />
        <input className="search" type="search" placeholder="Filter by method or route"
          value={ctx.view.routeFilter} onChange={(e) => ctx.patch({ routeFilter: e.target.value })}
          aria-label="Filter routes" />
      </label>
      {cm.truncated && (
        <div className="banner">
          <Info aria-hidden="true" />
          <span>This repo is large, so the traces were cut short: some routes stop early and say so.</span>
        </div>
      )}
      {cm.routes.length === 0 ? (
        <p className="muted small">The analysis found no HTTP routes in this repo.</p>
      ) : shown.length === 0 ? (
        <p className="muted small">No route matches “{ctx.view.routeFilter}”.</p>
      ) : (
        <div className="routes">
          {shown.map(([f, rs]) => (
            <div key={f} className="grp">
              <header>
                <span>{shortPath(f)}</span>
                <span>{rs.length}</span>
              </header>
              {rs.map((r) => {
                const [m, p] = splitRoute(r.r);
                return (
                  <button key={r.r} type="button" onClick={() => ctx.go("street", { route: r.r })}>
                    <Method m={m} />
                    <span className="p">{p}</span>
                    <span className="n tnum">{plural(r.total, "call")} <ChevronRight aria-hidden="true" /></span>
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </Frame>
  );
}

/* ── The call street ───────────────────────────────────────────────── */

/** The calls a route's data draws (a capped route stops taking them at its cap). */
function drawnCalls(r: CallsRoute): number {
  const count = (n: CallsNode): number => 1 + (n.k ?? []).reduce((sum, kid) => sum + count(kid), 0);
  const all = (nodes: readonly CallsNode[]) => nodes.reduce((sum, n) => sum + count(n), 0);
  return all(r.before) + all(r.tree.k ?? []) + all(r.after);
}

const LOTS: [StreetBlock["lot"], string][] = [
  ["before", "Before the handler"],
  ["street", "The handler"],
  ["after", "After the response"],
];

export function StreetPanel({ ctx, street }: { ctx: TourCtx; street: StreetModel | null }) {
  const cm = ctx.calls;
  const v = ctx.view;
  const header = (
    <div className="row">
      <button type="button" className="btn ghost sm" onClick={() => ctx.go("follow")}>
        <ChevronLeft aria-hidden="true" /> All requests
      </button>
      <span className="grow" />
      <MenuButton onMenu={ctx.openMenu} open={ctx.menuOpen} />
    </div>
  );
  if (!cm || !street) {
    return (
      <Frame header={header}>
        {cm ? <p className="muted small">That route isn&apos;t in this analysis.</p> : <NoCalls ctx={ctx} />}
      </Frame>
    );
  }
  const r = street.route;
  const [m, p] = splitRoute(r.r);
  const h = cm.syms[r.h];
  const cur = street.current;
  const cs = cm.syms[cur.sym];
  const par = street.parentOf(cur);
  const isHandler = cur === street.root;
  const lineLink = (path: string) => (
    <>
      {cur.lines.length > 1 ? "lines" : "line"} {cur.lines.join(", ")} of{" "}
      <a className="cite" href={ghUrl(ctx.model.repo, path, cur.lines[0]) ?? undefined} target="_blank" rel="noreferrer noopener">
        {shortPath(path)}
      </a>
    </>
  );
  const site =
    cur.lines.length && par ? (
      <>
        {lineLink(cm.syms[par.sym].path)}, inside <code>{cm.syms[par.sym].n}</code>
      </>
    ) : cur.from != null ? (
      <>
        scheduled by <code>{cm.syms[cur.from].n}</code>
        {cur.lines.length ? <>, {lineLink(cm.syms[cur.from].path)}</> : null}
      </>
    ) : cur.lot === "before" && cur.lines.length ? (
      <>
        {lineLink(h.path)}: FastAPI runs it before <code>{h.n}</code>
      </>
    ) : null;
  const reveal = street.reveal;
  const maxSeen = street.maxSeen;
  const hiddenAhead = reveal ? street.order.length - 1 - maxSeen : 0;
  const unfolded = v.unfold.includes(cur.key);
  const errShown = v.allErr || v.errOpen.includes(cur.key);
  const nextHidden = reveal && v.sstep + 1 > maxSeen;
  const atEnd = street.step >= street.order.length - 1;
  const tg = (b: StreetBlock) =>
    b.tag ? tagText(b.tag, b.via) : b.rep ? "same as above" : b.back ? "calls back" : "";

  return (
    <Frame
      header={header}
      footer={
        <>
          <div className="navrow">
            <button type="button" className="btn" onClick={ctx.prev} disabled={street.step === 0}>
              <ChevronLeft aria-hidden="true" />
              Back
            </button>
            <button type="button" className="btn" onClick={ctx.togglePlay} aria-label={v.playing ? "Pause" : "Play"}>
              {v.playing ? <Pause aria-hidden="true" /> : <Play aria-hidden="true" />}
            </button>
            <button type="button" className="btn primary" onClick={ctx.next} disabled={atEnd}>
              <span className="nx">
                {atEnd
                  ? "End of the trace"
                  : nextHidden
                    ? "Next step"
                    : `Next: ${callText(cm, street.order[street.step + 1].sym)}`}
              </span>
              <ChevronRight aria-hidden="true" />
            </button>
          </div>
          <div className="keys desk-only">
            <span>
              <kbd>←</kbd> <kbd>→</kbd> step
            </span>
            <span>
              <kbd>Space</kbd> play / pause
            </span>
          </div>
        </>
      }
    >
      <div className="sec">
        <span className="eyebrow">Follow a request</span>
        <div className="route big">
          <Method m={m} />
          <span>{p}</span>
        </div>
        <p className="muted small">
          Handled by <SymLink ctx={ctx} cm={cm} s={r.h}>{h.n}</SymLink> in{" "}
          <code className="tour-code-inline">
            {shortPath(h.path)}:{h.l}
          </code>
          . {plural(r.total, "call")} into other files
          {r.errors ? `, ${fmt(r.errors)} more on error paths` : ""}. Width is calls under a block, not time.
        </p>
      </div>
      {r.capped && (
        <div className="banner">
          <Info aria-hidden="true" />
          <span>
            Showing the first {fmt(drawnCalls(r))} of {fmt(r.total + r.errors)} calls: a street draws only so many.
          </span>
        </div>
      )}
      {street.empty && (
        <div className="banner">
          <Info aria-hidden="true" />
          <span>
            No calls into other files.{" "}
            {street.root.insideCount
              ? `${plural(street.root.insideCount, "call")} inside ${shortPath(h.path)}.`
              : "It answers on its own."}
          </span>
        </div>
      )}
      <div className="card tour-current-call" aria-live="polite">
        <div className="stephead">
          <span className="eyebrow">
            Step {street.step + 1} of {street.order.length}
            {cur.lot === "before" ? " · before the handler" : cur.lot === "after" ? " · after the response" : ""}
          </span>
          {v.playing && <Chip token="signal">playing</Chip>}
        </div>
        <progress aria-label="Request trace progress" max={street.order.length} value={street.step + 1} />
        <h2 className="mono-title">{callText(cm, cur.sym)}</h2>
        <div className="chips">
          <StageChip ctx={ctx} stage={cs.stage} />
          {cur.tag && <Chip token={TAG_TOKEN[cur.tag] ?? "viz-ink-dim"}>{tagText(cur.tag, cur.via)}</Chip>}
          {cur.rep && <Chip>same as above</Chip>}
          {cur.back && <Chip>calls back into itself</Chip>}
          {isHandler && <Chip token="signal">endpoint</Chip>}
        </div>
        <dl className="kv">
          <dt>Defined</dt>
          <dd>
            <SymLink ctx={ctx} cm={cm} s={cur.sym} />
          </dd>
          {site && (
            <>
              <dt>Called</dt>
              <dd>{site}</dd>
            </>
          )}
          {cs.sig && (
            <>
              <dt>Signature</dt>
              <dd>
                <code>{cs.sig}</code>
              </dd>
            </>
          )}
          {cs.doc && (
            <>
              <dt>Says</dt>
              <dd>{cs.doc}</dd>
            </>
          )}
          {cur.makes.length > 0 && (
            <>
              <dt>Makes</dt>
              <dd>
                <code>{cur.makes.map((x) => cm.syms[x]?.n).join(", ")}</code>
              </dd>
            </>
          )}
          {cur.gapNames.length > 0 && (
            <>
              <dt>Not followed</dt>
              <dd>
                <code>{cur.gapNames.join(", ")}</code>{" "}
                <span className="muted">(method calls on objects; the matcher doesn&apos;t follow those across files)</span>
              </dd>
            </>
          )}
        </dl>
        <div className="chips">
          {cur.inside.length > 0 && (
            <button type="button" className="btn sm" onClick={ctx.toggleUnfold}>
              {unfolded ? <Eye aria-hidden="true" /> : <Layers aria-hidden="true" />}
              {unfolded ? "Fold" : "Unfold"} {plural(cur.inside.length, "call")} inside {shortPath(cs.path).split("/").pop()}
            </button>
          )}
          {cur.errKids > 0 && (
            <button type="button" className="btn sm" onClick={ctx.toggleErr}>
              <AlertTriangle aria-hidden="true" />
              {errShown ? "Hide" : "Show"} {fmt(cur.errKids)} on error
            </button>
          )}
          <button
            type="button"
            className="btn sm"
            onClick={() => ctx.go("stands", { sym: cs.id, from: v.route, ret: null })}
          >
            <Network aria-hidden="true" />
            What stands on this?
          </button>
        </div>
      </div>
      <div className="sec">
        <span className="eyebrow">
          <span>
            The trace · {plural(street.order.length, "step")}
            {hiddenAhead ? ` · ${maxSeen + 1} revealed` : ""}
          </span>
          <button type="button" className="btn ghost xs" onClick={ctx.toggleAllErr}>
            {v.allErr ? "Hide" : "Show"} error paths
          </button>
        </span>
        <div className="steps">
          {LOTS.map(([lot, label]) => {
            const rows = street.order
              .map((b, i) => [b, i] as const)
              .filter(([b, i]) => b.lot === lot && (!reveal || i <= maxSeen));
            if (!rows.length) return null;
            return (
              <div key={lot} className="lot">
                <div className="lt">{label}</div>
                {rows.map(([b, i]) => (
                  <button
                    key={b.key}
                    type="button"
                    aria-current={i === street.step}
                    className={b.err ? "err" : ""}
                    style={{ ["--d" as string]: lot === "street" ? b.depth : b.depth - 1 }}
                    onClick={() => ctx.setStreetStep(i)}
                  >
                    <span className="nm">
                      {callText(cm, b.sym)} <i>{shortPath(cm.syms[b.sym].path).split("/").pop()}</i>
                    </span>
                    <span className="tg">{tg(b)}</span>
                  </button>
                ))}
              </div>
            );
          })}
          {hiddenAhead > 0 && (
            <div className="lt plain">
              {plural(hiddenAhead, "step")} ahead, hidden while Predict is on (⋯ menu)
            </div>
          )}
        </div>
      </div>
    </Frame>
  );
}

/* ── What stands on it, and the file ripple ────────────────────────── */

export function StandsPanel({ ctx, depth }: { ctx: TourCtx; depth: StandsModel | RippleModel | null }) {
  const cm = ctx.calls;
  const v = ctx.view;
  const backBtn = v.from ? (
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
  const header = <div className="row">{backBtn}</div>;
  const footer = (
    <div className="navrow">
      {v.from ? (
        <button type="button" className="btn" onClick={() => ctx.go("street", { route: v.from ?? undefined })}>
          <ChevronLeft aria-hidden="true" />
          Back to the street
        </button>
      ) : v.ret ? (
        <button type="button" className="btn" onClick={() => ctx.goRet(v.ret)}>
          <ChevronLeft aria-hidden="true" />
          Back to {v.ret.label}
        </button>
      ) : null}
      <button type="button" className="btn primary" onClick={() => ctx.go("follow")}>
        <span className="nx">Follow a request</span>
        <ChevronRight aria-hidden="true" />
      </button>
    </div>
  );
  if (!cm || !depth) {
    return (
      <Frame header={header}>
        {cm ? <p className="muted small">That function isn&apos;t in this analysis.</p> : <NoCalls ctx={ctx} />}
      </Frame>
    );
  }
  if (depth.kind === "ripple") {
    return (
      <Frame header={header} footer={footer}>
        <RippleBody ctx={ctx} cm={cm} rp={depth} />
      </Frame>
    );
  }
  const sd = depth.data;
  const t = cm.syms[sd.t];
  const byFile = new Map<string, typeof sd.endpoints>();
  for (const e of sd.endpoints) {
    const f = cm.syms[e.s].path;
    byFile.set(f, [...(byFile.get(f) ?? []), e]);
  }
  const isEndpoint = cm.routeOf.has(sd.t);
  const sel = v.sel ? depth.blocks.find((b) => b.key === v.sel) : null;
  const pickable = ctx.picks.some((pk) => pk.s === sd.t);
  const pickStatus = cardStatus(ctx.recall.store, `stands:${t.id}`);
  let selHtml: ReactNode = null;
  if (sel && !sel.stub && sel.sym !== sd.t) {
    const s = cm.syms[sel.sym];
    const par = sd.parent.get(sel.sym);
    const also = sd.also.get(sel.sym) ?? [];
    const route = cm.routeOf.get(sel.sym);
    selHtml = (
      <div className="card">
        <span className="eyebrow">Floor {sd.dist.get(sel.sym)}</span>
        <h2 className="mono-title">{callText(cm, sel.sym)}</h2>
        <dl className="kv">
          <dt>Defined</dt>
          <dd>
            <SymLink ctx={ctx} cm={cm} s={sel.sym} />
          </dd>
          {par && (
            <>
              <dt>Stands on</dt>
              <dd>
                <code>{cm.syms[par.p].n}</code>
                {par.lines.length ? ` (line ${par.lines.join(", ")})` : ""}
                {par.tag ? ` · ${tagText(par.tag, par.via)}` : ""}
              </dd>
            </>
          )}
          {also.length > 0 && (
            <>
              <dt>Also via</dt>
              <dd>
                <code>{also.map((x) => cm.syms[x].n).join(", ")}</code>
              </dd>
            </>
          )}
          {route && (
            <>
              <dt>Endpoint</dt>
              <dd>
                <code>{route}</code>
              </dd>
            </>
          )}
        </dl>
        <div className="chips">
          {route && (
            <button type="button" className="btn sm" onClick={() => ctx.go("street", { route, hl: sd.t })}>
              <Workflow aria-hidden="true" />
              Follow this request
            </button>
          )}
          <button type="button" className="btn sm" onClick={() => ctx.go("stands", { sym: s.id, from: v.from, ret: v.ret })}>
            <Layers aria-hidden="true" />
            What stands on this?
          </button>
        </div>
      </div>
    );
  }
  return (
    <Frame header={header} footer={footer}>
      {pickable && (
        <div className="banner">
          <HelpCircle aria-hidden="true" />
          <span className="grow">
            Test yourself first: which endpoints break if it changes?{" "}
            <span className={`status ${pickStatus.state}`}>{pickStatus.text}</span>
          </span>
          <button type="button" className="btn sm" onClick={() => ctx.openPick(t.id)}>
            Try it
          </button>
        </div>
      )}
      <div className="sec">
        <span className="eyebrow">What stands on it</span>
        <h2 className="mono-title">{callText(cm, sd.t)}</h2>
        <div className="chips">
          <StageChip ctx={ctx} stage={t.stage} />
          <SymLink ctx={ctx} cm={cm} s={sd.t} />
        </div>
        {t.doc && <p className="muted small">{t.doc}</p>}
      </div>
      <div className="stat3">
        <div>
          <b className="tnum">{sd.direct}</b>
          <span>direct caller{sd.direct === 1 ? "" : "s"}</span>
        </div>
        <div>
          <b className="tnum">{sd.order.length - 1}</b>
          <span>function{sd.order.length === 2 ? "" : "s"} stand on it</span>
        </div>
        <div>
          <b className="tnum">{sd.endpoints.length}</b>
          <span>endpoint{sd.endpoints.length === 1 ? "" : "s"}</span>
        </div>
      </div>
      {isEndpoint && (
        <div className="banner">
          <Flag aria-hidden="true" />
          <span>
            This function is itself the endpoint <code>{cm.routeOf.get(sd.t)}</code>. Requests call it; nothing in the repo
            does.
          </span>
        </div>
      )}
      {depth.beyond > 0 && (
        <div className="banner">
          <Info aria-hidden="true" />
          <span>
            {plural(depth.beyond, "more function")} stand beyond floor {depth.floors}; the top floor shows them as “+N
            more”. The endpoint list below is complete.
          </span>
        </div>
      )}
      {selHtml}
      {sd.endpoints.length ? (
        <div className="sec">
          <span className="eyebrow">Endpoints that break if it changes · {sd.endpoints.length}</span>
          <div className="t-list">
            {[...byFile].map(([f, es]) => (
              <div key={f} className="grp">
                <div className="hd">
                  {shortPath(f)} · {es.length}
                </div>
                {es.map((e) => {
                  const [mm, pp] = splitRoute(e.r);
                  return (
                    <div key={e.r} className="row">
                      <Method m={mm} />
                      <span className="p">{pp}</span>
                      <button type="button" className="btn ghost xs" onClick={() => ctx.go("street", { route: e.r, hl: sd.t })}>
                        Follow <ChevronRight aria-hidden="true" />
                      </button>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        </div>
      ) : (
        <p className="muted small">
          No endpoint stands on it{t.path.startsWith("frontend/") ? " (it's browser code; endpoints live in the backend)" : ""}.
        </p>
      )}
      {depth.floorList.length > 0 && (
        <div className="sec">
          <span className="eyebrow">Floors</span>
          <div className="floors">
            {depth.floorList.map(({ d, syms }) => (
              <div key={d}>
                <b>Floor {d}</b>
                {syms
                  .slice(0, 14)
                  .map((s) => cm.syms[s].n)
                  .join(", ")}
                {syms.length > 14 ? `, +${syms.length - 14} more` : ""}
              </div>
            ))}
          </div>
        </div>
      )}
    </Frame>
  );
}

function RippleBody({ ctx, cm, rp }: { ctx: TourCtx; cm: CallsModel; rp: RippleModel }) {
  const f = cm.files[rp.fileIndex];
  const note = rp.note;
  const nm = note ? callText(cm, note.sym) : "";
  const fileNote = note && note.importers ? ` ${plural(note.importers, "file")} import ${shortPath(f.p)}; this is the ripple through them.` : "";
  return (
    <>
      <div className="sec">
        <span className="eyebrow">Ripple through the files</span>
        <h2 className="mono-title">{shortPath(f.p)}</h2>
        <div className="chips">
          <StageChip ctx={ctx} stage={f.stage} />
          <Chip>{fmt(f.n)} lines</Chip>
        </div>
      </div>
      {note?.kind === "method" && (
        <div className="banner">
          <Info aria-hidden="true" />
          <span>
            No calls to <code>{nm}</code> were found, but it&apos;s a method: calls on objects aren&apos;t followed across
            files, so callers may well exist.{fileNote}
          </span>
        </div>
      )}
      {note?.kind === "imported" && (
        <div className="banner">
          <Info aria-hidden="true" />
          <span>
            No calls to <code>{nm}</code> were found in the repo, so there is no stack to show.{fileNote}
          </span>
        </div>
      )}
      {note?.kind === "none" && (
        <div className="banner warn">
          <AlertTriangle aria-hidden="true" />
          <span>
            Nothing calls or imports <code>{nm}</code>. It may be an entry point (a script, a framework hook) or dead
            code.
          </span>
        </div>
      )}
      <p className="muted small">
        Towers are files, grouped by stage; height is lines. The file lights first, then the files that import it, then
        theirs, ring by ring. This says what imports the file, not which of its functions they use.
      </p>
      {rp.rings.length ? (
        <div className="sec">
          <span className="eyebrow">Rings · {plural(rp.ring.size - 1, "file")}</span>
          <div className="t-list">
            {rp.rings.map(({ r, files }) => (
              <div key={r} className="grp">
                <div className="hd">
                  Ring {r} · {files.length}
                </div>
                {files.map((i) => (
                  <div key={i} className="row">
                    <StageChip ctx={ctx} stage={cm.files[i].stage} />
                    <span className="p">{shortPath(cm.files[i].p)}</span>
                    <span className="mono muted tnum">{fmt(cm.files[i].n)}</span>
                  </div>
                ))}
              </div>
            ))}
          </div>
        </div>
      ) : (
        <p className="muted small">No file imports it.</p>
      )}
    </>
  );
}
