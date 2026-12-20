import { setAttrs, svgEl, svgText } from "./dom";
import { clamp, hit, r2 } from "./geometry";
import { textW } from "./text";
import type { Box, Camera } from "./types";

export interface OverviewItem {
  id: string;
  kind: "entity" | "block" | "tower";
  label: string;
  box: Box;
  priority: number;
}

const FONT_SIZE = 11;
const LABEL_HEIGHT = 21;
const GAP = 5;
const MARGIN = 4;

function fitLabel(label: string, maxWidth: number): string {
  if (textW(label, FONT_SIZE) <= maxWidth) return label;
  const chars = Array.from(label);
  while (chars.length && textW(chars.join("") + "…", FONT_SIZE) > maxWidth) chars.pop();
  return chars.join("") + "…";
}

/** Anchored labels in viewport pixels. Prefer the active item when space is tight. */
export function createOverviewLabels(doc: Document, svg: SVGSVGElement) {
  const layer = svgEl(doc, "g", { class: "ts-overview-labels", "aria-hidden": "true" }, svg);
  const labels = new Map<string, {
    node: SVGGElement;
    rect: SVGRectElement;
    text: SVGTextElement;
    line: SVGLineElement;
  }>();

  return (camera: Camera | null, items: OverviewItem[] = []) => {
    if (camera === null) {
      layer.setAttribute("display", "none");
      for (const { node } of labels.values()) node.remove();
      labels.clear();
      return;
    }
    layer.removeAttribute("display");
    const { x, y, w, h, z } = camera;
    const width = w * z;
    const height = h * z;
    const viewport: Box = [0, 0, width, height];
    layer.setAttribute("transform", `translate(${x} ${y}) scale(${1 / z})`);

    const placed: Box[] = [];
    const visible = new Set<string>();
    items.sort((a, b) => b.priority - a.priority);
    for (const item of items) {
      const bounds: Box = [
        (item.box[0] - x) * z, (item.box[1] - y) * z,
        (item.box[2] - x) * z, (item.box[3] - y) * z,
      ];
      if (!item.label || !hit(viewport, bounds) || height < LABEL_HEIGHT + MARGIN * 2 || width < 36) continue;

      const label = fitLabel(item.label, Math.min(item.priority ? 220 : 130, width - 24));
      const labelWidth = Math.ceil(textW(label, FONT_SIZE)) + 14;
      const center = (bounds[0] + bounds[2]) / 2;
      const left = clamp(center - labelWidth / 2, MARGIN, width - labelWidth - MARGIN);
      const bottom = bounds[3] + GAP;
      const top = bounds[1] - GAP - LABEL_HEIGHT;
      const middle = (bounds[1] + bounds[3] - LABEL_HEIGHT) / 2;
      const positions = [
        [left, bottom], [left, top], [bounds[2] + GAP, middle],
        [bounds[0] - GAP - labelWidth, middle], [left, middle],
        [left, bottom + LABEL_HEIGHT + GAP], [left, top - LABEL_HEIGHT - GAP],
      ];
      const rect = positions
        .map(([lx, ly]): Box => [lx, ly, lx + labelWidth, ly + LABEL_HEIGHT])
        .find((box) =>
          box[0] >= MARGIN && box[2] <= width - MARGIN &&
          box[1] >= MARGIN && box[3] <= height - MARGIN &&
          !placed.some((other) => hit(box, other, 2)),
        );
      if (!rect) continue;
      placed.push(rect);
      visible.add(item.id);

      let entry = labels.get(item.id);
      if (!entry) {
        const node = svgEl(doc, "g", {
          "data-label-for": item.id, "data-id": item.id, "data-kind": item.kind,
        }, layer);
        const line = svgEl(doc, "line", {}, node);
        const background = svgEl(doc, "rect", { rx: 6, height: LABEL_HEIGHT }, node);
        const text = svgText(doc, { y: 14 }, label, node);
        entry = { node, rect: background, text, line };
        labels.set(item.id, entry);
      }
      entry.node.classList.toggle("ts-overview-active", item.priority > 0);
      entry.node.setAttribute("transform", `translate(${r2(rect[0])} ${r2(rect[1])})`);
      entry.rect.setAttribute("width", String(labelWidth));
      entry.text.setAttribute("x", String(labelWidth / 2));
      if (entry.text.textContent !== label) entry.text.textContent = label;
      const x1 = clamp(center, rect[0], rect[2]);
      const y1 = clamp(middle + LABEL_HEIGHT / 2, rect[1], rect[3]);
      const x2 = clamp(x1, bounds[0], bounds[2]);
      const y2 = clamp(y1, bounds[1], bounds[3]);
      setAttrs(entry.line, {
        x1: r2(x1 - rect[0]), y1: r2(y1 - rect[1]),
        x2: r2(x2 - rect[0]), y2: r2(y2 - rect[1]),
      });
    }
    for (const [key, { node }] of labels) {
      if (visible.has(key)) continue;
      node.remove();
      labels.delete(key);
    }
  };
}
