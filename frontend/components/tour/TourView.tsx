"use client";

import { useEffect, useEffectEvent, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { BookOpen, Link2, List, Network, PanelRightClose, PanelRightOpen, X } from "lucide-react";
import { ContentLoader } from "@/components/twin-orbit";
import { FailureState } from "@/components/FailureState";
import { buildRippleModel, buildStandsModel, callText, tagText } from "@/lib/tour/engine";
import type { CallsModel, StreetBlock, StreetModel } from "@/lib/tour/engine/types";
import { plural, RichText } from "@/lib/tour/format";
import { dueCards } from "@/lib/tour/recall";
import type { TourModel } from "@/lib/tour/types";
import type { TourCtx } from "./context";
import {
  AskPanel, ChangesPanel, DeckPanel, DonePanel, HomePanel, LearnPanel, RecallPanel, StagePanel, StatePanel,
} from "./panels/Core";
import { PickerPanel, StandsPanel, StreetPanel } from "./panels/Depth";
import { AnswerPanel, MapPromptPanel, PickPanel, ReviewPanel, StreetPromptPanel } from "./panels/Practice";
import { CiteLink, shortPath } from "./parts";
import { mapOnPhone } from "./scene";
import { TourCanvas } from "./TourCanvas";
import { useTourModel } from "./useTourData";
import { useTourWalk, type TextControls } from "./useTourWalk";
import "./scene.css";
import "./tour.css";

export default function TourView({ repoId }: { repoId: string }) {
  const data = useTourModel(repoId);
  if (data.failure) {
    return <FailureState failure={data.failure} retryTitle="Tour failed to load" onRetry={data.retry} />;
  }
  if (!data.model) {
    return (
      <ContentLoader>
        <span>{data.status === "reanalyzing" ? "Rebuilding the analysis…" : data.slow ? "Tour is taking longer than usual…" : "Opening Tour…"}</span>
        {data.slow && <button type="button" className="rounded-lg bg-foreground px-5 py-2.5 text-sm text-background" onClick={data.retry}>Try again</button>}
      </ContentLoader>
    );
  }
  return (
    <TourWorkspace repoId={repoId} model={data.model}
      text={{ retry: data.retryText, recheck: data.recheck, stalled: data.stalled }} />
  );
}

function TourWorkspace({ repoId, model, text }: {
  repoId: string;
  model: TourModel;
  text: TextControls;
}) {
  const [phone, setPhone] = useState(false);
  const [panelCollapsed, setPanelCollapsed] = useState(false);
  const [packets, setPackets] = useState(true);
  const [dialog, setDialog] = useState<"text" | "keys" | null>(null);
  const workspace = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLElement>(null);
  const panelId = useId();
  const { ctx, menu, closeMenu, reviewLoading, street } = useTourWalk(repoId, model, phone, text);
  const { calls, view } = ctx;
  const veil = view.prompt?.kind === "stands" && !view.prompt.answered;
  const depth = useMemo(() => {
    if (street) return street;
    if (!calls || view.screen !== "stands") return null;
    const target = view.sym ? calls.byId.get(view.sym) : null;
    if (target) return buildStandsModel(calls, target.i, { selected: view.sel, veil });
    return view.file && calls.fileIdx.has(view.file) ? buildRippleModel(calls, view.file) : null;
  }, [calls, street, veil, view.file, view.screen, view.sel, view.sym]);

  useEffect(() => {
    const el = workspace.current;
    if (!el) return;
    const observer = new ResizeObserver(([entry]) => setPhone(entry.contentRect.width <= 720));
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    panel.current?.querySelector(".pc")?.scrollTo({ top: 0 });
  }, [view.screen, view.step, view.stage, view.route, view.sym, view.file]);


  const keydown = useEffectEvent((event: KeyboardEvent) => {
    if (event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey || dialog || menu) return;
    const target = event.target;
    if (target instanceof HTMLElement && target.closest("input, textarea, select, [contenteditable=true]")) return;
    if (event.key === " " && target instanceof HTMLElement && !target.closest("button, a, summary, [role=button]")) {
      if (view.screen === "street" && !view.prompt) {
        event.preventDefault();
        ctx.togglePlay();
      } else if (["home", "learn", "recall", "changes", "ask"].includes(view.screen)) {
        event.preventDefault();
        setPackets((value) => !value);
      }
    }
    if (event.key === "?") {
      event.preventDefault();
      setDialog("keys");
    }
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      if (event.key === "ArrowLeft") ctx.prev();
      else ctx.next();
    }
    if (event.key === "Escape") {
      if (view.prompt?.kind === "map") ctx.leaveMapPrompt();
      else if (view.prompt?.kind === "street" && !view.prompt.review) ctx.prev();
      else if (view.prompt) ctx.finishPrompt({ skipped: !view.prompt.answered });
      else if (view.screen === "stage") ctx.go(view.prev, { step: view.prevStep });
      else if (view.screen === "answer") ctx.goRet(view.answer?.back ?? null);
      else if (view.screen === "street") ctx.go("follow");
      else if (view.screen === "stands" && view.from) ctx.go("street", { route: view.from });
      else if (view.screen === "stands" && view.ret) ctx.goRet(view.ret);
      else if (view.screen !== "home") ctx.go("home");
    }
  });

  useEffect(() => {
    const handle = (event: KeyboardEvent) => keydown(event);
    window.addEventListener("keydown", handle);
    return () => window.removeEventListener("keydown", handle);
  }, []);

  const symbolExtra = (path: string, name: string) => {
    if (!calls?.byId.has(path + "::" + name)) return null;
    return (
      <button type="button" className="lnk v2-st" onClick={() => ctx.go("stands", {
        sym: path + "::" + name, ret: ctx.retHere(),
      })} title="See what depends on this function">
        <Network size={13} aria-hidden="true" /> Callers
      </button>
    );
  };
  let body: ReactNode;
  if (view.prompt?.kind === "map") body = <MapPromptPanel ctx={ctx} pr={view.prompt} />;
  else if (view.prompt?.kind === "street") body = <StreetPromptPanel ctx={ctx} pr={view.prompt} street={street} />;
  else if (view.prompt?.kind === "stands") body = <PickPanel ctx={ctx} pr={view.prompt} />;
  else switch (view.screen) {
    case "learn": body = <LearnPanel ctx={ctx} />; break;
    case "recall": body = <RecallPanel ctx={ctx} />; break;
    case "changes": body = <ChangesPanel ctx={ctx} />; break;
    case "ask": body = <AskPanel ctx={ctx} />; break;
    case "deck": body = <DeckPanel ctx={ctx} />; break;
    case "done": body = <DonePanel ctx={ctx} />; break;
    case "stage": body = <StagePanel ctx={ctx} symbolExtra={symbolExtra} />; break;
    case "follow": body = <PickerPanel ctx={ctx} />; break;
    case "street": body = <StreetPanel ctx={ctx} street={street} />; break;
    case "stands": body = <StandsPanel ctx={ctx} depth={depth?.kind === "street" ? null : depth} />; break;
    case "answer": body = <AnswerPanel ctx={ctx} />; break;
    case "review": body = reviewLoading
      ? <ContentLoader>Opening review cards…</ContentLoader>
      : <ReviewPanel ctx={ctx} />; break;
    case "state": body = <StatePanel ctx={ctx} />; break;
    default: body = model.system.nodes.length ? <HomePanel ctx={ctx} />
      : <StatePanel ctx={{ ...ctx, view: { ...view, state: "empty" } }} />;
  }

  const noMap = phone && !panelCollapsed && !mapOnPhone(view);
  const toggleLabel = panelCollapsed ? "Show tour panel" : "Hide tour panel";
  const toggle = (
    <button
      type="button"
      className="tour-map-playback tour-panel-toggle"
      aria-label={toggleLabel}
      title={toggleLabel}
      aria-expanded={!panelCollapsed}
      aria-controls={panelId}
      onClick={() => setPanelCollapsed((collapsed) => !collapsed)}
    >
      {panelCollapsed ? <PanelRightOpen size={16} aria-hidden="true" /> : <PanelRightClose size={16} aria-hidden="true" />}
    </button>
  );
  return (
    <div className={"tour-workspace" + (phone ? " is-phone" : "") + (noMap ? " no-map" : "") + (panelCollapsed ? " panel-collapsed" : "")} data-screen={view.screen} ref={workspace}>
      <TourCanvas ctx={ctx} depth={depth} street={street} packets={packets}
        hidden={noMap}
        onTogglePackets={() => setPackets((value) => !value)}
        onStep={(step) => ctx.go(view.screen === "predict" ? "learn" : view.screen, { step })} />
      <div className="tour-panel-slot">
        <section id={panelId} className="panel" aria-label="Tour instructions" ref={panel} inert={panelCollapsed}>
          {body}
        </section>
        {toggle}
      </div>
      {menu && (
        <TourMenu ctx={ctx} anchor={menu} packets={packets} onPackets={() => setPackets((p) => !p)}
          onDialog={setDialog} close={closeMenu} />
      )}
      {dialog && <TourDialog mode={dialog} ctx={ctx} street={street} close={() => setDialog(null)} />}
    </div>
  );
}

function TourMenu({ ctx, anchor, packets, onPackets, onDialog, close }: {
  ctx: TourCtx;
  anchor: HTMLElement;
  packets: boolean;
  onPackets: () => void;
  onDialog: (dialog: "text" | "keys") => void;
  close: () => void;
}) {
  const list = useRef<HTMLDivElement>(null);
  const { left, bottom, right } = anchor.getBoundingClientRect();
  const closeMenu = useEffectEvent(() => close());
  useEffect(() => {
    list.current?.querySelector("button")?.focus();
    const out = (event: PointerEvent) => {
      if (event.target instanceof Node && !anchor.contains(event.target) && !list.current?.contains(event.target)) closeMenu();
    };
    document.addEventListener("pointerdown", out);
    return () => document.removeEventListener("pointerdown", out);
  }, [anchor]);
  const run = (action: () => void) => { close(); action(); };
  const due = dueCards(ctx.recall.store).length;
  return (
    <div ref={list} className="menu" role="menu" aria-label="Tour options"
      style={{ top: Math.min(bottom + 4, Math.max(8, window.innerHeight - 348)),
        left: Math.max(8, Math.min(left, right - 256, window.innerWidth - 264)) }}
      onKeyDown={(event) => {
        if (event.key === "Escape" || event.key === "Tab") {
          close();
          anchor.focus();
          return;
        }
        if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
        const buttons = Array.from(list.current?.querySelectorAll("button") ?? []);
        const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
        const next = event.key === "Home" ? 0 : event.key === "End" ? buttons.length - 1
          : (i + (event.key === "ArrowUp" ? -1 : 1) + buttons.length) % buttons.length;
        event.preventDefault();
        buttons[next]?.focus();
      }}>
      <button type="button" role="menuitemcheckbox" aria-checked={ctx.recall.store.predict} onClick={() => run(() => {
        if (ctx.recall.store.predict) ctx.predictOff();
        else ctx.recall.update((store) => ({ ...store, predict: true }));
        anchor.focus();
      })}>Predict prompts <span className="sw" aria-hidden="true" /></button>
      <button type="button" role="menuitemcheckbox" aria-checked={packets} onClick={() => run(() => {
        onPackets();
        anchor.focus();
      })}>Animate request flows <span className="sw" aria-hidden="true" /></button>
      <hr />
      <button type="button" role="menuitem" onClick={() => run(ctx.startReview)}>
        <List size={15} aria-hidden="true" /> Review due cards{due ? " (" + due + ")" : ""}
      </button>
      <button type="button" role="menuitem" onClick={() => run(() => onDialog("text"))}>
        <BookOpen size={15} aria-hidden="true" /> Read as text
      </button>
      <button type="button" role="menuitem" onClick={() => run(() => onDialog("keys"))}>Keyboard shortcuts <kbd>?</kbd></button>
      <button type="button" role="menuitem" onClick={() => run(() => {
        void navigator.clipboard.writeText(window.location.href).then(
          () => ctx.toast("Tour link copied"),
          () => ctx.toast("Copy the tour link from the address bar."),
        );
        anchor.focus();
      })}><Link2 size={15} aria-hidden="true" /> Copy link</button>
    </div>
  );
}

const OUTLINE_LOTS: ["before" | "street" | "after", string][] = [
  ["before", "Before the handler"],
  ["street", "The handler"],
  ["after", "After the response"],
];
const OUTLINE_LIST = { paddingInlineStart: "1.25em", listStyle: "disc outside" } as const;

/** A street as text (spec §6): an indented outline of the trace, hiding what Predict still hides. */
function TraceOutline({ cm, street }: { cm: CallsModel; street: StreetModel }) {
  const shown = (b: StreetBlock) => {
    const i = street.indexOf(b.key);
    return i >= 0 && (!street.reveal || i <= street.maxSeen);
  };
  const item = (b: StreetBlock): ReactNode => {
    const s = cm.syms[b.sym];
    const kids = b.visibleKids.filter(shown);
    const tag = b.tag ? tagText(b.tag, b.via) : b.rep ? "same as above" : b.back ? "calls back" : "";
    return (
      <li key={b.key}>
        <code>{callText(cm, b.sym)}</code>{" "}
        <span className="muted">
          {shortPath(s.path)}:{s.l}
          {tag ? ` · ${tag}` : ""}
          {b.gaps ? ` · ${plural(b.gaps, "call")} not followed` : ""}
        </span>
        {kids.length > 0 && <ul style={OUTLINE_LIST}>{kids.map(item)}</ul>}
      </li>
    );
  };
  const lots = { before: street.before, street: [street.root], after: street.after };
  const hidden = street.reveal ? street.order.length - 1 - street.maxSeen : 0;
  return (
    <div className="tour-text">
      <p>
        <b>{street.route.r}</b>: {plural(street.order.length, "step")}. Each function sits under the one that calls it.
      </p>
      {OUTLINE_LOTS.map(([lot, label]) => {
        const top = lots[lot].filter(shown);
        if (!top.length) return null;
        return (
          <section key={lot} className="sec">
            <h3>{label}</h3>
            <ul style={OUTLINE_LIST}>{top.map(item)}</ul>
          </section>
        );
      })}
      {hidden > 0 && (
        <p className="muted">
          {plural(hidden, "step")} further on {hidden === 1 ? "is" : "are"} hidden while Predict is on (⋯ menu).
        </p>
      )}
    </div>
  );
}

function TourDialog({ ctx, street, mode, close }: {
  ctx: TourCtx;
  street: StreetModel | null;
  mode: "text" | "keys";
  close: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const element = ref.current;
    element?.showModal();
    return () => element?.close();
  }, []);
  const trace = mode === "text" && ctx.view.screen === "street" && ctx.calls && street ? street : null;
  return (
    <dialog ref={ref} className="tour-dialog" aria-labelledby="tour-dialog-title" onCancel={close}>
      <header className="row">
        <h2 id="tour-dialog-title" className="grow">
          {mode === "keys" ? "Keyboard shortcuts" : trace ? "Read the trace" : "Read the tour"}
        </h2>
        <button type="button" className="btn ghost" aria-label="Close" onClick={close}><X size={16} /></button>
      </header>
      {trace && ctx.calls ? (
        <TraceOutline cm={ctx.calls} street={trace} />
      ) : mode === "keys" ? (
        <dl className="tour-shortcuts">
          <dt><kbd>←</kbd> <kbd>→</kbd></dt><dd>Previous or next stop</dd>
          <dt><kbd>Enter</kbd></dt><dd>Select the focused map block</dd>
          <dt><kbd>+</kbd> <kbd>−</kbd> <kbd>0</kbd></dt><dd>Zoom or fit the focused map</dd>
          <dt><kbd>Space</kbd></dt><dd>Play or pause a flow or request trace</dd>
          <dt><kbd>Esc</kbd></dt><dd>Go back or close a dialog</dd>
          <dt><kbd>?</kbd></dt><dd>Show shortcuts</dd>
        </dl>
      ) : (
        <div className="tour-text">
          {ctx.model.intro && <p><RichText text={ctx.model.intro} /></p>}
          {ctx.model.chapters.map((chapter) => (
            <section key={chapter.id} className="sec">
              <h3>{chapter.title}</h3>
              {chapter.stops.map((id) => {
                const i = ctx.model.stops.findIndex((s) => s.id === id);
                const stop = ctx.model.stops[i];
                if (!stop) return null;
                const files = ctx.model.stages[id]?.files ?? [];
                return (
                  <article className="sec" key={id}>
                    <button type="button" className="lnk strong" onClick={() => { close(); ctx.go("learn", { step: i }); }}>
                      {stop.label}
                    </button>
                    {stop.text?.lede && <p><RichText text={stop.text.lede} /></p>}
                    {stop.text?.how.map((bit, n) => <p key={n}><RichText text={bit.text} /> <CiteLink repo={ctx.model.repo} cite={bit.cite} /></p>)}
                    {!!files.length && <p className="muted">{files.map((f) => f.path).join(", ")}</p>}
                  </article>
                );
              })}
            </section>
          ))}
        </div>
      )}
    </dialog>
  );
}
