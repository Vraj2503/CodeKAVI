"use client";

import { useEffect, useMemo, useState } from "react";
import { useSearchParams } from "next/navigation";
import {
  Layers,
  ArrowRightLeft,
  Brain,
  BrainCircuit,
  Network,
  Radar,
} from "lucide-react";
import { useVisualization } from "@/hooks/useVisualization";
import { useExplanation } from "@/hooks/useExplanation";
import { FocusedVisualization } from "./FocusedVisualization";
import { FILE_FILTER_VIEWS, type VizType } from "@/lib/api";

interface VisualizationPanelProps {
  repoId: string;
}

export type VizConfigItem = {
  type: VizType;
  label: string;
  description: string;
  icon: unknown;
};

export const VIZ_CONFIG: VizConfigItem[] = [
  {
    type: "concentric_radar",
    label: "Complexity Radar",
    description:
      "Concentric architectural tiers with dependency arcs and McCabe complexity hull.",
    icon: Radar,
  },
  {
    type: "architecture",
    label: "Architecture Graph",
    description:
      "Module-level architecture showing how directories depend on each other.",
    icon: Layers,
  },
  {
    type: "dataflow",
    label: "Data Flow Diagram",
    description: "Trace data flow from entry points through the system layers.",
    icon: ArrowRightLeft,
  },
  {
    type: "mindmap",
    label: "Mind Map",
    description:
      "Navigable mind map of the analyzed codebase — semantic categories, progressive reveal, and pan/zoom canvas.",
    icon: Brain,
  },
  {
    type: "neural_network",
    label: "Neural Network",
    description:
      "PlotNeuralNet-style 3D model architecture visualization for detected ML models.",
    icon: Network,
  },
  {
    type: "knowledge",
    label: "Knowledge Graph",
    description:
      "Drill from file groups into symbols and their call relationships.",
    icon: BrainCircuit,
  },
];

/**
 * The one endpoint that spends tokens.
 *
 * `/visualize/dataflow` runs an LLM enrichment pass on a cache miss
 * (`backend/codekavi/routes/visualize.py:412-461`). Every other viz endpoint
 * is a parse — dependencies, complexity, architecture and nn are plain GETs,
 * and mindmap is a POST we always send with `use_llm: false`. So this is the
 * only chart that may not render itself uninvited.
 */
const TOKEN_COST: ReadonlySet<VizType> = new Set<VizType>(["dataflow"]);

export function VisualizationPanel({ repoId }: VisualizationPanelProps) {
  const searchParams = useSearchParams();
  const activeViz = (searchParams.get("type") as VizType) || "concentric_radar";

  const { generate, getState } = useVisualization(repoId);

  // T31: tests and docs are hidden until asked for, the same in every view.
  const [showTestsAndDocs, setShowTestsAndDocs] = useState(false);
  const files = useMemo(
    () =>
      FILE_FILTER_VIEWS.has(activeViz)
        ? { includeTests: showTestsAndDocs, includeDocs: showTestsAndDocs }
        : undefined,
    [activeViz, showTestsAndDocs],
  );
  const { explain, getExplanation } = useExplanation(repoId);

  // Controls the sliding AI Explanation right panel
  const [insightsChart, setInsightsChart] = useState<VizType | null>(null);
  const isExplanationOpen = insightsChart === activeViz;

  const activeConfig =
    VIZ_CONFIG.find((c) => c.type === activeViz) || VIZ_CONFIG[0];
  const activeState = getState(activeViz, files);
  const activeExplanationState = getExplanation(activeViz);
  const costsTokens = TOKEN_COST.has(activeViz);

  // T13: render free charts on arrival. `generate` is a no-op on a cached
  // success and on an in-flight request, so switching tabs back and forth
  // costs nothing, and a failed one stays failed until the user retries
  // rather than looping the request forever.
  useEffect(() => {
    if (costsTokens) return;
    generate(activeViz, false, files);
  }, [activeViz, costsTokens, generate, files]);

  return (
    <div className="flex h-full w-full bg-background">
      {/* Main Content Area */}
      <div className="flex-1 flex relative min-w-0">
        <FocusedVisualization
          key={activeViz}
          type={activeViz}
          repoId={repoId}
          config={activeConfig}
          state={activeState}
          explanationState={activeExplanationState}
          costsTokens={costsTokens}
          onGenerate={() => generate(activeViz, false, files)}
          onRefresh={() => generate(activeViz, true, files)}
          filesToggle={
            files
              ? {
                  shown: showTestsAndDocs,
                  onToggle: () => setShowTestsAndDocs((shown) => !shown),
                }
              : undefined
          }
          onExplain={() => {
            setInsightsChart(activeViz);
            explain(activeViz);
          }}
          onRegenerateExplanation={() => explain(activeViz, true)}
          isExplanationOpen={isExplanationOpen}
          toggleExplanation={() => setInsightsChart(isExplanationOpen ? null : activeViz)}
        />
      </div>
    </div>
  );
}
