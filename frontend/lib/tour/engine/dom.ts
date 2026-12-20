/**
 * SVG element helpers. Repo content (names, paths, labels) only ever reaches the DOM through
 * `textContent` and `setAttribute`; nothing is parsed as markup.
 */
export const SVG_NS = "http://www.w3.org/2000/svg";

export type Attrs = Record<string, string | number | null | undefined | false>;

export function svgEl<K extends keyof SVGElementTagNameMap>(doc: Document, tag: K, attrs: Attrs = {}, parent?: Element | null): SVGElementTagNameMap[K] {
  const el = doc.createElementNS(SVG_NS, tag) as SVGElementTagNameMap[K];
  setAttrs(el, attrs);
  if (parent) parent.appendChild(el);
  return el;
}

export function setAttrs(el: Element, attrs: Attrs): void {
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    el.setAttribute(k, String(v));
  }
}

/** A `<text>` whose content is set as text, never parsed. */
export function svgText(doc: Document, attrs: Attrs, text: string, parent?: Element | null): SVGTextElement {
  const t = svgEl(doc, "text", attrs, parent);
  t.textContent = text;
  return t;
}

export function clearEl(el: Element): void {
  while (el.firstChild) el.removeChild(el.firstChild);
}

/** The closest ancestor (or self) of an event target that carries `data-kind`. */
export function itemAt(target: EventTarget | null, root: Element): SVGElement | null {
  let n = target instanceof Element ? target : null;
  while (n && n !== root) {
    if (n.hasAttribute("data-kind")) return n as SVGElement;
    n = n.parentElement;
  }
  return null;
}
