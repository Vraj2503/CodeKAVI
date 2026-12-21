/**
 * Types for the tour scene engine. Everything here is plain data: no DOM, safe to import anywhere.
 *
 * Input types are deliberately lenient (readonly arrays, nullable counts) so the chrome's own
 * contract types in `lib/tour/types.ts` are assignable to them without casts.
 */

/** A point, in plan space or in projected (screen) space. */
export type Pt = [number, number];
/** An axis-aligned box: [x0, y0, x1, y1]. */
export type Box = [number, number, number, number];

/* ── The system map and its stages (the mockup's SYSTEM and STAGE_DATA) ───────── */

export type NodeType = "device" | "block" | "db" | "service";
export type EdgeType = "http" | "internal" | "db" | "event";
/** Link kinds a scene can draw: the system's edge types plus a stage scene's imports. */
export type LinkType = EdgeType | "import" | "file";

export interface SystemNode {
  id: string;
  label: string;
  type: NodeType;
  /** Categorical slot: 0 is neutral ink, 1–8 are `--viz-cat-1` … `--viz-cat-8`. */
  cat: number;
  /** A name from `GLYPHS`. Anything else draws the fallback cube. */
  glyph: string;
  /** A short pill above the block, e.g. "Supabase Auth". */
  tag?: string;
}

export interface SystemEdge {
  source: string;
  target: string;
  label: string;
  type: EdgeType;
  /** Label of the reply direction. Makes the link two-way (arrows at both ends). */
  back?: string;
  backType?: EdgeType;
}

export interface SystemData {
  nodes: readonly SystemNode[];
  edges: readonly SystemEdge[];
}

/** `[name, kind, line]` */
export type StageSymbol = readonly [name: string, kind: string, line: number];

export interface StageFile {
  path: string;
  lines: number | null;
  purpose: string;
  routes: readonly string[];
  symbols: readonly StageSymbol[];
  in: number | null;
  out: number | null;
  flags: readonly string[];
}

/** One stage's files and imports: the mockup's STAGE_DATA entry. */
export interface StageData {
  files: readonly StageFile[];
  /** Imports between files of this stage: `[source path, target path, names imported]`. */
  internal: readonly (readonly [source: string, target: string, specifiers: readonly string[]])[];
  importsFrom: Readonly<Record<string, number>>;
  importedBy: Readonly<Record<string, number>>;
}

export type StagesData = Readonly<Record<string, StageData>>;

/* ── Scene specs (what `showMap` lays out) ─────────────────────────────────────── */

export interface SceneNode {
  id: string;
  label: string;
  type: NodeType;
  cat: number;
  glyph?: string;
  tag?: string;
  /** Block height in px. The system map grows it with files, a stage scene with lines. */
  h?: number | null;
  /** System scene: files in the stage, read into the aria-label. */
  files?: number;
  /** Stage scene: the file this entity stands for. Draws a file block (mono label). */
  file?: StageFile;
  /** Stage scene: language tag on the top face ("PY", "TS"). */
  lang?: string;
  /** Replaces the generated aria-label. */
  aria?: string;
}

export interface SceneEdge {
  source: string;
  target: string;
  label?: string;
  type?: LinkType;
  /** Label of the reply direction. Makes the link two-way. */
  back?: string | null;
  backType?: LinkType;
}

export interface SceneSpec {
  /** Cache key: "system", "stage:<id>". A changed spec under the same key is rebuilt. */
  key: string;
  /** ELK spacing in plan units (one unit is 10 px before projection). */
  spacing: { nodeNode: number; layers: number };
  nodes: readonly SceneNode[];
  edges: readonly SceneEdge[];
  stage?: string;
}

/* ── Visual state, flows, camera, events ───────────────────────────────────────── */

/** A set of ids, as a Set or an array. */
export type IdSet = ReadonlySet<string> | readonly string[];

/** Predict-prompt answer rings. `miss` is a right answer the reader didn't pick (pulses). */
export type RingTone = "right" | "wrong" | "pick" | "miss";

/**
 * Every class the map draws, decided in one place (the mockup's `visuals()`).
 * Entity sets hold entity ids; `trail`, `hot`, `route` and `showLabels` hold link ids
 * (see `TourEngine.linkId`). Anything left out is off.
 */
export interface VisualState {
  ghost?: IdSet;
  active?: IdSet;
  visited?: IdSet;
  dim?: IdSet;
  trail?: IdSet;
  hot?: IdSet;
  route?: IdSet;
  showLabels?: IdSet;
  /** Change pills stacked above an entity ("Changed · 3 files"). */
  badges?: readonly { id: string; text: string }[];
  /** Numbered markers on entities (a question tour's route). */
  waypoints?: readonly { id: string; n: number | string }[];
  /** Faint dashed copies of links drawn over the blocks. Default on. */
  xray?: boolean;
  /** Link labels that can't find a free spot are hidden instead of placed far away. */
  strictLabels?: boolean;
  rings?: readonly { id: string; tone: RingTone }[];
}

/** Packets moving along links. `path` is a list of entity ids; each consecutive pair must be a link. */
export interface FlowSpec {
  path: readonly string[];
  /** Spawn accumulator start, 0–1. Default 0.75, so the first packet leaves soon. */
  acc?: number;
  /** Packets per second. Default 0.6. */
  rate?: number;
  /** Return along the path after arriving. Default: on for a single two-way link. */
  bounce?: boolean;
}

/** Canvas area covered by the chrome (panels, chips, stepper), in px. Fits avoid it. */
export interface Insets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/** The camera, as the SVG viewBox: `x y w h` in scene units, `z` = px per unit. */
export interface Camera {
  x: number;
  y: number;
  w: number;
  h: number;
  z: number;
}

export interface SelectEvent {
  kind: "entity" | "block";
  /** Entity id on the map; block key in a street, stands or ripple scene. */
  id: string;
  /** Blocks: the symbol index the block stands for. */
  sym?: number;
  /** Ripple towers (hover only; towers are not selectable): the file path. */
  path?: string;
  /** How it was chosen. */
  via: "pointer" | "keyboard";
}

export interface TourEvents {
  /** Click / tap (no drag), or Enter / Space on the focused item. */
  select: SelectEvent;
  /** The user moved the camera (drag, wheel, pinch, minimap, zoomBy), after the move. */
  camera: Camera;
  /** Mouse hover in and out (never fired for touch). `null` when the pointer leaves. */
  hover: SelectEvent | null;
  /** Double-click on an entity. */
  open: SelectEvent;
}

export interface FocusOptions {
  animate?: boolean;
  /** Upper bound for the fit zoom. Default 1.2. */
  maxZoom?: number;
  /** Leave the camera alone when the target is already in view at a similar zoom. */
  keep?: boolean;
}

export interface ShowOptions {
  /** Fade the old scene out and play the entrance. Default true. Off under reduced motion. */
  animate?: boolean;
}

export interface DepthShowOptions {
  /** Entrance, packet hop and camera moves. Default true. Off under reduced motion. */
  animate?: boolean;
  /**
   * Street: move the camera to the current block when it is out of view. `true` (default) stops
   * doing so once the user has moved the camera; `"always"` follows anyway and clears that (use
   * it when playback starts); `false` leaves the camera alone.
   */
  follow?: boolean | "always";
}

export interface EngineOptions {
  /** Reduced motion. Default: the OS setting when the engine is created. */
  reduced?: boolean;
  /** Packets on links. Default true. */
  packets?: boolean;
  /** Accessible name of the scene host. Default "Tour map". */
  label?: string;
  insets?: Partial<Insets>;
}

/* ── CALLS v1 (GET /api/tour/{repo_id}/calls) ──────────────────────────────────── */

/** Known call tags. Unknown strings from a newer backend are kept and shown as-is. */
export type CallTag = "thread" | "after" | "background" | "before" | "later" | "error" | "via";

export interface CallsFile {
  p: string;
  /** Line count. */
  n: number;
  /** Indexes of the files that import this one. */
  imp: readonly number[];
}

export interface CallsSym {
  /** File index. */
  f: number;
  n: string;
  /** function | method | class | component */
  k: string;
  l: number;
  e: number;
  sig?: string;
  doc?: string;
  /** The route it handles, e.g. "GET /path". */
  h?: string;
  imp?: number;
}

/** `[from sym, to sym, call-site lines, tag, via]` */
export type CallsCall = readonly [from: number, to: number, lines: readonly number[], tag: string | null, via: string | null];

/** A call folded into its caller (same file), or a class it constructs. */
export interface CallsRef {
  s: number;
  l?: readonly number[];
  t?: string | null;
  v?: string | null;
}

export interface CallsNode {
  s: number;
  l?: readonly number[];
  t?: string | null;
  v?: string | null;
  /** Kids: the calls it makes into other files (or that lead there). */
  k?: readonly CallsNode[];
  /** Calls folded inside (same file). A bare count can't be unfolded. */
  i?: readonly CallsRef[] | number;
  /** Classes it constructs ("makes …"). */
  m?: readonly (CallsRef | number)[];
  /** Calls it makes that couldn't be followed: a count, or the names. */
  g?: number | readonly string[];
  /** Calls back into a function above it (recursion). */
  b?: boolean | number;
  /** Drawn with its calls earlier in this trace ("same as above"). */
  rep?: boolean | number;
  /** "after the response" lot: the symbol that scheduled it. */
  from?: number;
}

export interface CallsRoute {
  /** "POST /analyze" */
  r: string;
  /** Handler symbol index. */
  h: number;
  before: readonly CallsNode[];
  tree: CallsNode;
  after: readonly CallsNode[];
  capped?: boolean;
  total: number;
  errors: number;
}

export interface CallsData {
  v: number;
  sha: string;
  truncated?: boolean;
  files: readonly CallsFile[];
  syms: readonly CallsSym[];
  calls: readonly CallsCall[];
  gaps?: Readonly<Record<string, readonly string[]>>;
  routes: readonly CallsRoute[];
  stats?: { symbols?: number; calls?: number; routes?: number; files?: number };
}

/* ── The call-data model (indexed CALLS) ───────────────────────────────────────── */

export interface CallsModelOptions {
  /** Stage id of a repo path. CALLS files carry no stage. */
  stageOf: (path: string) => string;
  /** Categorical slot of a stage (0 = neutral). Colours street blocks and ripple plates. */
  stageCat: (stageId: string) => number;
  /** Plate labels in the ripple. Default: the stage id. */
  stageLabel?: (stageId: string) => string;
  /** Plate order in the ripple (system map order). Unlisted stages follow, as first seen. */
  stageOrder?: readonly string[];
}

export interface CallsFileInfo {
  i: number;
  p: string;
  n: number;
  imp: readonly number[];
  stage: string;
}

export interface CallsSymbol extends CallsSym {
  i: number;
  path: string;
  stage: string;
  /** `<path>::<name>`: the `#stands/` deep-link id. */
  id: string;
}

export interface CallEdge {
  s: number;
  lines: readonly number[];
  tag: string | null;
  via: string | null;
}

export interface CallsModel {
  data: CallsData;
  sha: string;
  truncated: boolean;
  files: CallsFileInfo[];
  syms: CallsSymbol[];
  /** Calls each symbol makes / receives, by symbol index. */
  out: CallEdge[][];
  inn: CallEdge[][];
  routes: readonly CallsRoute[];
  byRoute: Map<string, CallsRoute>;
  /** Handler symbol index → route. */
  routeOf: Map<number, string>;
  byId: Map<string, CallsSymbol>;
  fileIdx: Map<string, number>;
  gaps: Readonly<Record<string, readonly string[]>>;
  stageCat: (stageId: string) => number;
  stageLabel: (stageId: string) => string;
  stageOrder: readonly string[];
}

/* ── Street, stands and ripple models (what the side panel reads) ──────────────── */

export type Lot = "before" | "street" | "after" | "stands";

export interface InsideCall {
  sym: number;
  lines: readonly number[];
  tag: string | null;
  via: string | null;
}

export interface StreetBlock {
  /** Stable within a route: the same block has the same key whatever is unfolded. */
  key: string;
  sym: number;
  /** Call-site lines, in the caller's file. */
  lines: readonly number[];
  tag: string | null;
  via: string | null;
  lot: Lot;
  depth: number;
  /** On an error path: tagged `error`, or under a block that is. */
  err: boolean;
  /** "same as above" */
  rep: boolean;
  /** Calls back into a function above it. */
  back: boolean;
  /** An unfolded same-file call. */
  same: boolean;
  inside: readonly InsideCall[];
  /** `inside.length`, or the count when CALLS sent only a number. */
  insideCount: number;
  /** Classes it constructs (symbol indexes). */
  makes: readonly number[];
  gaps: number;
  gapNames: readonly string[];
  /** Scheduled by (after-the-response lot). */
  from: number | null;
  /** Stands: functions beyond the last floor that stand on this one. */
  more: number;
  /** Stands: functions within the floors standing on this one but left out of the drawing (the caps). */
  rest: number;
  /** Children past the depth cap (drawn as one "+N deeper" stub). */
  deep: number;
  /** Something stands on it (children or stubs): its name sits on its exposed step. */
  caller: boolean;
  /** The route, when this block is an endpoint handler. */
  endpoint: string | null;
  /** Every child, error paths included. */
  kids: StreetBlock[];
  /** The children drawn (error toggles and unfolds applied). */
  visibleKids: StreetBlock[];
  /** Children on an error path: the count behind "Show N on error". */
  errKids: number;
  /** The block it stands on. `null` for a lot's top blocks. */
  parent: StreetBlock | null;
  /** Layout, in plan units. */
  x0: number;
  w: number;
  layer: number;
  stub?: undefined;
}

export interface StreetStub {
  key: string;
  /** gap: calls not followed · more: beyond the last floor · deep: past the depth cap · rest: left out (stands caps) */
  stub: "gap" | "more" | "deep" | "rest";
  count: number;
  sym: number;
  parent: StreetBlock;
  x0: number;
  w: number;
  layer: number;
}

export type StreetItem = StreetBlock | StreetStub;

/** What the chrome holds for a street. */
export interface StreetState {
  route: string;
  /** Index into `order`. Clamped. */
  step: number;
  /** Block keys whose same-file calls are unfolded. */
  unfold?: ReadonlySet<string>;
  /** Block keys whose error-path children are shown. */
  errOpen?: ReadonlySet<string>;
  /** Show every error path. */
  allErr?: boolean;
  /** Predict mode: blocks past `maxSeen` are faded and nameless. */
  reveal?: boolean;
  /** Furthest step reached (predict mode). */
  maxSeen?: number;
  /** Symbol index to outline, e.g. the function a stack was opened from. */
  highlight?: number | null;
}

export interface StreetModel {
  kind: "street";
  /** Layout key: route + unfolds + error toggles. Same key, same drawing. */
  key: string;
  calls: CallsModel;
  route: CallsRoute;
  root: StreetBlock;
  before: StreetBlock[];
  after: StreetBlock[];
  /** Everything drawn (blocks and stubs). */
  blocks: StreetItem[];
  /** Reading / play order. */
  order: StreetBlock[];
  step: number;
  current: StreetBlock;
  reveal: boolean;
  maxSeen: number;
  highlight: number | null;
  lots: { before: [number, number] | null; after: [number, number] | null };
  /** The handler makes no calls into other files. */
  empty: boolean;
  /** Order index of a block key; a stub's key gives its parent. -1 when absent. */
  indexOf(key: string): number;
  parentOf(block: StreetBlock): StreetBlock | null;
}

export interface StandsParent {
  /** The function it calls (one floor down). */
  p: number;
  lines: readonly number[];
  tag: string | null;
  via: string | null;
}

/** C2: everything that stands on a function, by BFS over its callers. */
export interface StandsData {
  t: number;
  dist: Map<number, number>;
  parent: Map<number, StandsParent>;
  /** BFS order, the target first. */
  order: number[];
  endpoints: { s: number; r: string; d: number }[];
  /** Other functions it calls that are also closer to the target ("also via"). */
  also: Map<number, number[]>;
  direct: number;
  maxDepth: number;
}

export interface StandsOptions {
  /** Floors drawn above the slab. Default 4. */
  floors?: number;
  /** Selected block key (outlined). */
  selected?: string | null;
  /** Hide the stack (a pick is pending); `TourEngine.rise()` reveals it. */
  veil?: boolean;
}

export interface StandsModel {
  kind: "stands";
  key: string;
  calls: CallsModel;
  target: number;
  data: StandsData;
  floors: number;
  root: StreetBlock;
  blocks: StreetItem[];
  order: StreetBlock[];
  /** Functions beyond the last floor. */
  beyond: number;
  /** Functions within the floors left out of the drawing to keep it drawable (counted on "+N more" stubs). */
  capped: number;
  /** Symbols per floor, floor 1 up to the last drawn floor. */
  floorList: { d: number; syms: number[] }[];
  selected: string | null;
  veil: boolean;
  parentOf(block: StreetBlock): StreetBlock | null;
}

/** Why a stack fell back to the file ripple. */
export interface RippleNote {
  /** method: calls on objects aren't followed · imported: the file is imported · none: nothing at all */
  kind: "method" | "imported" | "none";
  sym: number;
  /** Files that import the symbol's file. */
  importers: number;
}

export interface RippleTower {
  key: string;
  file: number;
  /** Import distance from the file, or null when it isn't reached. */
  ring: number | null;
  stage: string;
  x0: number;
  w: number;
  y0: number;
  d: number;
  z: number;
  h: number;
}

export interface RipplePlate {
  stage: string;
  x0: number;
  x1: number;
  y0: number;
  y1: number;
  /** Files of the stage not drawn (36 per plate). */
  hidden: number;
}

export interface RippleModel {
  kind: "ripple";
  key: string;
  calls: CallsModel;
  file: string;
  fileIndex: number;
  /** File index → import distance (0 = the file). */
  ring: Map<number, number>;
  /** Rings 1+, nearest first. */
  rings: { r: number; files: number[] }[];
  maxRing: number;
  towers: RippleTower[];
  plates: RipplePlate[];
  note: RippleNote | null;
}

export type DepthModel = StreetModel | StandsModel | RippleModel;

/* ── The engine ────────────────────────────────────────────────────────────────── */

export type EngineMode = "map" | "street" | "stands" | "ripple";

export interface TourEngine {
  /** What is drawn now; null before the first scene. */
  readonly mode: EngineMode | null;
  readonly camera: Camera | null;

  /**
   * Lay out (ELK, cached by `spec.key`) and show a map scene. Resolves true when a new scene was
   * drawn (the camera jumped to fit it), false when it was already showing or the call was
   * superseded by a later one. Showing the current map again leaves a street / stands view.
   */
  showMap(spec: SceneSpec, opts?: ShowOptions): Promise<boolean>;
  setVisuals(v: VisualState): void;
  /** Id of the link between two entities, either direction; null when there is none. */
  linkId(from: string, to: string): string | null;
  setFlows(flows: readonly FlowSpec[]): void;
  /** Fit the camera to entities (map) or blocks (depth views), or to everything. */
  focus(ids: IdSet | "all", opts?: FocusOptions): void;
  /** A one-shot ring under an entity. Nothing under reduced motion. */
  spotlight(id: string): void;
  zoomBy(k: number): void;
  /** Back to where the engine would put the camera: the last focus, or the whole street. */
  recenter(): void;
  setInsets(insets: Partial<Insets>): void;
  setOptions(o: { reduced?: boolean; packets?: boolean }): void;

  /** Draw a street, stands or ripple model over the loaded map (which stays for the minimap). */
  showDepth(model: DepthModel, opts?: DepthShowOptions): Promise<void>;
  /** Pulse a street block (a wrong predict answer: "this was the call"). */
  pulse(key: string): void;
  /** Reveal a veiled stack with its rise and ripple. */
  rise(): void;

  attachMinimap(el: HTMLElement): () => void;
  on<K extends keyof TourEvents>(type: K, cb: (e: TourEvents[K]) => void): () => void;
  destroy(): void;
}
