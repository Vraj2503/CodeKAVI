"use client";

import { useRouter } from "next/navigation";
import { ReportView } from "@/components/report/ReportView";
import { useRepo } from "@/components/RepoProvider";
import { RepoStatePanel } from "@/components/RepoStatePanel";

export default function ReportPage() {
  const router = useRouter();
  const { repoData, needsReanalysis, handleAnalyze } = useRepo();

  // No data yet, or none coming — RepoStatePanel decides which and says so.
  if (!repoData) return <RepoStatePanel />;

  return (
    <ReportView
      repoId={repoData.repo_id}
      repoName={`${repoData.owner}/${repoData.repo_name}`}
      needsReanalysis={needsReanalysis}
      onReanalyze={async () => {
        const data = await handleAnalyze(repoData.github_url);
        if (data) router.replace(`/repo/${data.repo_id}/report`);
      }}
    />
  );
}
