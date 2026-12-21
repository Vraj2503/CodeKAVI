"use client";

import { useState, useCallback } from "react";
import { motion, AnimatePresence } from "framer-motion";
import { Telescope, CheckCircle, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { useSSE } from "@/hooks/useSSE";
import { ProgressTracker } from "./ProgressTracker";
import { SectionSkeleton } from "./SectionSkeleton";
import { SectionRenderer, type SectionData } from "./SectionRenderer";
import { CreateReportModal } from "./CreateReportModal";

const API_BASE = "/api";

const sectionOrder = [
  "overview",
  "architecture",
  "components",
  "data_flow",
  "patterns",
  "mindmap",
] as const;

// ── Main ReportView ──

interface ReportViewProps {
  repoId: string;
  repoName?: string;
  needsReanalysis?: boolean;
  onReanalyze?: () => void;
}

interface StatsData {
  total_files: number;
  languages: Record<string, number>;
  selected_files: number;
  entry_points: string[];
}

export function ReportView({
  repoId,
  repoName,
  needsReanalysis,
  onReanalyze,
}: ReportViewProps) {
  const [, setStats] = useState<StatsData | null>(null);
  const [sections, setSections] = useState<Map<string, SectionData>>(new Map());
  const [completedSections, setCompletedSections] = useState<string[]>([]);
  const [isComplete, setIsComplete] = useState(false);
  const [hasStarted, setHasStarted] = useState(false);
  const [isModalOpen, setIsModalOpen] = useState(false);

  const { startStream, stop, isStreaming, progress, phase, message } = useSSE({
    onStats: (data) => setStats(data as StatsData),
    onTree: (data) => console.log("[Report tree]", data),
    onSection: (data) => {
      const sectionData = data as SectionData;
      setSections((prev) => new Map(prev).set(sectionData.name, sectionData));
      setCompletedSections((prev) => [...prev, sectionData.name]);
    },
    onDone: () => setIsComplete(true),
    onError: (data) => toast.error(data.message || "Stream error"),
    onWarning: (data) => console.warn("[Report warning]", data),
  });

  const handleGenerate = useCallback(
    (prompt: string, useTour: boolean = false) => {
      // Close the modal
      setIsModalOpen(false);

      // Reset state
      setStats(null);
      setSections(new Map());
      setCompletedSections([]);
      setIsComplete(false);
      setHasStarted(true);

      const streamUrl = `${API_BASE}/explain/${repoId}/stream`;
      startStream(streamUrl, {
        depth: "detailed",
        use_tour: useTour,
        ...(prompt ? { prompt } : {}),
      });
    },
    [repoId, startStream],
  );

  // Let the user manually generate instead of auto-starting

  const openModal = useCallback(() => {
    setIsModalOpen(true);
  }, []);

  const closeModal = useCallback(() => {
    setIsModalOpen(false);
  }, []);

  return (
    <div className="wb-report flex flex-col h-full overflow-y-auto">
      {/* Sticky header */}
      <div className="sticky top-0 z-10 bg-card px-6 py-4">
        <div className="flex items-center justify-between mb-3">
          <div>
            <h1 className="text-3xl font-semibold text-foreground">
              Repository report
            </h1>
            {repoName && (
              <p className="text-sm text-muted-foreground">{repoName}</p>
            )}
          </div>

          {/* Generate / Stop / Regenerate button */}
          {hasStarted && !isStreaming && !isComplete && (
            <button
              onClick={openModal}
              className="bg-foreground hover:bg-foreground/90 text-background rounded-full px-5 py-2.5 font-medium transition-colors flex items-center gap-2"
            >
              <Telescope size={16} /> Generate report
            </button>
          )}
          {isStreaming && (
            <button
              onClick={stop}
              className="bg-destructive hover:bg-destructive/90 text-destructive-foreground rounded-full px-5 py-2.5 font-medium transition-colors"
            >
              Stop generation
            </button>
          )}
          {isComplete && !isStreaming && (
            <button
              onClick={openModal}
              className="bg-foreground hover:bg-foreground/90 text-background rounded-full px-5 py-2.5 font-medium transition-colors flex items-center gap-2"
            >
              <Telescope size={16} /> Report options
            </button>
          )}
        </div>

        {completedSections.length > 0 && (
          <nav className="wb-report-nav" aria-label="Report sections">
            {completedSections.map(name => (
              <button key={name} className="wb-capsule" onClick={() => document.getElementById(`report-${name}`)?.scrollIntoView({ block: "start" })}>
                {name.replaceAll("_", " ")}
              </button>
            ))}
          </nav>
        )}
        {/* Progress (only while streaming) */}
        {isStreaming && (
          <ProgressTracker
            phase={phase}
            progress={progress}
            message={message}
            completedCount={completedSections.length}
            totalCount={8}
          />
        )}
      </div>

      {/* Empty state when not started */}
      {!hasStarted && !isStreaming && needsReanalysis && (
        <div className="flex-1 flex flex-col items-center justify-center text-center px-6 py-20">
          <h2 className="text-2xl font-semibold text-foreground mb-2">
            Analysis expired
          </h2>
          <p className="text-muted-foreground max-w-md mb-6">
            The cached analysis for this repository has expired. Please
            re-analyze the repository before generating a report.
          </p>
          {onReanalyze && (
            <button
              onClick={onReanalyze}
              className="flex items-center gap-2 px-6 py-3 rounded-full text-sm font-semibold bg-foreground text-background hover:bg-foreground/90 active:scale-[0.98] transition-colors"
            >
              <RefreshCw size={16} />
              Re-analyze repository
            </button>
          )}
        </div>
      )}

      {!hasStarted && !isStreaming && !needsReanalysis && (
        <div className="flex-1 flex flex-col items-center justify-center text-center px-6 py-20">
          <h2 className="text-2xl font-semibold text-foreground mb-2">
            Ready to Generate report
          </h2>
          <p className="text-muted-foreground max-w-md mb-8">
            Generate an explanation of how this repository fits together.
          </p>
          <button
            onClick={openModal}
            className="flex items-center gap-2 px-6 py-3 rounded-full text-sm font-semibold bg-primary text-primary-foreground hover:bg-primary/90 active:scale-[0.98] transition-colors"
          >
            <Telescope size={16} />
            Generate report
          </button>
        </div>
      )}

      {/* Sections */}
      <div className="mx-auto w-full max-w-[960px] px-6 pb-20 space-y-4">
        {sectionOrder.map((name) => {
          const section = sections.get(name);
          const isCompleted = completedSections.includes(name);

          if (!isCompleted && !isStreaming) return null;

          return (
            <motion.div
              key={name}
              id={`report-${name}`}
              initial={{ opacity: 0 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.4, ease: "easeOut" }}
            >
              {isCompleted && section ? (
                <SectionRenderer section={section} />
              ) : (
                <SectionSkeleton name={name} />
              )}
            </motion.div>
          );
        })}

        {/* Dynamic / Fallback Sections (ordered by completion) */}
        {completedSections
          .filter((name) => !(sectionOrder as readonly string[]).includes(name))
          .map((name) => {
            const section = sections.get(name);
            if (!section) return null;
            return (
              <motion.div
                key={name}
                id={`report-${name}`}
                initial={{ opacity: 0, y: 20 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: 0.4, ease: "easeOut" }}
              >
                <SectionRenderer section={section} />
              </motion.div>
            );
          })}
      </div>

      {/* Completion toast */}
      <AnimatePresence>
        {isComplete && (
          <motion.div
            initial={{ opacity: 0, y: 50 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 50 }}
            className="fixed bottom-6 right-6 bg-foreground text-background px-4 py-3 rounded-lg shadow-2xl flex items-center gap-2 z-50"
          >
            <CheckCircle size={18} />
            Report Complete — {completedSections.length} sections
          </motion.div>
        )}
      </AnimatePresence>

      {/* Create Report Modal */}
      <CreateReportModal
        isOpen={isModalOpen}
        onClose={closeModal}
        onGenerate={handleGenerate}
        isStreaming={isStreaming}
      />
    </div>
  );
}
