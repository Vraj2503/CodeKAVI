/**
 * Text measurement, done before layout: block sizes come from their labels.
 *
 * On the client a 2D canvas measures with the app's own faces (Geist, Geist Mono, read from the
 * `--font-geist-*` variables next/font sets on <html>). Where there is no canvas (jsdom, SSR) a
 * per-character estimate stands in, so layout still runs in tests. Nothing here touches the
 * DOM at import time.
 */

export type FontKind = "sans" | "mono";
/** Width in px of `text` at `size` px and `weight`, in the sans or mono face. */
export type TextMeasurer = (text: string, size: number, weight: number, family: FontKind) => number;

const FALLBACK_FAMILY: Record<FontKind, string> = {
  sans: '"Geist", ui-sans-serif, system-ui, sans-serif',
  mono: '"Geist Mono", ui-monospace, SFMono-Regular, monospace',
};

const cache = new Map<string, number>();
let injected: TextMeasurer | null = null;
let ctx: CanvasRenderingContext2D | null | undefined; // undefined: not tried yet
let families: Record<FontKind, string> | null = null;
let fontsHooked = false;

/** Use `m` for every measurement (tests, or a custom face). `null` restores the default. */
export function setTextMeasurer(m: TextMeasurer | null): void {
  injected = m;
  cache.clear();
}

/** Forget measured widths (fonts finished loading, or the faces changed). */
export function clearTextCache(): void {
  cache.clear();
}

/**
 * The estimate used without a canvas: Geist's advance widths, grouped. Mono is 0.6 em flat.
 * Close enough for layout to keep its shape; the canvas is used whenever it exists.
 */
export function estimateTextWidth(text: string, size: number, weight: number, family: FontKind): number {
  if (family === "mono") return text.length * size * 0.6;
  let em = 0;
  for (const ch of text) {
    if (" il.,:;'|!`".includes(ch)) em += 0.28;
    else if ("ftjrI()[]{}/\\-".includes(ch)) em += 0.38;
    else if ("mwMW@".includes(ch)) em += 0.86;
    else if (ch >= "A" && ch <= "Z") em += 0.68;
    else if (ch >= "0" && ch <= "9") em += 0.58;
    else em += 0.55;
  }
  return em * size * (weight >= 600 ? 1.04 : 1);
}

function isJsdom(): boolean {
  return typeof navigator !== "undefined" && /jsdom/i.test(navigator.userAgent || "");
}

function canvasCtx(): CanvasRenderingContext2D | null {
  if (ctx !== undefined) return ctx;
  ctx = null;
  if (typeof document === "undefined" || isJsdom()) return ctx;
  try {
    ctx = document.createElement("canvas").getContext("2d");
  } catch {
    ctx = null;
  }
  if (!fontsHooked && typeof document.fonts !== "undefined") {
    fontsHooked = true;
    document.fonts.addEventListener("loadingdone", () => cache.clear());
  }
  return ctx;
}

function resolveFamilies(): Record<FontKind, string> {
  if (families) return families;
  families = { ...FALLBACK_FAMILY };
  if (typeof document !== "undefined" && typeof getComputedStyle === "function") {
    const css = getComputedStyle(document.documentElement);
    const sans = css.getPropertyValue("--font-geist-sans").trim();
    const mono = css.getPropertyValue("--font-geist-mono").trim();
    if (sans) families.sans = `${sans}, ui-sans-serif, system-ui, sans-serif`;
    if (mono) families.mono = `${mono}, ui-monospace, SFMono-Regular, monospace`;
  }
  return families;
}

/** The CSS font-family stacks the measurer uses (and the scene's CSS draws with). */
export function fontFamilies(): Record<FontKind, string> {
  return resolveFamilies();
}

export function textW(text: string, size: number, weight = 600, family: FontKind = "sans"): number {
  const k = `${weight}|${size}|${family}|${text}`;
  const hitW = cache.get(k);
  if (hitW !== undefined) return hitW;
  let w: number;
  if (injected) w = injected(text, size, weight, family);
  else {
    const c = canvasCtx();
    if (c) {
      c.font = `${weight} ${size}px ${resolveFamilies()[family]}`;
      w = c.measureText(text).width;
    } else w = estimateTextWidth(text, size, weight, family);
  }
  cache.set(k, w);
  return w;
}

/** `text` cut to fit `maxW` px, ending in an ellipsis when it was cut. */
export function fitW(text: string, maxW: number, size: number, weight = 600, family: FontKind = "sans"): string {
  const s = String(text);
  if (textW(s, size, weight, family) <= maxW) return s;
  const chars = [...s];
  const cut = (n: number) => `${chars.slice(0, n).join("").trimEnd()}…`;
  // the longest prefix that still fits with its ellipsis
  let lo = 0;
  let hi = chars.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (textW(cut(mid), size, weight, family) <= maxW) lo = mid;
    else hi = mid - 1;
  }
  return cut(lo);
}

/** Split after `_`, `/` and `-`, keeping the separator on the left piece: "a_b/c" → ["a_", "b/", "c"]. */
export function splitAfterSeparators(s: string): string[] {
  const out: string[] = [];
  let cur = "";
  for (const ch of s) {
    cur += ch;
    if (ch === "_" || ch === "/" || ch === "-") {
      out.push(cur);
      cur = "";
    }
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * Word-wrap `label` into at most `maxLines` lines of `maxW` px. A single word too wide to fit
 * breaks after `_`, `/` or `-`. Overflow past the last line ends in an ellipsis.
 */
export function wrap(label: string, size: number, maxW: number, maxLines = 2, family: FontKind = "sans", weight = 600): string[] {
  const text = String(label);
  let words = text.split(/\s+/).filter(Boolean);
  if (words.length === 1 && textW(words[0], size, weight, family) > maxW) words = splitAfterSeparators(text.trim());
  const lines: string[] = [];
  let cur = "";
  for (const w of words) {
    const joiner = cur && !/[_/-]$/.test(cur) ? " " : "";
    const t = cur ? cur + joiner + w : w;
    if (!cur || textW(t, size, weight, family) <= maxW) cur = t;
    else {
      lines.push(cur);
      cur = w;
    }
  }
  if (cur) lines.push(cur);
  if (lines.length > maxLines) {
    const keep = lines.slice(0, maxLines);
    // the overflow rejoins the last line with the joiner the words had (the mockup dropped the space)
    let last = keep[maxLines - 1];
    for (const rest of lines.slice(maxLines)) last += (/[_/-]$/.test(last) ? "" : " ") + rest;
    while (textW(`${last}…`, size, weight, family) > maxW && last.length > 1) last = last.slice(0, -1);
    keep[maxLines - 1] = `${last}…`;
    return keep;
  }
  return lines;
}

/** Wait (at most `ms`) for the faces to load, so the first layout measures the real fonts. */
export async function fontsReady(ms = 1500): Promise<void> {
  if (typeof document === "undefined" || typeof document.fonts === "undefined" || isJsdom()) return;
  const f = resolveFamilies();
  const loads = ["600 14px", "600 12.5px", "600 11px", "500 11.5px", "500 10px"].map((w, i) =>
    document.fonts.load(`${w} ${i >= 3 ? f.mono : f.sans}`).catch(() => []),
  );
  await Promise.race([Promise.all(loads), new Promise((res) => setTimeout(res, ms))]);
  cache.clear();
}
