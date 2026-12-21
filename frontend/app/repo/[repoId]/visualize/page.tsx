"use client";

import { redirect, useParams, useSearchParams } from "next/navigation";
import { VisualizationPanel } from "@/components/visualize/VisualizationPanel";
import { useRepo } from "@/components/RepoProvider";
import { RepoStatePanel } from "@/components/RepoStatePanel";

export default function VisualizePage() {
  const { repoData } = useRepo();
  const { repoId } = useParams<{ repoId: string }>();
  const searchParams = useSearchParams();

  // The Data Flow view became the Tour: an old `?type=dataflow` link lands there.
  if (searchParams.get("type") === "dataflow") redirect(`/repo/${encodeURIComponent(repoId)}/tour`);

  // No data yet, or none coming — RepoStatePanel decides which and says so.
  if (!repoData) return <RepoStatePanel />;

  return (
    <VisualizationPanel
      repoId={repoData.repo_id}
    />
  );
}
