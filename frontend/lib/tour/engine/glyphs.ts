/**
 * Glyphs drawn upright on a block's top face, on a 24-unit grid (stroke icons, no fill).
 *
 * The scene set is the mockup's `G` plus `monitor`; the rest is the mockup's UI icon set
 * (`ICON`), so the backend has more to choose from. Generated from
 * docs/mockups/tour-iso-v2.html; the renderer builds them with createElementNS, never innerHTML.
 */

export type GlyphTag = "path" | "circle" | "rect" | "polygon" | "ellipse" | "line" | "polyline";
export type GlyphShape = readonly [tag: GlyphTag, attrs: Readonly<Record<string, string>>];

/** Names the scene draws as glyphs, best stage glyphs first. Any other name draws `cube`. */
export const GLYPHS = [
  "git",
  "grid",
  "chat",
  "doc",
  "tag",
  "graph",
  "layout",
  "route",
  "bolt",
  "cloud",
  "spark",
  "cube",
  "monitor",
  "chevL",
  "chevR",
  "x",
  "search",
  "check",
  "more",
  "ext",
  "copy",
  "book",
  "recall",
  "diff",
  "help",
  "layers",
  "alert",
  "info",
  "refresh",
  "flag",
  "trophy",
  "text",
  "kbd",
  "link",
  "reset",
  "eye",
  "dot",
  "play",
  "pause",
  "file",
  "box",
  "moon",
  "sun",
  "wifi",
] as const;

export type GlyphName = (typeof GLYPHS)[number];

/** The scene glyphs proper (the mockup's `G` and `monitor`): the ones a stage should use. */
export const SCENE_GLYPHS: readonly GlyphName[] = ["git","grid","chat","doc","tag","graph","layout","route","bolt","cloud","spark","cube","monitor"];

export const GLYPH_SHAPES: Readonly<Record<GlyphName, readonly GlyphShape[]>> = {
  git: [
    ["circle", {"cx":"6","cy":"6","r":"2.4"}],
    ["circle", {"cx":"6","cy":"18","r":"2.4"}],
    ["circle", {"cx":"18","cy":"8","r":"2.4"}],
    ["path", {"d":"M6 8.4V15.6M18 10.4C18 14.5 12 13.5 7.9 16.4"}],
  ],
  grid: [
    ["circle", {"cx":"6","cy":"6","r":"1.6"}],
    ["circle", {"cx":"12","cy":"6","r":"1.6"}],
    ["circle", {"cx":"18","cy":"6","r":"1.6"}],
    ["circle", {"cx":"6","cy":"12","r":"1.6"}],
    ["circle", {"cx":"12","cy":"12","r":"1.6"}],
    ["circle", {"cx":"18","cy":"12","r":"1.6"}],
    ["circle", {"cx":"6","cy":"18","r":"1.6"}],
    ["circle", {"cx":"12","cy":"18","r":"1.6"}],
    ["circle", {"cx":"18","cy":"18","r":"1.6"}],
  ],
  chat: [
    ["path", {"d":"M4.5 5h15a1.5 1.5 0 0 1 1.5 1.5v8a1.5 1.5 0 0 1-1.5 1.5H10l-5 4v-4H4.5A1.5 1.5 0 0 1 3 14.5v-8A1.5 1.5 0 0 1 4.5 5z"}],
    ["path", {"d":"M8 10.5h8"}],
  ],
  doc: [
    ["path", {"d":"M7 3h7l4 4v14H7z"}],
    ["path", {"d":"M14 3v4h4M10 12h5M10 16h5"}],
  ],
  tag: [
    ["path", {"d":"M4 4h8l8.5 8.5-8 8L4 12z"}],
    ["circle", {"cx":"8.3","cy":"8.3","r":"1.5"}],
  ],
  graph: [
    ["circle", {"cx":"5.5","cy":"12","r":"2.5"}],
    ["circle", {"cx":"18","cy":"6","r":"2.5"}],
    ["circle", {"cx":"18","cy":"18","r":"2.5"}],
    ["path", {"d":"M7.8 10.9l7.9-3.8M7.8 13.1l7.9 3.8"}],
  ],
  layout: [
    ["rect", {"x":"3.5","y":"3.5","width":"17","height":"17","rx":"2"}],
    ["path", {"d":"M3.5 9h17M9.5 9v11.5"}],
  ],
  route: [
    ["path", {"d":"M4 8h12M12.5 4.5L16 8l-3.5 3.5M20 16H8M11.5 12.5L8 16l3.5 3.5"}],
  ],
  bolt: [
    ["path", {"d":"M13 2.5L5 13.5h6.2L10 21.5l8-11h-6.2z"}],
  ],
  cloud: [
    ["path", {"d":"M7.5 18.5h9.5a4 4 0 0 0 .6-7.95A5.8 5.8 0 0 0 6.6 10.2 4.2 4.2 0 0 0 7.5 18.5z"}],
  ],
  spark: [
    ["path", {"d":"M12 3.5l1.9 5.6 5.6 1.9-5.6 1.9L12 18.5l-1.9-5.6L4.5 11l5.6-1.9z"}],
    ["path", {"d":"M18.5 16.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z"}],
  ],
  cube: [
    ["path", {"d":"M12 3l8 4.5v9L12 21l-8-4.5v-9z"}],
    ["path", {"d":"M12 12l8-4.5M12 12v9M12 12L4 7.5"}],
  ],
  monitor: [
    ["rect", {"width":"20","height":"14","x":"2","y":"3","rx":"2"}],
    ["path", {"d":"M8 21h8M12 17v4"}],
  ],
  chevL: [
    ["path", {"d":"m15 18-6-6 6-6"}],
  ],
  chevR: [
    ["path", {"d":"m9 18 6-6-6-6"}],
  ],
  x: [
    ["path", {"d":"M18 6 6 18M6 6l12 12"}],
  ],
  search: [
    ["circle", {"cx":"11","cy":"11","r":"8"}],
    ["path", {"d":"m21 21-4.3-4.3"}],
  ],
  check: [
    ["path", {"d":"M20 6 9 17l-5-5"}],
  ],
  more: [
    ["circle", {"cx":"12","cy":"12","r":"1"}],
    ["circle", {"cx":"19","cy":"12","r":"1"}],
    ["circle", {"cx":"5","cy":"12","r":"1"}],
  ],
  ext: [
    ["path", {"d":"M7 7h10v10M7 17 17 7"}],
  ],
  copy: [
    ["rect", {"width":"14","height":"14","x":"8","y":"8","rx":"2"}],
    ["path", {"d":"M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2"}],
  ],
  book: [
    ["path", {"d":"M12 7v14"}],
    ["path", {"d":"M3 18a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1h5a4 4 0 0 1 4 4 4 4 0 0 1 4-4h5a1 1 0 0 1 1 1v13a1 1 0 0 1-1 1h-6a3 3 0 0 0-3 3 3 3 0 0 0-3-3z"}],
  ],
  recall: [
    ["path", {"d":"M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"}],
    ["path", {"d":"M3 3v5h5"}],
  ],
  diff: [
    ["circle", {"cx":"18","cy":"18","r":"3"}],
    ["circle", {"cx":"6","cy":"6","r":"3"}],
    ["path", {"d":"M13 6h3a2 2 0 0 1 2 2v7"}],
    ["path", {"d":"M11 18H8a2 2 0 0 1-2-2V9"}],
  ],
  help: [
    ["circle", {"cx":"12","cy":"12","r":"10"}],
    ["path", {"d":"M9.09 9a3 3 0 0 1 5.83 1c0 2-3 3-3 3"}],
    ["path", {"d":"M12 17h.01"}],
  ],
  layers: [
    ["path", {"d":"m12.83 2.18a2 2 0 0 0-1.66 0L2.6 6.08a1 1 0 0 0 0 1.83l8.58 3.91a2 2 0 0 0 1.66 0l8.58-3.9a1 1 0 0 0 0-1.83Z"}],
    ["path", {"d":"m22 17.65-9.17 4.16a2 2 0 0 1-1.66 0L2 17.65"}],
    ["path", {"d":"m22 12.65-9.17 4.16a2 2 0 0 1-1.66 0L2 12.65"}],
  ],
  alert: [
    ["path", {"d":"m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"}],
    ["path", {"d":"M12 9v4M12 17h.01"}],
  ],
  info: [
    ["circle", {"cx":"12","cy":"12","r":"10"}],
    ["path", {"d":"M12 16v-4M12 8h.01"}],
  ],
  refresh: [
    ["path", {"d":"M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"}],
    ["path", {"d":"M21 3v5h-5"}],
    ["path", {"d":"M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"}],
    ["path", {"d":"M8 16H3v5"}],
  ],
  flag: [
    ["path", {"d":"M4 15s1-1 4-1 5 2 8 2 4-1 4-1V3s-1 1-4 1-5-2-8-2-4 1-4 1z"}],
    ["path", {"d":"M4 22v-7"}],
  ],
  trophy: [
    ["path", {"d":"M6 9H4.5a2.5 2.5 0 0 1 0-5H6M18 9h1.5a2.5 2.5 0 0 0 0-5H18M4 22h16M10 14.66V17c0 .55-.47.98-.97 1.21C7.85 18.75 7 20.24 7 22M14 14.66V17c0 .55.47.98.97 1.21C16.15 18.75 17 20.24 17 22M18 2H6v7a6 6 0 0 0 12 0V2Z"}],
  ],
  text: [
    ["path", {"d":"M17 6.1H3M21 12.1H3M15.1 18H3"}],
  ],
  kbd: [
    ["path", {"d":"M10 8h.01M12 12h.01M14 8h.01M16 12h.01M18 8h.01M6 8h.01M7 16h10M8 12h.01"}],
    ["rect", {"width":"20","height":"16","x":"2","y":"4","rx":"2"}],
  ],
  link: [
    ["path", {"d":"M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"}],
    ["path", {"d":"M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"}],
  ],
  reset: [
    ["path", {"d":"M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"}],
    ["path", {"d":"M3 3v5h5"}],
  ],
  eye: [
    ["path", {"d":"M2.06 12.35a1 1 0 0 1 0-.7 10.75 10.75 0 0 1 19.88 0 1 1 0 0 1 0 .7 10.75 10.75 0 0 1-19.88 0"}],
    ["circle", {"cx":"12","cy":"12","r":"3"}],
  ],
  dot: [
    ["circle", {"cx":"12","cy":"12","r":"4"}],
  ],
  play: [
    ["polygon", {"points":"6 3 20 12 6 21 6 3"}],
  ],
  pause: [
    ["rect", {"x":"6","y":"4","width":"4","height":"16","rx":"1"}],
    ["rect", {"x":"14","y":"4","width":"4","height":"16","rx":"1"}],
  ],
  file: [
    ["path", {"d":"M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"}],
    ["path", {"d":"M14 2v4a2 2 0 0 0 2 2h4"}],
  ],
  box: [
    ["path", {"d":"M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z"}],
    ["path", {"d":"m3.3 7 8.7 5 8.7-5M12 22V12"}],
  ],
  moon: [
    ["path", {"d":"M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"}],
  ],
  sun: [
    ["circle", {"cx":"12","cy":"12","r":"4"}],
    ["path", {"d":"M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"}],
  ],
  wifi: [
    ["path", {"d":"M12 20h.01M2 8.82a15 15 0 0 1 20 0M5 12.86a10 10 0 0 1 14 0M8.5 16.43a5 5 0 0 1 7 0"}],
  ],
};

/** Shapes for a glyph name from the backend (untrusted): known names only, else the cube. */
export function glyphShapes(name: string | null | undefined): readonly GlyphShape[] {
  return name && Object.prototype.hasOwnProperty.call(GLYPH_SHAPES, name) ? GLYPH_SHAPES[name as GlyphName] : GLYPH_SHAPES.cube;
}
