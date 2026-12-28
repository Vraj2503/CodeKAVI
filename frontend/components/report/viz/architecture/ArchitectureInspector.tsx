import { useMemo } from "react";
import { ArchitectureNodeData, ArchitectureDiagnostics } from "./types";
import { ScrollArea } from "@/components/ui/ScrollArea";
import { KindIcon } from "./ArchitectureNode";
import { Network, FileCode } from "lucide-react";
import { getRichResponsibility } from "./responsibilities";

interface ArchitectureInspectorProps {
  node: ArchitectureNodeData | null;
  diagnostics?: ArchitectureDiagnostics | null;
}

export function ArchitectureInspector({ node, diagnostics }: ArchitectureInspectorProps) {
  const responsibilities = useMemo(() => {
    if (!node) return [];
    return getRichResponsibility(node);
  }, [node]);

  const isEnriched = useMemo(() => {
    if (diagnostics?.is_llm_enriched) return true;
    return responsibilities.some(
      (s) =>
        s.startsWith("Business problem solved:") ||
        s.startsWith("Key project workflows:"),
    );
  }, [diagnostics, responsibilities]);

  if (!node) {
    return (
      <div className="h-full flex items-center justify-center text-muted-foreground p-6 text-center">
        <div className="flex flex-col items-center gap-3">
          <Network className="w-8 h-8 opacity-20" />
          <p className="text-sm">Select a component<br/>to inspect responsibilities</p>
        </div>
      </div>
    );
  }

  return (
    <div className="arch-role flex h-full flex-col text-foreground" data-kind={node.kind}>
      <header className="border-b border-border p-5 pr-16">
        <div className="flex items-center gap-3">
          <span className="arch-role-mark rounded-lg p-2"><KindIcon kind={node.kind} /></span>
          <div className="min-w-0">
            <h3 className="break-words text-lg font-semibold leading-tight">{node.label}</h3>
            <p className="mt-1 text-xs capitalize text-muted-foreground">{node.kind}</p>
          </div>
        </div>
      </header>
      <ScrollArea className="min-h-0 flex-1">
        <div className="space-y-6 p-5">
          <section className="space-y-3">
            <h4 className="font-semibold">Responsibilities</h4>
            <p className="text-xs text-muted-foreground">
              {isEnriched ? `AI enriched${diagnostics?.model_name ? ` · ${diagnostics.model_name}` : ""}` :
                `Static analysis${diagnostics?.fallback_reason ? ` · ${diagnostics.fallback_reason}` : ""}`}
            </p>
            <div className="space-y-3">
              {responsibilities.map((sentence, i) => {
                const colonIndex = sentence.indexOf(": ");
                const hasLabel = colonIndex > 0 && colonIndex < 35;
                const label = hasLabel ? sentence.slice(0, colonIndex) : null;
                const body = hasLabel ? sentence.slice(colonIndex + 2) : sentence;

                return (
                  <div key={i} className="flex items-start gap-2.5 text-xs sm:text-sm leading-relaxed">
                    <span className="w-1.5 h-1.5 rounded-full bg-primary/70 mt-1.5 shrink-0" />
                    <div>
                      {label && (
                        <span className="font-semibold text-foreground mr-1.5">
                          {label}:
                        </span>
                      )}
                      <span className="text-muted-foreground">{body}</span>
                    </div>
                  </div>
                );
              })}
            </div>
          </section>

          {/* Technologies */}
          {node.technologies && node.technologies.length > 0 && (
            <section className="space-y-3">
              <h4 className="font-semibold">Technologies</h4>
              <div className="space-y-2">
                {node.technologies.map((tech, i) => (
                  <div key={i} className="flex flex-col gap-1 text-sm bg-muted/50 p-2.5 rounded-lg border border-border/50">
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-foreground">{tech.vendor} {tech.product}</span>
                      {tech.model && <span className="text-xs bg-secondary px-1.5 py-0.5 rounded text-secondary-foreground">{tech.model}</span>}
                    </div>
                    {tech.purpose && <span className="text-xs text-muted-foreground">{tech.purpose}</span>}
                  </div>
                ))}
              </div>
            </section>
          )}



          {/* Evidence */}
          {node.evidence && node.evidence.length > 0 && (
            <section className="space-y-3">
              <h4 className="flex items-center gap-2 font-semibold">
                Source evidence
              </h4>
              <div className="space-y-2">
                {node.evidence.map((ev, i) => (
                  <div key={i} className="text-sm space-y-1.5 p-2 rounded-md hover:bg-muted/30 transition-colors">
                    <div className="flex items-center gap-2 font-mono text-xs text-primary">
                      <FileCode className="w-3.5 h-3.5 shrink-0" />
                      <span className="min-w-0 break-all" title={ev.path}>{ev.path}</span>
                    </div>
                    <p className="text-xs text-muted-foreground pl-5">{ev.reason}</p>
                  </div>
                ))}
              </div>
            </section>
          )}

        </div>
      </ScrollArea>
    </div>
  );
}
