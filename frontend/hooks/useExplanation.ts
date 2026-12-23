/* eslint-disable @typescript-eslint/no-explicit-any */
"use client";

import { useState, useCallback, useRef } from "react";
import { visualizationKey } from "./useVisualization";
import { fetchVisualizationExplanation, type VizFileFilter, type VizType } from "@/lib/api";

export type ExplainStatus = "idle" | "loading" | "success" | "error";

export interface ExplainState {
  status: ExplainStatus;
  explanation: string | null;
  tokensUsed: number;
  error: string | null;
}

const INITIAL_STATE: ExplainState = {
  status: "idle",
  explanation: null,
  tokensUsed: 0,
  error: null,
};

/**
 * Hook for on-demand visualization explanation (LLM call).
 * Completely separate from visualization data generation.
 */
export function useExplanation(repoId: string, files?: VizFileFilter) {
  const [cache, setCache] = useState<Map<string, ExplainState>>(new Map());
  const cacheRef = useRef(cache);
  cacheRef.current = cache;

  const explain = useCallback(
    async (vizType: VizType, forceRefresh = false) => {
      const key = visualizationKey(repoId, vizType, files);
      const existing = cacheRef.current.get(key);
      if (!forceRefresh && existing?.status === "success") return;

      setCache((prev) => {
        const next = new Map(prev);
        next.set(key, { ...INITIAL_STATE, status: "loading" });
        return next;
      });

      try {
        // T35: the backend keeps one answer per view; forcing asks it for a new one.
        const data = await fetchVisualizationExplanation(repoId, vizType, forceRefresh, files);

        setCache((prev) => {
          const next = new Map(prev);
          next.set(key, {
            status: "success",
            explanation: data.explanation,
            tokensUsed: data.tokens_used,
            error: null,
          });
          return next;
        });
      } catch (err: unknown) {
        setCache((prev) => {
          const next = new Map(prev);
          next.set(key, {
            status: "error",
            explanation: null,
            tokensUsed: 0,
            error: (err as any).message || "Failed to generate explanation",
          });
          return next;
        });
      }
    },
    [repoId, files]
  );

  const getExplanation = useCallback(
    (vizType: VizType): ExplainState => {
      return cache.get(visualizationKey(repoId, vizType, files)) ?? INITIAL_STATE;
    },
    [cache, repoId, files]
  );

  return { explain, getExplanation };
}
