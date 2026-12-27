"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { MessagesSquare, FileText, ChartScatter, Route, Waypoints, Plus, LogOut, ChevronDown, ExternalLink, X } from "lucide-react";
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
    { key: "tour", label: "Tour", icon: Route },
    { key: "chat", label: "Chat", icon: MessagesSquare },
    { key: "report", label: "Report", icon: FileText },
    { key: "visualize", label: "Visualize", icon: ChartScatter },
  ];
  return (
    <>
      {open && <button className="wb-nav-backdrop" aria-label="Close navigation" onClick={onClose} />}
      <aside id="workbench-navigation" className={cn("wb-sidebar", open && "wb-sidebar-open", compact && "wb-sidebar-compact")} aria-label="Workbench navigation">
        <div className="wb-sidebar-content">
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
            <details><summary>{user?.user_metadata?.full_name || user?.email || "Account"}</summary><Link href="/dashboard">Dashboard</Link><button onClick={async () => { await signOut(); router.replace("/"); }}><LogOut size={15}/> Sign out</button></details>
          </footer>
        </div>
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
