/**
 * Text helpers for the tour panels. Model-written prose arrives as plain text with
 * backticks around identifiers; it is rendered as text nodes (never HTML).
 */

import { Fragment, type ReactNode } from "react";
import type { Cite, TourModel } from "./types";

export const base = (p: string) => p.split("/").pop() || p;

export const fmt = (n: number) => Number(n).toLocaleString("en-US");

export const plural = (n: number, one: string, many = `${one}s`) =>
  `${fmt(n)} ${n === 1 ? one : many}`;

/** A GitHub link to a file (and lines) at the analysed commit, or null when unknown. */
export function ghUrl(
  repo: TourModel["repo"],
  file: string,
  line?: number,
  end?: number,
): string | null {
  if (!repo.github) return null;
  const ref = repo.sha || "HEAD";
  const anchor = line ? `#L${line}${end && end !== line ? `-L${end}` : ""}` : "";
  const path = file.split("/").map(encodeURIComponent).join("/");
  return `${repo.github}/blob/${ref}/${path}${anchor}`;
}

export const citeLabel = (c: Cite) => `${base(c.file)}:${c.line}`;

/** `text with \`code\`` → text and <code> nodes. */
export function RichText({ text }: { text: string | null | undefined }) {
  if (!text) return null;
  const parts = text.split(/(`[^`\n]{1,120}`)/g);
  return (
    <>
      {parts.map((part, i) =>
        part.length > 2 && part.startsWith("`") && part.endsWith("`") ? (
          <code key={i} className="tour-code-inline">
            {part.slice(1, -1)}
          </code>
        ) : (
          <Fragment key={i}>{part}</Fragment>
        ),
      )}
    </>
  );
}

/* ── Syntax tokens (port of the mockup's highlight(), as data not HTML) ── */

export type TokenKind = "kw" | "str" | "com" | "num" | "fn" | "";
export interface Token {
  k: TokenKind;
  s: string;
}

const PY_KW =
  /^(def|class|return|if|else|elif|for|in|not|and|or|is|None|True|False|import|from|as|with|while|raise|try|except|finally|async|await|lambda|self|pass|yield|global|nonlocal|del|assert|break|continue)$/;
const JS_KW =
  /^(const|let|var|function|return|if|else|await|async|new|throw|import|from|export|default|class|extends|try|catch|finally|for|of|in|while|switch|case|break|continue|typeof|instanceof|null|undefined|true|false|this|interface|type|enum|implements|public|private|protected|readonly|as|void|yield|static|get|set)$/;

export function highlight(lines: string[], lang: string): Token[][] {
  const kw = lang === "py" ? PY_KW : JS_KW;
  let inTriple = false;
  return lines.map((ln) => {
    const out: Token[] = [];
    const push = (k: TokenKind, s: string) => {
      if (!s) return;
      const last = out[out.length - 1];
      if (last && last.k === k) last.s += s;
      else out.push({ k, s });
    };
    let i = 0;
    if (inTriple) {
      const end = ln.indexOf('"""');
      if (end < 0) {
        push("str", ln);
        return out;
      }
      push("str", ln.slice(0, end + 3));
      i = end + 3;
      inTriple = false;
    }
    while (i < ln.length) {
      const rest = ln.slice(i);
      if (lang === "py" && rest.startsWith('"""')) {
        const end = rest.indexOf('"""', 3);
        if (end < 0) {
          push("str", rest);
          inTriple = true;
          break;
        }
        push("str", rest.slice(0, end + 3));
        i += end + 3;
        continue;
      }
      if ((lang === "py" && rest[0] === "#") || (lang !== "py" && rest.startsWith("//"))) {
        push("com", rest);
        break;
      }
      const q = rest[0];
      if (q === '"' || q === "'" || q === "`") {
        let j = 1;
        while (j < rest.length && rest[j] !== q) {
          if (rest[j] === "\\") j++;
          j++;
        }
        push("str", rest.slice(0, j + 1));
        i += j + 1;
        continue;
      }
      const num = /^\d[\d_.]*/.exec(rest);
      if (num && !/[A-Za-z_]/.test(ln[i - 1] || "")) {
        push("num", num[0]);
        i += num[0].length;
        continue;
      }
      const id = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(rest);
      if (id) {
        const w = id[0];
        if (kw.test(w)) push("kw", w);
        else if (rest[w.length] === "(") push("fn", w);
        else push("", w);
        i += w.length;
        continue;
      }
      push("", rest[0]);
      i += 1;
    }
    return out;
  });
}

/** The smallest indent among non-blank lines, so excerpts render flush left. */
export function minIndent(lines: string[]): number {
  const ind = lines.filter((l) => l.trim()).map((l) => /^ */.exec(l)?.[0].length ?? 0);
  return ind.length ? Math.min(...ind) : 0;
}

export function dedent(lines: string[]): string[] {
  const n = minIndent(lines);
  return lines.map((l) => l.slice(Math.min(n, /^ */.exec(l)?.[0].length ?? 0)));
}

export function textOf(node: ReactNode): string {
  return typeof node === "string" ? node : "";
}
