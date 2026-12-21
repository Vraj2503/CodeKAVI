"use client";

import React, { useReducer, useEffect, useCallback, useState } from "react";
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
    case "SELECT": return { ...state, selectedId: action.payload };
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
  const [page, setPage] = useState(0);
  const [ledgerOpen, setLedgerOpen] = useState(false);
  const pages = Math.ceil(ranked.length / 3);
  const currentPage = Math.min(page, Math.max(0, pages - 1));
  const displayed = ranked.slice(currentPage * 3, currentPage * 3 + 3);
  return (
    <div onKeyDown={event => { if(event.key === "Escape") dispatch({ type: "SELECT", payload: null }); }} className={workbench ? "wb-radar" : "relative flex h-[600px] w-full overflow-hidden bg-background"}>
      {workbench && (
        <div className="wb-radar-stage wb-surface">
          <div className="wb-findings" data-ledger-open={ledgerOpen}>
            <h1>{hotspots.length === 0 ? "No hotspots" : hotspots.length + (hotspots.length === 1 ? " hotspot" : " hotspots")}</h1>
            <p className="wb-mono">{data.stats.total_modules} modules / Average complexity {data.stats.avg_cc.toFixed(1)}</p>
            <button type="button" className="wb-ledger-toggle wb-capsule" aria-expanded={ledgerOpen} onClick={() => {
                if (selectedModule) dispatch({ type: "SELECT", payload: null });
                setLedgerOpen(selectedModule ? true : !ledgerOpen);
              }}>
              {ledgerOpen && !selectedModule ? "Close list" : "Ranked modules"}
            </button>
            {selectedModule ? <RadarInspector inline module={selectedModule} tiers={data.tiers} onClose={() => dispatch({ type: "SELECT", payload: null })} onNavigate={id => dispatch({ type: "SELECT", payload: id })} /> : <div className="wb-ledger">
              <div className="wb-ledger-head">
                <span>{hotspots.length ? "Module" : "Highest complexity"}</span><span>Complexity</span>
              </div>
              {displayed.map(module => (
                <button
                  key={module.id}
                  type="button"
                  className={`wb-ledger-row ${state.hoveredId === module.id || state.selectedId === module.id ? "wb-ledger-active" : ""}`}
                  title={module.path}
                  aria-pressed={state.selectedId === module.id}
                  onMouseEnter={() => dispatch({ type: "HOVER", payload: module.id })}
                  onMouseLeave={() => dispatch({ type: "HOVER", payload: null })}
                  onFocus={() => dispatch({ type: "HOVER", payload: module.id })}
                  onBlur={() => dispatch({ type: "HOVER", payload: null })}
                  onClick={() => dispatch({ type: "SELECT", payload: state.selectedId === module.id ? null : module.id })}
                >
                  <span className="wb-ledger-file">{module.name}</span><strong>{module.cc}</strong>
                  {module.path !== module.name && <small className="wb-ledger-path">{module.path}</small>}
                  <i style={{ width: `${module.cc / Math.max(1, ranked[0]?.cc ?? 1) * 100}%` }} />
                </button>
              ))}
              {ranked.length > 3 && (
                <div className="wb-ledger-pages">
                  <button aria-label="Previous modules" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>Prev</button>
                  <span>{currentPage + 1} / {pages}</span>
                  <button aria-label="Next modules" disabled={currentPage + 1 >= pages} onClick={() => setPage(currentPage + 1)}>Next</button>
                </div>
              )}
            </div>}
          </div>
          <div className="wb-plot"><span className="wb-kicker">Architectural tiers</span></div>
        </div>
      )}
      <div className={workbench ? "wb-radar-canvas" : "flex-1 relative"}>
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
              <BackgroundRings tiers={data.tiers} />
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
        {workbench && selectedModule && (
          <div className="wb-selected-path" title={selectedModule.path}>{selectedModule.path}</div>
        )}

        {!workbench && <RadarSearch
          query={state.searchQuery}
          onChange={(q) => dispatch({ type: "SEARCH", payload: q })}
          matchCount={state.searchQuery ? searchMatches.size : 0}
          totalCount={data.modules.length}
        />}
      </div>

      {workbench && (
        <div className="wb-chart-controls export-hide">
          <RadarSearch
            inline
            query={state.searchQuery}
            onChange={query => dispatch({ type: "SEARCH", payload: query })}
            matchCount={state.searchQuery ? searchMatches.size : 0}
            totalCount={data.modules.length}
          />
          <div className="wb-mode-group" aria-label="Color mode">
            {(["risk", "tier"] as const).map(mode => (
              <button key={mode} className="wb-capsule" aria-pressed={state.colorMode === mode} onClick={() => dispatch({ type: "SET_COLOR_MODE", payload: mode })}>
                {mode === "risk" ? "Risk" : "Tier"}
              </button>
            ))}
          </div>
          <div className="wb-mode-group" aria-label="Size mode">
            {(["cc", "loc"] as const).map(mode => (
              <button key={mode} className="wb-capsule" aria-pressed={state.sizeMode === mode} onClick={() => dispatch({ type: "SET_SIZE_MODE", payload: mode })}>
                {mode.toUpperCase()}
              </button>
            ))}
          </div>
          <details className="wb-layers">
            <summary className="wb-capsule">Layers</summary>
            <div>
              <label><input type="checkbox" checked={state.showHull} onChange={() => dispatch({ type: "TOGGLE_HULL" })} /> Hull</label>
              <label><input type="checkbox" checked={state.showSweep} onChange={() => dispatch({ type: "TOGGLE_SWEEP" })} /> Sweep</label>
            </div>
          </details>
          <div className="wb-zoom">
            <button className="wb-capsule" aria-label="Zoom out" onClick={zoom.zoomOut}>−</button>
            <button className="wb-capsule" aria-label="Zoom in" onClick={zoom.zoomIn}>+</button>
            <button className="wb-capsule" onClick={() => zoom.fitToView()}>Fit</button>
          </div>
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

