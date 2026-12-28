/* eslint-disable @typescript-eslint/no-explicit-any */
"use client";

import { useEffect, useId, useRef, useState, type CSSProperties } from "react";
import {
  ArrowLeft,
  Info,
  Download,
  Loader2,
  Pencil,
  Eye,
  Plus,
  Maximize2,
} from "lucide-react";
import type { NNModel } from "@/lib/api";
import { figureFont } from "@/components/nn/figureFont";
import { NNSceneSvg } from "@/components/nn/NNSceneSvg";
import { figure } from "@/lib/nn/figure";
import type { NNModel as NNRecord } from "@/lib/nn/ir";
import { WIDTH, type Scene } from "@/lib/nn/scene";
import { FigureCanvas } from "./FigureCanvas";
import { FigureEditor } from "./FigureEditor";
import { NNEditor } from "./NNEditor";
import { exportFigure, figureSlug, type ExportFormat } from "@/lib/viz/exportFigure";
import { emptyModel, addLayer } from "@/lib/viz/figureModel";
import {
  PALETTES,
  SURFACES,
  DEFAULT_PALETTE,
  paletteById,
  resolveSurface,
  type SurfaceId,
} from "@/lib/viz/palettes";
import { useResolvedTheme } from "@/components/ui/theme-provider";
import { STYLES, DEFAULT_STYLE, styleById } from "@/lib/viz/styles";
import { cn } from "@/lib/utils";
import { toast } from "sonner";

/*
 * ── Why this figure only half-follows the app theme ──────────────────────
 *
 * Every other chart in Rune reads `--viz-*` CSS custom properties so it
 * follows light/dark. This one never does, for two reasons:
 *
 *   1. A serialised SVG has no document to inherit from. `hsl(var(--x))`
 *      resolves to nothing the moment the file leaves the page, so a
 *      token-driven figure exports as a black-on-black rectangle.
 *   2. A figure destined for a paper has to look identical everywhere.
 *
 * The theme picks the *default* ground only, once, through `resolveSurface`,
 * and lands as a literal hex — so a figure no longer mounts on a white sheet
 * inside a near-black shell. Everything after that is the figure's own
 * material, and the export matches exactly what is on screen.
 */

interface ModelFigureProps {
  model: NNModel;
  /** Changes to it from before, and what to do with them on the way back to the figure. */
  sketch?: NNModel;
  onBack?: (sketch: NNModel) => void;
}

function ModelFigure({ model: detected, sketch, onBack }: ModelFigureProps) {
  const svgRef = useRef<SVGSVGElement>(null);
  // Scopes marker/pattern/gradient ids. Two figures on one page would
  // otherwise share `url(#glow-…)` and the second would inherit the first's.
  const uid = useId().replace(/:/g, "");

  const [styleId, setStyleId] = useState(DEFAULT_STYLE.id);
  const [paletteId, setPaletteId] = useState(DEFAULT_PALETTE.id);
  const [surfaceId, setSurfaceId] = useState<SurfaceId>("paper");
  const [surfaceTouched, setSurfaceTouched] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState<NNModel>(sketch ?? detected);
  const [fullEditor, setFullEditor] = useState(false);
  // Caption fields. Blank label falls back to the model name, so the caption
  // is right without being touched and overridable when the paper disagrees.
  const [figNumber, setFigNumber] = useState("1");
  const [figLabel, setFigLabel] = useState("");

  /*
   * The figure is scaled to fit its pane rather than left to overflow.
   * A wide model used to run off the right edge and disappear under the
   * visualization panel, where no amount of scrolling could reach it.
   */
  const paneRef = useRef<HTMLDivElement>(null);
  const [paneWidth, setPaneWidth] = useState(0);
  useEffect(() => {
    const el = paneRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(([entry]) =>
      setPaneWidth(entry.contentRect.width),
    );
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const style = styleById(styleId);
  const palette = paletteById(paletteId);

  // Explicit pick → the style's own implied ground → the app theme.
  const resolvedTheme = useResolvedTheme();
  const surface = resolveSurface(
    style,
    surfaceTouched ? surfaceId : null,
    resolvedTheme === "light" ? "paper" : "black",
  );

  const download = async (format: ExportFormat) => {
    if (!svgRef.current) return;
    await exportFigure(svgRef.current, format, {
      filename: figureSlug(draft.name),
      scale: 3,
      // A transparent surface must export with alpha, not a white plate.
      background: surface.bg === "transparent" ? null : surface.bg,
    });
  };

  return (
    /*
     * `min-w-0` matters: this sits inside flex and grid ancestors whose
     * default `auto` minimum is the *content* width. A wide figure would
     * otherwise force every ancestor wider than the viewport, pushing the
     * toolbar's export buttons off-screen — which is exactly what happened.
     */
    <div className="w-full min-w-0 max-w-full">
      {/* Toolbar — app chrome, never part of the exported figure */}
      {/* Toolbar. `flex-wrap` plus no `ml-auto` on the export group: with
          `ml-auto` the buttons were pinned to the far right of the line, and
          once the sidebar opened they slid under the panel's `overflow-x-hidden`
          where they could be neither seen nor clicked. Wrapping to a second
          row keeps them reachable at every width. */}
      <div className="mb-2 flex w-full min-w-0 flex-wrap items-center gap-1.5 px-1">
        {onBack && (
          <button onClick={() => onBack(draft)} className={PILL}>
            <ArrowLeft className="h-3.5 w-3.5" />
            Back to figure
          </button>
        )}

        <button
          onClick={() => setEditing(!editing)}
          className={cn(
            "flex h-8 items-center gap-1.5 rounded-full border px-3 font-sans text-[12px] font-medium transition-all active:scale-[0.97]",
            editing
              ? "border-signal bg-signal/15 text-signal"
              : "border-border/60 bg-card/50 text-muted-foreground hover:border-signal/60 hover:text-signal",
          )}
        >
          {editing ? (
            <Eye className="h-3.5 w-3.5" />
          ) : (
            <Pencil className="h-3.5 w-3.5" />
          )}
          {editing ? "Preview" : "Quick edit"}
        </button>

        <button
          onClick={() => setFullEditor(true)}
          className="flex h-8 items-center gap-1.5 rounded-full bg-signal px-3.5 font-sans text-[12px] font-semibold text-signal-foreground transition-transform active:scale-[0.97]"
        >
          <Maximize2 className="h-3.5 w-3.5" />
          NN Editor
        </button>

        <Select
          value={styleId}
          onChange={setStyleId}
          title={style.description}
          options={STYLES.map((s) => ({ value: s.id, label: s.label }))}
        />

        {/* Palette is a plain select. The swatch strip that used to sit
            beside it never optically aligned with the pill controls — a row
            of squares reads as a different rhythm from a row of capsules, and
            the figure itself is the real preview anyway. */}
        <Select
          value={paletteId}
          onChange={setPaletteId}
          title={palette.description}
          options={PALETTES.map((p) => ({ value: p.id, label: p.label }))}
        />

        <Select
          value={surface.id}
          onChange={(v) => {
            setSurfaceTouched(true);
            setSurfaceId(v as SurfaceId);
          }}
          title="Figure background"
          options={Object.values(SURFACES).map((s) => ({
            value: s.id,
            label: s.label,
          }))}
        />

        {/* Only the flat figure has a caption to fill in. */}
        {style.flat && (
          <div className="flex items-center gap-1.5">
            <input
              value={figNumber}
              onChange={(e) => setFigNumber(e.target.value)}
              title="Figure number"
              aria-label="Figure number"
              className="h-8 w-12 rounded-full border border-border/60 bg-card/50 px-2.5 text-center font-sans text-[12px] text-foreground outline-none transition-colors focus:border-signal/60"
            />
            <input
              value={figLabel}
              onChange={(e) => setFigLabel(e.target.value)}
              placeholder={draft.name}
              title="Caption title — blank uses the model name"
              aria-label="Figure caption title"
              className="h-8 w-40 rounded-full border border-border/60 bg-card/50 px-3 font-sans text-[12px] text-foreground outline-none transition-colors placeholder:text-muted-foreground focus:border-signal/60"
            />
          </div>
        )}

        <SaveButtons save={download} />
      </div>

      {fullEditor && (
        <NNEditor
          initial={draft}
          onClose={() => setFullEditor(false)}
          onApply={setDraft}
        />
      )}

      {editing ? (
        <FigureEditor
          model={draft}
          onChange={setDraft}
          onReset={() => setDraft(detected)}
          palette={palette}
          surface={surface}
          style={style}
          svgRef={svgRef}
          uid={uid}
        />
      ) : (
        /* The surface colour lives on the CONTAINER, not just the <svg>.
           A figure narrower than the panel used to leave the sheet ending
           mid-panel with app background beside it, which read as a broken
           layout. Export is unaffected — `exportFigure` paints its own
           background rect into the serialised document. */
        <div
          ref={paneRef}
          className="w-full min-w-0 max-w-full overflow-x-auto rounded-2xl border border-border/60"
          style={{
            background: surface.bg === "transparent" ? undefined : surface.bg,
          }}
        >
          <FigureCanvas
            ref={svgRef}
            model={draft}
            palette={palette}
            surface={surface}
            style={style}
            uid={uid}
            figureNumber={figNumber}
            figureLabel={figLabel}
            fitWidth={paneWidth ? paneWidth - 2 : undefined}
          />
        </div>
      )}
    </div>
  );
}

const PILL =
  "flex h-8 items-center gap-1.5 rounded-full border border-border/60 bg-card/50 px-3 font-sans text-[12px] font-medium text-muted-foreground transition-all hover:border-signal/60 hover:text-signal active:scale-[0.97] disabled:opacity-50";

const DROPDOWN =
  "h-8 rounded-full border border-border/60 bg-card/50 pl-3 pr-6 font-sans text-[12px] text-muted-foreground outline-none transition-colors hover:border-signal/60 hover:text-signal focus:border-signal";

function SaveButtons({ save }: { save: (format: ExportFormat) => Promise<void> }) {
  const [busy, setBusy] = useState<ExportFormat | null>(null);

  const download = async (format: ExportFormat) => {
    setBusy(format);
    try {
      await save(format);
      toast.success(`Exported ${format.toUpperCase()}`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "Export failed");
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="flex items-center gap-1.5">
      {(["svg", "png"] as const).map((f) => (
        <button
          key={f}
          onClick={() => download(f)}
          disabled={busy !== null}
          title={
            f === "svg"
              ? "Vector — for LaTeX, Illustrator, print"
              : "Raster, about 300dpi"
          }
          className={PILL}
        >
          {busy === f ? (
            <Loader2 className="h-3 w-3 animate-spin" />
          ) : (
            <Download className="h-3 w-3" />
          )}
          {f.toUpperCase()}
        </button>
      ))}
    </div>
  );
}

function Select({
  value,
  onChange,
  options,
  title,
}: {
  value: string;
  onChange: (v: string) => void;
  options: Array<{ value: string; label: string }>;
  title?: string;
}) {
  return (
    <select
      value={value}
      title={title}
      onChange={(e) => onChange(e.target.value)}
      className={DROPDOWN}
    >
      {options.map((o) => (
        <option key={o.value} value={o.value}>
          {o.label}
        </option>
      ))}
    </select>
  );
}

// ── Models read in full ──────────────────────────────────────────────────
interface Drawn {
  record: NNRecord;
  scene: Scene;
}

/** The figures for the models that can be drawn in full, or null while they're being drawn. */
function useFigures(records: NNRecord[] | undefined): Drawn[] | null {
  const [drawn, setDrawn] = useState<{ from: NNRecord[]; figures: Drawn[] } | null>(null);

  useEffect(() => {
    if (!records?.length) return;
    let stale = false;
    Promise.all(
      records.map((record) =>
        figure(record).then(
          (scene) => ({ record, scene }),
          () => null, // it can't be drawn in full, so the older view shows it
        ),
      ),
    ).then((all) => {
      if (!stale) setDrawn({ from: records, figures: all.filter((d) => d !== null) });
    });
    return () => {
      stale = true;
    };
  }, [records]);

  if (!records?.length) return [];
  return drawn?.from === records ? drawn.figures : null;
}

/** A model's figure. `older` is the view's other diagram of the same class: much rougher, but it can be edited. */
function DrawnFigure({ drawn: { record, scene }, older }: { drawn: Drawn; older?: NNModel }) {
  const svgRef = useRef<SVGSVGElement>(null);
  const [editing, setEditing] = useState(false);
  const [sketch, setSketch] = useState<NNModel>();

  if (editing && older) {
    const back = (changed: NNModel) => {
      setSketch(changed);
      setEditing(false);
    };
    return <ModelFigure model={older} sketch={sketch} onBack={back} />;
  }

  const save = async (format: ExportFormat) => {
    if (!svgRef.current) return;
    await exportFigure(svgRef.current, format, {
      filename: figureSlug(`${record.name} ${record.configuration.label}`),
      scale: 4, // 7 inches at 288dpi
      background: null, // it draws its own paper
      unit: "pt",
      css: await figureFont(),
    });
  };

  return (
    <div className="w-full min-w-0 max-w-full">
      <div className="mb-2 flex w-full min-w-0 flex-wrap items-center gap-1.5 px-1">
        {older && (
          <button
            onClick={() => setEditing(true)}
            title="A rougher diagram of this model that you can change"
            className={PILL}
          >
            <Pencil className="h-3.5 w-3.5" />
            Editable sketch
          </button>
        )}
        <SaveButtons save={save} />
      </div>
      <div
        className="nn-figure w-full min-w-0 max-w-full rounded-2xl border border-border/60"
        style={{ "--shape": WIDTH / scene.height } as CSSProperties}
      >
        <NNSceneSvg ref={svgRef} scene={scene} />
      </div>
    </div>
  );
}

// ── Main export ──────────────────────────────────────────────────────────
interface NeuralNetworkVizProps {
  workbench?: boolean;
  models?: NNModel[];
  data?: any; // Fallback for VizContainer data passing
}

export function NeuralNetworkViz({ models, data, workbench }: NeuralNetworkVizProps) {
  // Support both direct models prop and data.models from viz pipeline
  const resolvedModels: NNModel[] = models || data?.models || [];
  const figures = useFigures(data?.records);
  /** The models picked so far, the last one showing. The others stay on the page with their edits. */
  const [picked, setPicked] = useState([0]);
  const [scratch, setScratch] = useState<NNModel | null>(null);

  if (figures === null) {
    return (
      <div role="status" className="flex h-full min-h-[400px] items-center justify-center gap-2 text-sm text-muted-foreground">
        <Loader2 className="h-4 w-4 animate-spin" />
        Drawing the model…
      </div>
    );
  }

  // The figures first, then the older view for every class without one.
  const fileOf = ({ record }: Drawn) => record.id.split("::")[0];
  const olderOf = (drawn: Drawn) =>
    resolvedModels.find((m) => m.name === drawn.record.name && m.file === fileOf(drawn));
  const covered = new Set(figures.map(olderOf));
  const entries = [
    ...figures.map((drawn) => ({
      label: drawn.scene.title,
      file: fileOf(drawn),
      view: <DrawnFigure drawn={drawn} older={olderOf(drawn)} />,
    })),
    ...resolvedModels
      .filter((model) => !covered.has(model))
      .map((model) => ({ label: model.name, file: model.file, view: <ModelFigure model={model} /> })),
  ];
  /** Many files can have a class called Block. */
  const shared = (label: string) => entries.filter((e) => e.label === label).length > 1;

  if (entries.length === 0) {
    // No detected model is not a dead end — the editor can build one from
    // scratch, which is half the point of shipping it.
    if (scratch) return <ModelFigure model={scratch} />;

    return (
      <div className="flex h-[400px] flex-col items-center justify-center p-8 text-center">
        <div className="mb-4 flex h-14 w-14 items-center justify-center border border-border">
          <Info size={24} className="text-muted-foreground" />
        </div>
        <h3 className="mb-2 font-sans text-[15px] font-semibold text-foreground">
          No neural networks detected
        </h3>
        <p className="mb-5 max-w-md font-sans text-[13px] text-muted-foreground">
          This repository doesn&apos;t contain recognizable model definitions
          (PyTorch nn.Module, Keras Sequential, TensorFlow). You can still draw
          an architecture by hand.
        </p>
        <button
          onClick={() => {
            const base = emptyModel("New architecture");
            const a = addLayer(base, "convolution");
            const b = addLayer(a.model, "activation");
            setScratch(b.model);
          }}
          className="flex h-8 items-center gap-2 border border-signal bg-signal/12 px-3 font-mono text-[11.5px] text-signal transition-colors hover:bg-signal/20"
        >
          <Plus className="h-3.5 w-3.5" />
          START A BLANK DIAGRAM
        </button>
      </div>
    );
  }

  if (workbench) {
    const activeIndex = Math.min(picked[picked.length - 1], entries.length - 1);
    return (
      <div className="wb-network">
        {entries.length > 1 && (
          <select aria-label="Neural network model" className={cn(DROPDOWN, "mb-2 ml-1")} value={activeIndex} onChange={event => setPicked([...picked, Number(event.target.value)])}>
            {entries.map(({ label, file }, index) => <option key={index} value={index}>{shared(label) ? `${label} · ${file}` : label}</option>)}
          </select>
        )}
        {entries.map(({ view }, index) =>
          index === activeIndex || picked.includes(index) ? (
            <div key={index} hidden={index !== activeIndex} className="wb-network-model">
              {view}
            </div>
          ) : null,
        )}
      </div>
    );
  }

  return (
    <div className="w-full space-y-10">
      {entries.map(({ label, view }, index) => (
        <div key={`${label}-${index}`}>{view}</div>
      ))}
    </div>
  );
}
