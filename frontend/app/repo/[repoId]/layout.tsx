"use client";

/**
 * The workspace shell: rail (where am I) · bar (what am I looking at) ·
 * canvas (the work) · inspector (what it's made of).
 *
 * The old shell floated three translucent cards with 2xl shadows on a padded
 * background, which spent ~90px of every axis on gaps and rounded corners and
 * made a dependency graph feel like a widget. Everything is flush now and
 * separated by hairlines, so the canvas gets the whole viewport it needs.
 */

import { RepoProvider, useRepo } from "@/components/RepoProvider";
import { AppRail } from "@/components/shell/AppRail";
import { TopBar } from "@/components/shell/TopBar";
import { Inspector } from "@/components/shell/Inspector";
import { useParams, usePathname, useRouter } from "next/navigation";
import { useState } from "react";
import { Menu } from "lucide-react";

function RepoLayoutInner({ children }: { children: React.ReactNode }) {
  const {
    repoData,
    isAnalyzing,
    error,
    handleAnalyze,
    sidebarCollapsed,
    setSidebarCollapsed,
  } = useRepo();
  const params = useParams();
  const repoId = params.repoId as string;

  const inspectorOpen = !sidebarCollapsed;
  const [navOpen, setNavOpen] = useState(false);
  const [compact, setCompact] = useState(false);
  const pathname = usePathname();
  const router = useRouter();

  return (
    <div className="workbench flex h-dvh w-full overflow-hidden">
      <AppRail repoId={repoId} open={navOpen} compact={compact} onClose={() => setNavOpen(false)} onDetails={() => setSidebarCollapsed(false)} />

      <div className="flex min-w-0 flex-1 flex-col">
        <div className="wb-top">
          <button className="wb-desktop-collapse wb-nav-toggle" aria-label={compact ? "Expand navigation" : "Collapse navigation"} aria-controls="workbench-navigation" aria-expanded={!compact} onClick={() => setCompact(value => !value)}>
            <Menu size={18} aria-hidden="true" />
          </button>
          <button className="wb-mobile-menu wb-nav-toggle" aria-label={navOpen ? "Close navigation" : "Open navigation"} aria-controls="workbench-navigation" aria-expanded={navOpen} onClick={() => setNavOpen(value => !value)}>
            <Menu size={19} aria-hidden="true" />
          </button>
          <TopBar
          repoData={repoData}
          inspectorOpen={inspectorOpen}
          onToggleInspector={() => setSidebarCollapsed(inspectorOpen)}
        /></div>

        <div className="relative flex min-h-0 flex-1">
          <main key={pathname} className={`wb-tab-content flex min-w-0 flex-1 flex-col ${pathname.endsWith("/visualize") ? "wb-visual-main" : "wb-surface wb-view-main"}`}>
            {children}
          </main>

          <Inspector
            open={inspectorOpen}
            repoData={repoData}
            isAnalyzing={isAnalyzing}
            onAnalyze={async (url) => { const data = await handleAnalyze(url); if (data) router.push(`/repo/${data.repo_id}/graph`); }}
            onClose={() => setSidebarCollapsed(true)}
            error={error}
          />
        </div>
      </div>
    </div>
  );
}

export default function RepoLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const params = useParams();
  const repoId = params.repoId as string;

  return (
    <RepoProvider key={repoId} repoId={repoId}>
      <RepoLayoutInner>{children}</RepoLayoutInner>
    </RepoProvider>
  );
}
