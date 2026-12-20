/**
 * Scene specs from the tour model (pure): the system map, and one stage's files.
 * Ported from the mockup's `systemSpec()` and `stageSpec()`.
 */
import { clamp } from "./geometry";
import type { SceneEdge, SceneNode, SceneSpec, StageData, StagesData, SystemData } from "./types";

const base = (p: string): string => p.split("/").pop() || p;
/** Own keys only: ids and extensions come from the repo, and `stages["constructor"]` is not a stage. */
const own = (o: object, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
const stageOf = (stages: StagesData, id: string): StageData | undefined => (own(stages, id) ? stages[id] : undefined);

/**
 * Height of a stage block in px from its file count: 5 px a file, as in the mockup, for the first
 * twelve; 2 px a file after that, capped at 60 files. Still taller-means-more, without a
 * 1,000-file stage drawing a tower off the canvas.
 */
export function stageBlockHeight(files: number): number {
  const n = Math.max(0, files);
  return 36 + 5 * Math.min(n, 12) + 2 * clamp(n - 12, 0, 48);
}

/** Height of a file block in px from its line count (saturates at ~1,900 lines). */
export function fileBlockHeight(lines: number | null | undefined): number {
  return 24 + clamp((lines || 100) / 26, 0, 72);
}

const LANG: Record<string, string> = {
  py: "PY",
  ts: "TS",
  tsx: "TS",
  mts: "TS",
  cts: "TS",
  js: "JS",
  jsx: "JS",
  mjs: "JS",
  cjs: "JS",
  go: "GO",
  rs: "RS",
  java: "JAVA",
  kt: "KT",
  rb: "RB",
  php: "PHP",
  cs: "C#",
  c: "C",
  h: "C",
  cpp: "C++",
  cc: "C++",
  hpp: "C++",
  swift: "SWIFT",
  vue: "VUE",
  svelte: "SVELTE",
};

/** The language tag drawn on a file block's top face, or "" when unknown. */
export function langOf(path: string): string {
  const m = /\.([a-z0-9]+)$/i.exec(path);
  const ext = m ? m[1].toLowerCase() : "";
  return ext && own(LANG, ext) ? LANG[ext] : "";
}

/** "a, b +2": the names an import takes, two shown. */
export function importLabel(names: readonly string[]): string {
  if (!names.length) return "";
  return names.slice(0, 2).join(", ") + (names.length > 2 ? ` +${names.length - 2}` : "");
}

/** The system map: one block per stage, devices, stores and services, with their edges. */
export function systemSpec(system: SystemData, stages: StagesData): SceneSpec {
  const files = (id: string) => stageOf(stages, id)?.files.length ?? 0;
  const nodes: SceneNode[] = system.nodes.map((n) => ({
    id: n.id,
    label: n.label,
    type: n.type,
    cat: n.cat,
    glyph: n.glyph,
    tag: n.tag,
    files: stageOf(stages, n.id) ? files(n.id) : undefined,
    h: n.type === "block" ? stageBlockHeight(files(n.id)) : null,
  }));
  const edges: SceneEdge[] = system.edges.map((e) => ({
    source: e.source,
    target: e.target,
    label: e.label,
    type: e.type,
    back: e.back ?? null,
    backType: e.backType,
  }));
  return { key: "system", spacing: { nodeNode: 4.4, layers: 5.6 }, nodes, edges };
}

/**
 * Inside one stage: a block per file (height = lines), arrows for the imports between them,
 * labelled with the names they take. An unknown stage gives an empty scene.
 */
export function stageSpec(stageId: string, stages: StagesData, system: SystemData): SceneSpec {
  const st = stageOf(stages, stageId);
  const node = system.nodes.find((n) => n.id === stageId);
  const cat = node && node.cat ? node.cat : 6;
  const nodes: SceneNode[] = (st ? st.files : []).map((f) => ({
    id: f.path,
    label: base(f.path),
    type: "block",
    cat,
    file: f,
    lang: langOf(f.path),
    h: fileBlockHeight(f.lines),
  }));
  const edges: SceneEdge[] = (st ? st.internal : []).map(([a, b, names]) => ({
    source: a,
    target: b,
    label: importLabel(names),
    type: "import",
  }));
  return { key: `stage:${stageId}`, spacing: { nodeNode: 4.8, layers: 6.4 }, stage: stageId, nodes, edges };
}
