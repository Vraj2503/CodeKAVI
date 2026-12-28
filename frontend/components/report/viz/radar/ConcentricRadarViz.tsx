"use client";

import React, { useReducer, useEffect, useCallback, useState } from "react";
import { ChevronDown, Maximize, Minus, Plus, SlidersHorizontal } from "lucide-react";
import * as d3 from "d3";
import { VizShell, VizTooltip } from "@/components/viz/VizShell";
import { useVizCanvas } from "@/components/viz/useVizCanvas";
import { useVizZoom, ZOOM_MIN, ZOOM_MAX } from "@/components/viz/useVizZoom";
import { useReducedMotion } from "@/components/viz/useReducedMotion";
import type { RadarData, RadarState, RadarAction } from "./types";
import { searchFilter, riskColor, rankRadarModules } from "./useRadarLayout";
import { BackgroundRings } from "./layers/BackgroundRings";
import { ComplexityHull } from "./layers/ComplexityHull";
import { DependencyArcs } from "./layers/DependencyArcs";
import { ModuleNodes } from "./layers/ModuleNodes";
import { SweepBeam } from "./layers/SweepBeam";
import { RadarToolbar } from "./RadarToolbar";
import { RadarSearch } from "./RadarSearch";
import { RadarInspector } from "./RadarInspector";

const initialState: RadarState = {
  colorMode: "risk",
  sizeMode: "cc",
  showHull: true,
  showSweep: true,
  hoveredId: null,
  selectedId: null,
  searchQuery: "",
};

function radarReducer(state: RadarState, action: RadarAction): RadarState {
  switch (action.type) {
    case "SET_COLOR_MODE": return { ...state, colorMode: action.payload };
    case "SET_SIZE_MODE": return { ...state, sizeMode: action.payload };
    case "TOGGLE_HULL": return { ...state, showHull: !state.showHull };
    case "TOGGLE_SWEEP": return { ...state, showSweep: !state.showSweep };
    case "HOVER": return { ...state, hoveredId: action.payload };
    case "SELECT": return { ...state, selectedId: action.payload, hoveredId: null };
    case "SEARCH": return { ...state, searchQuery: action.payload };
    default: return state;
  }
}

interface ConcentricRadarVizProps {
  data: RadarData;
  workbench?: boolean;
}

export function ConcentricRadarViz({ data, workbench = false }: ConcentricRadarVizProps) {
  const [state, dispatch] = useReducer(radarReducer, initialState);
  const canvas = useVizCanvas();
  const zoom = useVizZoom();
  const { register } = zoom;
  const reducedMotion = useReducedMotion();
  const svgRef = React.useRef<SVGSVGElement>(null);
  const gRef = React.useRef<SVGGElement>(null);

  /* Tooltip mouse position — tracked in container coords. */
  const [mouse, setMouse] = useState<{ x: number; y: number } | null>(null);

  useEffect(() => {
    if (!svgRef.current || !gRef.current) return;
    const zoomBehavior = d3.zoom<SVGSVGElement, unknown>()
      .scaleExtent([ZOOM_MIN, ZOOM_MAX])
      .on("zoom", (e) => {
        if (gRef.current) {
          d3.select(gRef.current).attr("transform", e.transform);
        }
      });
    const svg = d3.select(svgRef.current);
    svg.call(zoomBehavior);
    register(svgRef.current, zoomBehavior, gRef.current);
    return () => { svg.on(".zoom", null); };
  }, [register]);

  const searchMatches = React.useMemo(
    () => searchFilter(data.modules, state.searchQuery),
    [data.modules, state.searchQuery],
  );
  const selectedModule = React.useMemo(
    () => data.modules.find(m => m.id === state.selectedId) ?? null,
    [data.modules, state.selectedId],
  );
  const hoveredModule = React.useMemo(
    () => data.modules.find(m => m.id === state.hoveredId) ?? null,
    [data.modules, state.hoveredId],
  );

  const handleSvgMouseMove = useCallback(
    (e: React.MouseEvent<SVGSVGElement>) => {
      const rect = e.currentTarget.getBoundingClientRect();
      setMouse({ x: e.clientX - rect.left, y: e.clientY - rect.top });
    },
    [],
  );

  const { hotspots, ranked } = React.useMemo(() => rankRadarModules(data.modules), [data.modules]);
  const riskBands = React.useMemo(() => {
    const bands = [
      { min: 0, label: "Below 15", count: 0 },
      { min: 15, label: "15–29", count: 0 },
      { min: 30, label: "30–49", count: 0 },
      { min: 50, label: "50+", count: 0 },
    ];
    for (const module of data.modules) {
      const band = bands.findLast(band => module.cc >= band.min);
      if (band) band.count++;
    }
    return bands;
  }, [data.modules]);
  const [page, setPage] = useState(0);
  const [menu, setMenu] = useState<"ranked" | "display" | null>(null);
  const toolsRef = React.useRef<HTMLDivElement>(null);
  const triggerRef = React.useRef<HTMLButtonElement | null>(null);
  useEffect(() => {
    if (!menu) return;
    function dismiss(event: PointerEvent) {
      if (!toolsRef.current?.contains(event.target as Node)) setMenu(null);
    }
    document.addEventListener("pointerdown", dismiss);
    return () => document.removeEventListener("pointerdown", dismiss);
  }, [menu]);
  function toggleMenu(next: "ranked" | "display", trigger: HTMLButtonElement) {
    triggerRef.current = trigger;
    setMenu(menu === next ? null : next);
  }
  const pages = Math.ceil(ranked.length / 3);
  const currentPage = Math.min(page, Math.max(0, pages - 1));
  const displayed = ranked.slice(currentPage * 3, currentPage * 3 + 3);
  return (
    <div className={workbench ? "wb-radar radar-workspace" : "relative flex h-[600px] w-full overflow-hidden bg-background"}
      onKeyDown={event => {
        if (event.key !== "Escape") return;
        if (menu) { setMenu(null); triggerRef.current?.focus(); }
        else dispatch({ type: "SELECT", payload: null });
      }}>
      {workbench && (
        <div className="radar-summary" ref={toolsRef}>
          <button type="button" className="radar-trigger" aria-expanded={menu === "ranked"}
            onClick={event => toggleMenu("ranked", event.currentTarget)}>
            <strong className="radar-count">{hotspots.length}</strong> {hotspots.length === 1 ? "hotspot" : "hotspots"} <ChevronDown size={14} />
          </button>
          <span className="radar-stats">{data.stats.total_modules} modules · Avg. complexity {data.stats.avg_cc.toFixed(1)}</span>
          <div className="radar-options export-hide">
            <RadarSearch
              inline
              query={state.searchQuery}
              onChange={query => dispatch({ type: "SEARCH", payload: query })}
              matchCount={state.searchQuery ? searchMatches.size : 0}
              totalCount={data.modules.length}
            />
            <button type="button" className="radar-trigger" aria-expanded={menu === "display"}
              onClick={event => toggleMenu("display", event.currentTarget)}>
              <SlidersHorizontal size={15} /> Display
            </button>
          </div>
          {menu === "ranked" && <section className="radar-popover radar-ranked" aria-label="Ranked modules">
            <div className="radar-ranked-head"><span>Ranked modules</span><span>Complexity</span></div>
              {displayed.map(module => (
                <button
                  key={module.id}
                  type="button"
                  className="radar-ranked-row"
                  title={module.path}
                  aria-pressed={state.selectedId === module.id}
                  onMouseEnter={() => dispatch({ type: "HOVER", payload: module.id })}
                  onMouseLeave={() => dispatch({ type: "HOVER", payload: null })}
                  onFocus={() => dispatch({ type: "HOVER", payload: module.id })}
                  onBlur={() => dispatch({ type: "HOVER", payload: null })}
                  onClick={() => { dispatch({ type: "SELECT", payload: module.id }); setMenu(null); triggerRef.current?.focus(); }}
                >
                  <span className="truncate">{module.name}</span><strong>{module.cc}</strong>
                </button>
              ))}
              {ranked.length > 3 && (
                <div className="wb-ledger-pages">
                  <button aria-label="Previous modules" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>Prev</button>
                  <span>{currentPage + 1} / {pages}</span>
                  <button aria-label="Next modules" disabled={currentPage + 1 >= pages} onClick={() => setPage(currentPage + 1)}>Next</button>
                </div>
              )}
          </section>}
          {menu === "display" && <div className="radar-popover radar-display">
          <div className="radar-setting" role="group" aria-label="Color mode"><span>Color by</span>
            {(["risk", "tier"] as const).map(mode => (
              <button key={mode} aria-pressed={state.colorMode === mode} onClick={() => dispatch({ type: "SET_COLOR_MODE", payload: mode })}>
                {mode === "risk" ? "Risk" : "Tier"}
              </button>
            ))}
          </div>
          <div className="radar-setting" role="group" aria-label="Size mode"><span>Size by</span>
            {(["cc", "loc"] as const).map(mode => (
              <button key={mode} aria-pressed={state.sizeMode === mode} onClick={() => dispatch({ type: "SET_SIZE_MODE", payload: mode })}>
                {mode.toUpperCase()}
              </button>
            ))}
          </div>
          <div className="radar-setting"><span>Layers</span>
              <label><input type="checkbox" checked={state.showHull} onChange={() => dispatch({ type: "TOGGLE_HULL" })} /> Hull</label>
              <label><input type="checkbox" checked={state.showSweep} onChange={() => dispatch({ type: "TOGGLE_SWEEP" })} /> Sweep</label>
            </div>

          </div>}
        </div>
      )}
      <div className={workbench ? "radar-plot" : "flex-1 relative"}>
        <VizShell
          canvas={canvas}
          zoom={zoom}
          label="Concentric Radar & Complexity Hull"
          description="Modules arranged by architectural depth with complexity mapping and directed dependencies."
          toolbarLeft={workbench ? undefined : <RadarToolbar state={state} dispatch={dispatch} stats={data.stats} />}
          hideZoom={workbench}
        >
          <svg
            ref={svgRef}
            viewBox="-550 -550 1100 1100"
            className="w-full h-full outline-none"
            onMouseMove={handleSvgMouseMove}
            onMouseLeave={() => setMouse(null)}
            onClick={(e) => {
              if (e.target === svgRef.current) {
                dispatch({ type: "SELECT", payload: null });
              }
            }}
          >
            <g ref={gRef}>
              <BackgroundRings tiers={data.tiers} instrument={workbench} />
              <SweepBeam visible={state.showSweep} reducedMotion={reducedMotion} />
              <ComplexityHull modules={data.modules} visible={state.showHull} />
              <DependencyArcs edges={data.edges} modules={data.modules} hoveredId={state.hoveredId} selectedId={state.selectedId} reducedMotion={reducedMotion} />
              <ModuleNodes
                modules={data.modules}
                tiers={data.tiers}
                colorMode={state.colorMode}
                sizeMode={state.sizeMode}
                hoveredId={state.hoveredId}
                selectedId={state.selectedId}
                searchMatches={searchMatches}
                onHover={(id) => dispatch({ type: "HOVER", payload: id })}
                onSelect={(id) => dispatch({ type: "SELECT", payload: id })}
              />
            </g>
          </svg>

          {hoveredModule && mouse && !state.selectedId && (
            <VizTooltip
              x={mouse.x}
              y={mouse.y}
              containerWidth={canvas.size.width}
              containerHeight={canvas.size.height}
            >
              <div className="space-y-1">
                <div className="font-semibold text-foreground text-[12px]">{hoveredModule.name}</div>
                <div className="font-mono text-muted-foreground">{hoveredModule.path}</div>
                {hoveredModule.purpose && (
                  <div className={`max-w-[280px] text-foreground ${hoveredModule.purpose_source === "derived" ? "italic" : ""}`}>
                    {hoveredModule.purpose}
                  </div>
                )}
                <div>Tier: {data.tiers.find(t => t.level === hoveredModule.tier)?.name}</div>
                <div className="flex items-center gap-1.5">
                  <span>CC:</span>
                  <span className="font-mono font-bold" style={{ color: riskColor(hoveredModule.cc) }}>{hoveredModule.cc}</span>
                  {hoveredModule.is_hotspot && <span>Hotspot</span>}
                </div>
                <div>LOC: {hoveredModule.loc}</div>
              </div>
            </VizTooltip>
          )}
        </VizShell>
        {workbench && state.colorMode === "risk" && (
          <div className="radar-key" aria-label="Module counts by complexity">
            <span className="radar-key-title">Complexity distribution</span>
            <div className="radar-key-bar" aria-hidden="true">
              {riskBands.filter(band => band.count > 0).map(band => (
                <i key={band.min} style={{ flexGrow: band.count, backgroundColor: riskColor(band.min) }} />
              ))}
            </div>
            <dl>{riskBands.map(band => (
              <div key={band.min}>
                <dt><i style={{ backgroundColor: riskColor(band.min) }} />{band.label}</dt>
                <dd>{band.count}</dd>
              </div>
            ))}</dl>
          </div>
        )}
        {workbench && selectedModule && <RadarInspector inline module={selectedModule} tiers={data.tiers}
          onClose={() => dispatch({ type: "SELECT", payload: null })}
          onNavigate={id => dispatch({ type: "SELECT", payload: id })} />}

        {!workbench && <RadarSearch
          query={state.searchQuery}
          onChange={(q) => dispatch({ type: "SEARCH", payload: q })}
          matchCount={state.searchQuery ? searchMatches.size : 0}
          totalCount={data.modules.length}
        />}
      </div>

      {workbench && (
        <div className="radar-zoom export-hide" role="group" aria-label="Radar zoom">
          <button aria-label="Zoom out" title="Zoom out" onClick={zoom.zoomOut}><Minus size={16} /></button>
          <button aria-label="Zoom in" title="Zoom in" onClick={zoom.zoomIn}><Plus size={16} /></button>
          <button aria-label="Fit radar" title="Fit radar" onClick={() => zoom.fitToView()}><Maximize size={15} /></button>
        </div>
      )}
      {!workbench && <RadarInspector
        module={selectedModule}
        tiers={data.tiers}
        onClose={() => dispatch({ type: "SELECT", payload: null })}
        onNavigate={(id) => dispatch({ type: "SELECT", payload: id })}
      />}
    </div>
  );
}
