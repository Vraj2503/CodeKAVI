"use client";

import { TwinOrbit } from "@/components/twin-orbit";
import { Check, Minus, Network, Pause, Play, Plus, Scan, Workflow } from "lucide-react";
import { useEffect, useEffectEvent, useMemo, useRef, useState } from "react";
import {
  createTourEngine, stageSpec, systemSpec, type DepthModel, type SceneSpec, type SelectEvent, type StreetModel,
} from "@/lib/tour/engine";
import type { TourCtx } from "./context";
import { mapStateFor } from "./scene";

export function TourCanvas({ ctx, depth, street, packets, hidden, onTogglePackets, onStep }: {
  ctx: TourCtx;
  depth: DepthModel | null;
  street: StreetModel | null;
  packets: boolean;
  hidden: boolean;
  onTogglePackets: () => void;
  onStep: (index: number) => void;
}) {
  const { model, view, phone, question, refresh } = ctx;
  const [hover, setHover] = useState<string | null>(null);
  const [layoutError, setLayoutError] = useState(false);
  const [retry, setRetry] = useState(0);
  const hostRef = useRef<HTMLDivElement>(null);
  const minimapRef = useRef<HTMLDivElement>(null);
  const activeStepRef = useRef<HTMLButtonElement>(null);
  const engine = useRef<ReturnType<typeof createTourEngine> | null>(null);
  const activeScene = useRef<SceneSpec | null>(null);
  const focusKey = useRef("");
  const playing = useRef(false);
  const stage = view.screen === "stage" ? view.stage : null;
  const spec = useMemo(() => {
    const scene = stage ? stageSpec(stage, model.stages, model.system) : systemSpec(model.system, model.stages);
    // keyed by analysis and scene: new prose changes the words, not the key, so the engine
    // swaps them in place instead of replaying the entrance
    return { ...scene, key: model.key + ":" + scene.key };
  }, [model.key, model.stages, model.system, stage]);
  const screen = view.screen;
  const isMapPrompt = view.prompt?.kind === "map";
  const historyScreen = screen === "learn" || screen === "recall" || screen === "changes" || screen === "ask";
  const steps = screen === "recall" ? refresh.map((i) => model.stops[i].label)
    : screen === "changes" ? model.changes?.steps.map((s) => ctx.stageName(s.stage)) ?? []
    : screen === "ask" ? question?.steps.map((s) => s.title) ?? []
    : model.stops.map((s) => s.label);
  const index = isMapPrompt && view.prompt?.kind === "map" ? view.prompt.returnStep - 1 : view.step;
  const showSteps = !phone && (historyScreen || isMapPrompt) && steps.length > 0;
  const loadingDepth = (screen === "street" || screen === "stands") && !depth && ctx.callsStatus === "loading";
  const streetPrompt = view.prompt?.kind === "street" ? view.prompt : null;
  const chapters = screen === "learn" || isMapPrompt ? model.chapters : [];

  useEffect(() => {
    activeStepRef.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [index, showSteps]);

  const select = useEffectEvent((event: SelectEvent, open: boolean) => {
    const id = event.id;
    if (event.kind === "block") {
      if (street && !view.prompt) {
        const i = street.indexOf(id);
        if (i >= 0) ctx.setStreetStep(i);
      } else if (!view.prompt && depth?.kind === "stands") ctx.patch({ sel: view.sel === id ? null : id });
      return;
    }
    if (isMapPrompt) return ctx.toggleStage(id);
    if (stage) {
      const path = view.openFile === id ? null : id;
      ctx.patch({ openFile: path });
      if (path) requestAnimationFrame(() => {
        hostRef.current?.closest(".tour-workspace")?.querySelector(
          ".file[data-file=\"" + CSS.escape(path) + "\"]",
        )?.scrollIntoView({ block: "nearest" });
      });
      return;
    }
    if (open && model.stages[id]) return ctx.go("stage", { stage: id });
    const step = screen === "learn" ? model.stops.findIndex((s) => s.id === id || s.reveals.includes(id))
      : screen === "recall" ? refresh.findIndex((i) => model.stops[i].id === id)
      : screen === "changes" ? model.changes?.steps.findIndex((s) => s.stage === id) ?? -1
      : screen === "ask" ? question?.steps.findIndex((s) => s.focus === id) ?? -1 : -1;
    if (historyScreen && step >= 0) ctx.go(screen, { step });
    else if (model.stages[id]) ctx.go("stage", { stage: id });
    else if (screen === "follow" && id === "client") hostRef.current?.closest(".tour-workspace")?.querySelector("input")?.focus();
  });

  useEffect(() => {
    if (hidden || !hostRef.current) return;
    const instance = createTourEngine(hostRef.current, { label: "Repository tour scene" });
    engine.current = instance;
    activeScene.current = null;
    focusKey.current = "";
    playing.current = false;
    const detachMinimap = minimapRef.current ? instance.attachMinimap(minimapRef.current) : undefined;
    const unselect = instance.on("select", (event) => select(event, false));
    const unopen = instance.on("open", (event) => select(event, true));
    const unhover = instance.on("hover", (event) => setHover(event?.kind === "entity" ? event.id : null));
    return () => {
      unselect();
      unopen();
      unhover();
      detachMinimap?.();
      instance.destroy();
      engine.current = null;
    };
  }, [hidden, retry]);

  useEffect(() => {
    engine.current?.setOptions({ packets });
    engine.current?.setInsets({ top: 12, bottom: 12 });
  }, [hidden, packets, retry]);

  const latestMapState = useEffectEvent(() => {
    const instance = engine.current;
    if (!instance || instance.mode !== "map") return;
    const mapView = view.screen === "recall" ? { ...view, step: refresh[view.step] } : view;
    const state = mapStateFor({
      model, view: mapView, linkId: instance.linkId, entities: spec.nodes.map((node) => node.id),
      stageLinks: stage ? model.stages[stage]?.internal ?? [] : [], question, phone, hover,
    });
    instance.setVisuals(state.visuals);
    instance.setFlows(state.flows);
    const key = spec.key + "|" + state.focusKey + "|" + phone;
    if (key !== focusKey.current) {
      focusKey.current = key;
      instance.focus(state.focus, { maxZoom: state.maxZoom, keep: state.keep });
      if (state.spotlight) instance.spotlight(state.spotlight);
    }
  });

  useEffect(() => {
    const instance = engine.current;
    if (!instance || hidden) return;
    let cancelled = false;
    async function render() {
      if (!instance) return;
      if (activeScene.current !== spec || (!depth && instance.mode !== "map")) {
        // a new scene, or the map again after a street, refits the camera; new prose for the
        // scene on show keeps it (and the spotlight doesn't replay)
        if (activeScene.current?.key !== spec.key || instance.mode !== "map") focusKey.current = "";
        const shown = instance.showMap(spec, { animate: !depth });
        if (depth) {
          // under a street or a stack the map is only the minimap: it loads underneath, and a
          // slow or failed layout doesn't hold the depth view up (nor is it retried every step)
          activeScene.current = spec;
          shown.catch((error: unknown) => console.warn("Tour map layout failed under a depth view", error));
        } else {
          await shown; // a failure shows "Try again"; the scene isn't marked shown, so it is retried
          if (cancelled) return;
          activeScene.current = spec;
        }
      }
      if (depth) {
        const follow = view.playing && !playing.current ? "always" : true;
        playing.current = view.playing;
        await instance.showDepth(depth, { follow });
        if (!cancelled && streetPrompt?.answered && !streetPrompt.answered.ok) instance.pulse(streetPrompt.sp.key);
      } else {
        playing.current = false;
        latestMapState();
      }
      if (!cancelled) setLayoutError(false);
    }
    render().catch((error: unknown) => {
      if (cancelled) return;
      console.warn("Tour scene layout failed", error);
      setLayoutError(true);
    });
    return () => { cancelled = true; };
  }, [depth, hidden, retry, spec, streetPrompt, view.playing]);

  useEffect(() => {
    if (!depth) latestMapState();
  }, [depth, hover, model, phone, question, refresh, view]);

  if (hidden) return null;
  const sceneTitle = stage ? ctx.stageName(stage)
    : street ? street.route.r
    : screen === "street" ? "Request trace"
    : depth?.kind === "ripple" ? "File imports"
    : screen === "stands" ? "Callers" : "System map";
  const showPlayback = !phone && !view.prompt && (screen === "home" || historyScreen);
  const node = !depth && hover ? spec.nodes.find(({ id }) => id === hover) : undefined;
  const stepButton = (i: number) => {
    const current = i === index;
    const visited = chapters.length > 0 && ctx.progress.seen.learn.includes(model.stops[i]?.id);
    return (
      <button type="button" key={i} ref={current ? activeStepRef : undefined}
        className="tour-step" data-visited={visited || undefined} aria-label={steps[i]}
        aria-current={current ? "step" : undefined} title={steps[i]} onClick={() => onStep(i)}>
        <span className="tour-step-marker" aria-hidden="true">{visited && !current ? <Check size={12} /> : i + 1}</span>
        <span className="tour-step-label">{steps[i]}</span>
      </button>
    );
  };

  return (
    <section className="tour-canvas" aria-label="Tour map">
      <header className="tour-map-header">
        <span className="tour-map-title">
          {depth ? <Workflow size={16} aria-hidden="true" /> : <Network size={16} aria-hidden="true" />}
          <strong title={sceneTitle}>{sceneTitle}</strong>
          {node && <span className="tour-map-node" title={node.label}>{node.label}</span>}
        </span>
        <div className="tour-map-actions">
          {showPlayback && (
            <button type="button" className="tour-map-playback" onClick={onTogglePackets}>
              {packets ? <Pause size={14} aria-hidden="true" /> : <Play size={14} aria-hidden="true" />}
              <span>{packets ? "Pause flow" : "Play flow"}</span>
            </button>
          )}
        </div>
      </header>
      <div className="tour-map-frame">
        <div className="tour-engine" ref={hostRef} />
        <div className="minimap" ref={minimapRef} />
        <div className="zoom" role="group" aria-label="Map zoom">
          <button type="button" title="Zoom out" aria-label="Zoom out" onClick={() => engine.current?.zoomBy(0.8)}><Minus size={16} /></button>
          <button type="button" title="Zoom in" aria-label="Zoom in" onClick={() => engine.current?.zoomBy(1.25)}><Plus size={16} /></button>
          <button type="button" title="Fit entire map" aria-label="Fit entire map" onClick={() => engine.current?.focus("all")}><Scan size={16} /></button>
        </div>
        {(layoutError || loadingDepth) && (
          <div className="cv-loading">
            <div className="box" role="status">
              {layoutError ? (
                <>The map couldn’t be laid out. <button className="btn" onClick={() => setRetry((i) => i + 1)}>Try again</button></>
              ) : <><TwinOrbit className="size-[12px]" aria-hidden="true" />Loading the call traces…</>}
            </div>
          </div>
        )}
      </div>
      {showSteps && (
        <nav className="tour-itinerary" aria-label="Tour stops">
          <div className="tour-itinerary-header">
            <strong>Tour stops</strong>
            <span>{index + 1} of {steps.length}</span>
          </div>
          <div className="tour-itinerary-scroll">
            {chapters.length > 0 ? chapters.map((chapter) => (
              <div className="tour-chapter" key={chapter.id}>
                <span className="tour-chapter-name">{chapter.title}</span>
                <div className="tour-chapter-steps">
                  {chapter.stops.map((id) => model.stops.findIndex((stop) => stop.id === id))
                    .filter((i) => i >= 0).map(stepButton)}
                </div>
              </div>
            )) : steps.map((_, i) => stepButton(i))}
          </div>
        </nav>
      )}
    </section>
  );
}
