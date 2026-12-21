"use client";

import Link from "next/link";
<<<<<<< HEAD
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { MessagesSquare, FileText, ChartScatter, Waypoints, Plus, LogOut, ChevronDown, ExternalLink, X } from "lucide-react";
=======
import { usePathname, useRouter } from "next/navigation";
import {
  MessagesSquare,
  FileText,
  ChartScatter,
  Waypoints,
  Footprints,
  Plus,
  LogOut,
} from "lucide-react";
import { cn } from "@/lib/utils";
>>>>>>> de2413d44c88c2babfb85e20c381c93bb4af7611
import { useAuth } from "@/lib/auth-context";
import { useRepo } from "@/components/RepoProvider";
import { BrandMark } from "@/components/dashboard/Brand";
import { VIZ_CONFIG } from "@/components/visualize/VisualizationPanel";
import { cn } from "@/lib/utils";
import { useRef, useState } from "react";

export function AppRail({ repoId, open, onClose, onDetails, compact }: { repoId: string; open: boolean; onClose: () => void; onDetails: () => void; compact: boolean }) {
  const pathname = usePathname();
  const params = useSearchParams();
  const router = useRouter();
  const { user, signOut } = useAuth();
  const { repoData, isAnalyzing, handleAnalyze, error } = useRepo();
  const analysisDialog = useRef<HTMLDialogElement>(null);
  const [repoUrl, setRepoUrl] = useState("");
  const active = pathname.split("/").pop();
  const chart = active === "visualize" ? params.get("type") || "concentric_radar" : null;
  const views = [
    { key: "graph", label: "Graph", icon: Waypoints },
    { key: "chat", label: "Chat", icon: MessagesSquare },
    { key: "report", label: "Report", icon: FileText },
    { key: "visualize", label: "Visualize", icon: ChartScatter },
<<<<<<< HEAD
  ];
=======
    { key: "graph", label: "Graph", icon: Waypoints },
    { key: "tour", label: "Tour", icon: Footprints },
  ] as const;

  const activeIndex = Math.max(
    0,
    views.findIndex((v) => pathname.includes(`/${v.key}`)),
  );

  const handleSignOut = async () => {
    await signOut();
    router.replace("/login");
  };

>>>>>>> de2413d44c88c2babfb85e20c381c93bb4af7611
  return (
    <>
      {open && <button className="wb-nav-backdrop" aria-label="Close navigation" onClick={onClose} />}
      <aside id="workbench-navigation" className={cn("wb-sidebar", open && "wb-sidebar-open", compact && "wb-sidebar-compact")} aria-label="Workbench navigation">
        <div className="wb-brand-row">
          <Link href="/dashboard" className="wb-brand"><BrandMark size={29} /><div>CodeKAVI<small>Workbench</small></div></Link>
        </div>
        <div className="wb-repo">
          <small>Repository</small>
          <button onClick={() => { onClose(); onDetails(); }} className="wb-repo-name" title={repoData?.repo_name}>{repoData?.repo_name || "Repository"} <ChevronDown size={15}/></button>
          <div className="wb-mono truncate">{repoData?.owner || "Loading…"}{repoData ? " / " + repoData.total_files + " files" : ""}</div>
          {repoData?.github_url && <a className="wb-repo-source" href={repoData.github_url} target="_blank" rel="noreferrer">View on GitHub <ExternalLink size={12}/></a>}
        </div>
        <nav className="wb-nav" aria-label="Views">
          {views.map(v => <div key={v.key}>
            <div className={cn("wb-nav-row", active === v.key && "wb-nav-active")}>
              <Link href={`/repo/${repoId}/${v.key}`} aria-current={active === v.key ? "page" : undefined} onClick={onClose}><v.icon size={18}/>{v.label}</Link>
            </div>
            {v.key === "visualize" && <div className="wb-chart-links">{VIZ_CONFIG.map(c => {
              const Icon = c.icon as typeof ChartScatter;
              return <Link key={c.type} href={`/repo/${repoId}/visualize?type=${c.type}`} aria-current={chart === c.type ? "page" : undefined} className={cn(chart === c.type && "wb-chart-active")} onClick={onClose}><Icon size={16}/>{c.label}</Link>;
            })}</div>}
          </div>)}
        </nav>
        <footer className="wb-sidebar-foot">
          <button className="wb-new" onClick={() => analysisDialog.current?.showModal()}><Plus size={16}/> Analyze another</button>
          <details><summary>{user?.user_metadata?.full_name || user?.email || "Account"}</summary><Link href="/dashboard">Dashboard</Link><Link href="/settings">Account settings</Link><button onClick={async () => { await signOut(); router.replace("/login"); }}><LogOut size={15}/> Sign out</button></details>
        </footer>
      </aside>
      <dialog ref={analysisDialog} className="wb-analysis-dialog">
        <form onSubmit={async event => { event.preventDefault(); if (!repoUrl.trim() || isAnalyzing) return; const data = await handleAnalyze(repoUrl.trim()); if (data) { analysisDialog.current?.close(); onClose(); router.push(`/repo/${data.repo_id}/graph`); } }}>
          <div className="flex items-center justify-between gap-4"><h2>Analyze another repository</h2><button className="wb-capsule" type="button" aria-label="Close" onClick={() => analysisDialog.current?.close()}><X size={18}/></button></div>
          <label htmlFor="wb-repo-url">Repository URL</label><input id="wb-repo-url" value={repoUrl} onChange={e => setRepoUrl(e.target.value)} placeholder="github.com/user/repo" required />
          {error && <p role="alert">{error}</p>}
          <button className="wb-capsule wb-submit" disabled={!repoUrl.trim() || isAnalyzing}>{isAnalyzing ? "Analyzing…" : "Analyze repository"}</button>
        </form>
      </dialog>
    </>
  );
}
export function Mark({ className }: { className?: string }) {
  /*
   * ᚱ — Raidō, the rune for "journey".
   *
   * Drawn as a path rather than set as the character: the glyph has to hold
   * at 18px in a rail, and no shipped font renders Elder Futhark with stroke
   * weights that match the UI. Drawing it also lets the descending leg carry
   * the signal colour, so the mark states the product's one idea — a path
   * traced through unfamiliar ground — instead of being a decorative letter.
   */
  return (
    <svg
      viewBox="0 0 20 20"
      fill="none"
      aria-hidden
      className={cn("h-[18px] w-[18px] text-foreground", className)}
    >
      {/* Stave */}
      <path
        d="M5.5 3.4v13.2"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
      />
      {/* Bow */}
      <path
        d="M5.5 3.4h5.2a3.3 3.3 0 0 1 0 6.6H5.5"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      {/* Leg — the path travelled */}
      <path
        d="m9.1 10 5.4 6.6"
        stroke="hsl(var(--signal))"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </svg>
  );
}
