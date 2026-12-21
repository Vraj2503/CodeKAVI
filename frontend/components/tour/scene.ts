/**
 * What the map shows for each screen: highlights, packets and the camera's target.
 * A port of the mockup's `applySceneState` (docs/mockups/tour-iso-v2.html), as a pure function:
 * TourView shows the scene, then hands this the engine's `linkId` and applies the result.
 */

import type { FlowSpec, RingTone, VisualState } from "@/lib/tour/engine/types";
import { mapAnswer } from "@/lib/tour/recall";
import type { QuestionTour, SystemEdge, TourModel } from "@/lib/tour/types";
import type { View } from "@/lib/tour/view";

export interface MapState {
  visuals: VisualState;
  flows: FlowSpec[];
  /** Entity ids to fit, or everything. */
  focus: readonly string[] | "all";
  maxZoom: number;
  /** Leave the camera alone when the target is already in view at a similar zoom. */
  keep: boolean;
  /** A one-shot ring under this entity once the camera arrives. */
  spotlight: string | null;
  /** The camera refits when this changes, even after the user moved it. */
  focusKey: string;
}

type LinkId = (from: string, to: string) => string | null;

/** The scene a screen draws on: the system map or one stage's files. */
export function sceneKeyFor(v: View): string {
  return v.screen === "stage" && v.stage ? `stage:${v.stage}` : "system";
}

const PHONE_MAP_SCREENS: readonly View["screen"][] = ["learn", "recall", "changes", "ask", "predict", "stage"];

/**
 * Whether a phone shows the map on this screen. A street or a stack has no canvas there: the
 * panel's step list and card carry it (spec §6). TourView lays the workspace out with this,
 * and TourCanvas renders nothing when it is false, so the two never disagree.
 */
export function mapOnPhone(v: Pick<View, "screen" | "prompt">): boolean {
  return v.prompt?.kind === "map" || PHONE_MAP_SCREENS.includes(v.screen);
}

/** Stops revealed by the time stop `k` is reached (the recap reveals everything). */
export function revealedAt(model: TourModel, k: number): Set<string> {
  const set = new Set<string>();
  const stops = model.stops;
  for (let i = 0; i <= k && i < stops.length; i++) {
    const s = stops[i];
    if (s.id !== "recap") set.add(s.id);
    for (const r of s.reveals) set.add(r);
  }
  if (stops[k]?.id === "recap") for (const n of model.system.nodes) set.add(n.id);
  return set;
}

const ids = (edges: readonly SystemEdge[], linkId: LinkId) =>
  edges.map((e) => linkId(e.source, e.target)).filter((x): x is string => !!x);

const flowsOn = (edges: readonly SystemEdge[], rate: number): FlowSpec[] =>
  edges.map((e) => ({ path: [e.source, e.target], rate, bounce: !!e.back }));

const touching = (edges: readonly SystemEdge[], id: string) =>
  edges.filter((e) => e.source === id || e.target === id);

/** A plausible main path for the home screen's one calm packet: the client, then the earliest stop it can reach, and on. */
export function mainPath(model: TourModel): string[] {
  const order = new Map(model.stops.map((s, i) => [s.id, i]));
  const edges = model.system.edges;
  const start = model.system.nodes.some((n) => n.id === "client") ? "client" : model.stops[0]?.id;
  if (!start) return [];
  const path = [start];
  const seen = new Set(path);
  while (path.length < 6) {
    const at = path[path.length - 1];
    const next = edges
      .filter((e) => e.source === at && !seen.has(e.target) && order.has(e.target))
      .sort((a, b) => (order.get(a.target) ?? 99) - (order.get(b.target) ?? 99))[0];
    if (!next) break;
    path.push(next.target);
    seen.add(next.target);
  }
  return path.length > 1 ? path : [];
}

export interface SceneInputs {
  model: TourModel;
  view: View;
  linkId: LinkId;
  /** Ids of the entities in the scene now (system nodes, or a stage's files). */
  entities: readonly string[];
  /** Internal imports of the shown stage, for the stage scene. */
  stageLinks: readonly (readonly [string, string, readonly string[]])[];
  question: QuestionTour | null;
  phone: boolean;
  hover: string | null;
}

export function mapStateFor(input: SceneInputs): MapState {
  const { model, view: v, linkId, entities, question, phone } = input;
  const edges = model.system.edges;
  const all = entities;
  const nodeKey = `${v.screen}|${v.step}|${v.stage}|${v.openFile}|${v.hover}`;
  const out: MapState = {
    visuals: {},
    flows: [],
    focus: "all",
    maxZoom: 1.1,
    keep: false,
    spotlight: null,
    focusKey: nodeKey,
  };

  switch (v.screen) {
    case "learn": {
      const stop = model.stops[v.step];
      if (!stop) break;
      const rev = revealedAt(model, v.step);
      const isRecap = stop.id === "recap";
      const active = isRecap ? new Set<string>() : new Set([stop.id]);
      const visited = new Set([...rev].filter((id) => !active.has(id)));
      const trailEdges = edges.filter(
        (e) =>
          (visited.has(e.source) && visited.has(e.target)) ||
          (active.has(e.source) && visited.has(e.target)) ||
          (active.has(e.target) && visited.has(e.source)),
      );
      const hotEdges = isRecap
        ? []
        : touching(edges, stop.id).filter((e) => rev.has(e.source) && rev.has(e.target));
      const hot = ids(hotEdges, linkId);
      out.visuals = {
        ghost: all.filter((id) => !rev.has(id)),
        active,
        visited,
        trail: ids(trailEdges, linkId),
        hot,
        showLabels: hot,
      };
      out.flows = flowsOn(hotEdges, 0.7);
      if (isRecap) {
        out.focus = "all";
        out.maxZoom = 1.1;
      } else {
        // Frame the current stop and the most recently introduced stage that
        // feeds it. Distant services stay on the map without shrinking the stop.
        const source = model.stops.slice(0, v.step).findLast((s) =>
          hotEdges.some((e) => e.source === s.id && e.target === stop.id),
        )?.id ?? hotEdges.find((e) => e.source === "client" && e.target === stop.id)?.source;
        out.focus = phone || !source ? [stop.id] : [source, stop.id];
        out.maxZoom = phone ? 1.05 : 1.2;
        out.keep = true;
        out.spotlight = stop.id;
      }
      break;
    }
    case "recall": {
      const stop = model.stops[v.step];
      if (!stop) break;
      const hotEdges = touching(edges, stop.id);
      const near = new Set([stop.id]);
      for (const e of hotEdges) {
        near.add(e.source);
        near.add(e.target);
      }
      const hot = ids(hotEdges, linkId);
      out.visuals = {
        active: [stop.id],
        dim: all.filter((id) => !near.has(id)),
        hot,
        showLabels: hot,
      };
      out.flows = flowsOn(hotEdges, 0.45);
      out.focus = phone ? [stop.id] : [...near];
      out.maxZoom = phone ? 1.05 : 1.2;
      out.keep = true;
      out.spotlight = stop.id;
      break;
    }
    case "changes": {
      const changes = model.changes;
      const step = changes?.steps[v.step];
      if (!changes || !step) break;
      const changed = new Set(changes.steps.map((s) => s.stage));
      out.visuals = {
        active: [step.stage],
        dim: all.filter((id) => !changed.has(id)),
        badges: changes.steps.map((s) => ({
          id: s.stage,
          text: `${s.files.every((f) => f.change === "cosmetic") ? "Style only" : "Changed"} · ${s.files.length} file${s.files.length === 1 ? "" : "s"}`,
        })),
        xray: false,
      };
      const near = new Set([step.stage]);
      for (const e of touching(edges, step.stage)) {
        near.add(e.source);
        near.add(e.target);
      }
      out.focus = phone ? [step.stage] : [...near];
      out.maxZoom = phone ? 1.05 : 1.15;
      out.spotlight = step.stage;
      break;
    }
    case "ask": {
      const q = question;
      const step = q?.steps[v.step];
      if (!q || !step) break;
      const onRoute = new Set(q.route);
      const routeIds = q.routeLinks.map(([a, b]) => linkId(a, b)).filter((x): x is string => !!x);
      const at = q.route.indexOf(step.focus);
      const hotPairs: [string, string][] = [];
      if (at > 0) hotPairs.push([q.route[at - 1], step.focus]);
      if (at >= 0 && at < q.route.length - 1) hotPairs.push([step.focus, q.route[at + 1]]);
      const hotEdges = hotPairs
        .map(([a, b]) => edges.find((e) => (e.source === a && e.target === b) || (e.source === b && e.target === a)))
        .filter((e): e is SystemEdge => !!e);
      const hot = ids(hotEdges, linkId);
      out.visuals = {
        active: [step.focus],
        dim: all.filter((id) => !onRoute.has(id)),
        route: routeIds,
        hot,
        showLabels: hot,
        waypoints: q.route.map((id, i) => ({ id, n: i + 1 })),
      };
      out.flows = flowsOn(hotEdges, 0.75);
      out.focus = phone ? [step.focus] : q.route;
      out.maxZoom = phone ? 1.05 : 1.15;
      out.spotlight = step.focus;
      break;
    }
    case "deck": {
      const q = v.hover ? model.deck.find((d) => d.id === v.hover) : null;
      if (q?.stage) {
        out.visuals = { active: [q.stage], dim: all.filter((id) => id !== q.stage) };
        out.focus = [q.stage];
      }
      break;
    }
    case "done":
      out.visuals = { trail: ids(edges, linkId), visited: all };
      break;
    case "stage": {
      const f = v.openFile;
      const links = input.stageLinks;
      if (f && all.includes(f)) {
        const mine = links.filter(([a, b]) => a === f || b === f);
        const near = new Set([f]);
        for (const [a, b] of mine) {
          near.add(a);
          near.add(b);
        }
        const hot = mine.map(([a, b]) => linkId(a, b)).filter((x): x is string => !!x);
        out.visuals = {
          active: [f],
          dim: all.filter((id) => !near.has(id)),
          hot,
          showLabels: hot,
        };
        out.flows = mine.map(([a, b]) => ({ path: [a, b], rate: 0.6 }));
      } else {
        out.visuals = {
          showLabels: links.map(([a, b]) => linkId(a, b)).filter((x): x is string => !!x),
          strictLabels: true,
        };
      }
      out.maxZoom = 1.35;
      out.focusKey = `stage|${v.stage}`;
      break;
    }
    case "follow": {
      const entries = model.stops.filter((s) => s.kind === "Entry").map((s) => s.id);
      const lit = new Set(["client", ...entries]);
      const hotEdges = edges.filter((e) => e.source === "client" && entries.includes(e.target));
      out.visuals = {
        active: entries,
        dim: all.filter((id) => !lit.has(id)),
        hot: ids(hotEdges, linkId),
      };
      break;
    }
    case "predict": {
      const pr = v.prompt;
      if (!pr || pr.kind !== "map") break;
      const p = { ch: pr.ch, at: pr.at, dir: pr.dir };
      const ans = new Set(mapAnswer(model, p).map((a) => a.id));
      const done = !!pr.answered;
      const sel = new Set(pr.sel);
      const theirs = edges.filter(
        (e) =>
          (p.dir === "out" ? e.source === p.at : e.target === p.at) &&
          e.source !== "client" &&
          e.target !== "client",
      );
      const linkIds = ids(theirs, linkId);
      const rings: { id: string; tone: RingTone }[] = [];
      if (!done) for (const id of sel) rings.push({ id, tone: "pick" });
      else {
        for (const id of ans) rings.push({ id, tone: sel.has(id) ? "right" : "miss" });
        for (const id of sel) if (!ans.has(id)) rings.push({ id, tone: "wrong" });
      }
      out.visuals = {
        active: [p.at],
        hot: done ? linkIds : [],
        showLabels: done ? linkIds : [],
        dim: done ? all.filter((id) => id !== p.at && !ans.has(id) && !sel.has(id)) : [],
        xray: !done,
        rings,
      };
      out.focusKey = `predict|${pr.id}`;
      break;
    }
    case "answer": {
      const stage = v.answer?.q.stage;
      out.visuals = stage ? { active: [stage], dim: all.filter((id) => id !== stage) } : { dim: all };
      out.focusKey = `answer|${v.answer?.q.id}`;
      break;
    }
    case "review":
    case "state":
      out.visuals = { dim: all };
      break;
    case "home": {
      if (input.hover) {
        const mine = touching(edges, input.hover);
        const rel = new Set([input.hover]);
        for (const e of mine) {
          rel.add(e.source);
          rel.add(e.target);
        }
        const hot = ids(mine, linkId);
        out.visuals = { dim: all.filter((id) => !rel.has(id)), hot, showLabels: hot, active: [input.hover] };
      } else {
        const path = mainPath(model);
        if (path.length > 1) out.flows = [{ path, rate: 0.35 }];
      }
      out.focusKey = "home";
      break;
    }
    default:
      break;
  }
  return out;
}
