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
import { useParams, usePathname, useRouter, useSearchParams } from "next/navigation";
import { useRef, useState, useSyncExternalStore, type MouseEvent } from "react";
import { flushSync } from "react-dom";
import { Menu } from "lucide-react";
import { WorkbenchTheme } from "@/components/ui/theme-provider";

const themeKey = "codekavi.workbench.theme";
function subscribeTheme(update: () => void) {
  window.addEventListener("storage", update);
  window.addEventListener(themeKey, update);
  return () => {
    window.removeEventListener("storage", update);
    window.removeEventListener(themeKey, update);
  };
}
const readDark = () => localStorage.getItem(themeKey) === "dark";
const defaultDark = () => false;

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
  const dark = useSyncExternalStore(subscribeTheme, readDark, defaultDark);
  const pathname = usePathname();
  const isGraph = pathname.endsWith("/graph");
  const isTour = pathname.endsWith("/tour");
  const chart = useSearchParams().get("type");
  const isMindmap = pathname.endsWith("/visualize") && chart === "mindmap";
  const isArchitecture = pathname.endsWith("/visualize") && chart === "architecture";
  const router = useRouter();
  const wipe = useRef<Animation>(null);

  function toggleTheme(event: MouseEvent<HTMLButtonElement>) {
    const toggle = () => {
      localStorage.setItem(themeKey, readDark() ? "paper" : "dark");
      window.dispatchEvent(new Event(themeKey));
    };
    if (!document.startViewTransition || window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
      toggle();
      return;
    }
    const bounds = event.currentTarget.getBoundingClientRect();
    const x = bounds.x + bounds.width / 2;
    const y = bounds.y + bounds.height / 2;
    const radius = Math.hypot(
      Math.max(x, window.innerWidth - x),
      Math.max(y, window.innerHeight - y),
    );

    // Chromium crashes the tab if a new transition starts while this still animates the old one's snapshot.
    wipe.current?.cancel();
    const transition = document.startViewTransition({
      update: () => flushSync(toggle),
      types: ["workbench-theme"],
    });
    void transition.ready.then(() => {
      wipe.current = document.documentElement.animate(
        { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
        { duration: 750, easing: "cubic-bezier(.25, .8, .35, 1)", pseudoElement: "::view-transition-new(root)" },
      );
    }, () => {
      // The theme still updates if the browser skips the transition.
    });
  }

  return (
    <div className="workbench flex h-dvh w-full overflow-hidden" data-workbench-theme={isGraph ? undefined : dark ? "dark" : "paper"}>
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
          themeSwitch={isGraph ? undefined : { view: "workbench", dark, toggle: toggleTheme }}
        /></div>

        <div className="relative flex min-h-0 flex-1">
          <main
            key={pathname}
            data-tour-theme={isTour ? (dark ? "dark" : "paper") : undefined}
            data-architecture-theme={isArchitecture ? (dark ? "dark" : "paper") : undefined}
            data-mindmap-theme={isMindmap ? (dark ? "dark" : "light") : undefined}
            className={`wb-tab-content flex min-w-0 flex-1 flex-col ${pathname.endsWith("/visualize") ? "wb-visual-main" : "wb-surface wb-view-main"}`}
          >
            <WorkbenchTheme value={isGraph ? undefined : dark ? "dark" : "light"}>{children}</WorkbenchTheme>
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
