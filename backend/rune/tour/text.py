"""The tour's prose: one model pass per commit, started on the first Tour open (decision 2026-12-18).

Step 1 groups the files into stages by what they do together (label, kind), writes the repo's intro
and three example questions. Step 2 writes each stage's stop: lede, how it works (with citations), a
code excerpt worth reading, why it's built that way (with a citation), a "why" question for recall,
a design question for the deck and two facts worth remembering.

Every citation must point inside an excerpt the model was shown, or it is dropped; code lines come
from the source, never from the model. Strings are plain text with backticks for identifiers: the
frontend renders them as text, so nothing the model writes reaches the page as HTML.
"""

from __future__ import annotations

import asyncio
import json
import logging
import re
import time
from collections.abc import Awaitable, Callable
from typing import Any

from rune.exceptions import ProviderError, RateLimitError
from rune.fact_store import file_description, lead_symbol, top_symbols
from rune.llm.prompts import UNTRUSTED_CODE_DISCLAIMER
from rune.llm.providers import get_provider
from rune.tour.model import KIND_CAT, MAX_STAGES, MODEL_VERSION

logger = logging.getLogger(__name__)

TEXT_VERSION = 1
#: A pending marker older than this belongs to a job that died: start again.
PENDING_STALE_S = 300
#: Stage prompts in flight at once (Groq's per-minute token limit is the constraint).
STAGE_CONCURRENCY = 3
#: Files the grouping prompt lists (the most important); the rest are placed by their imports.
GROUP_MAX_FILES = 220
#: Files described per stage prompt.
STAGE_FILES = 12
EXCERPTS_PER_STAGE = 3
EXCERPT_MAX_LINES = 40
CODE_MAX_LINES = 24
#: Characters of one excerpt line the model sees (a minified line would fill the prompt).
EXCERPT_LINE_CHARS = 240
#: Output budgets. A reasoning model spends part of them thinking; the grouping lists every file.
GROUP_MAX_TOKENS = 8000
STOP_MAX_TOKENS = 3000

ReadLines = Callable[[str], Awaitable[list[str] | None]]

_LANG = {".py": "py", ".ts": "ts", ".tsx": "ts", ".js": "js", ".jsx": "js", ".mjs": "js", ".go": "go", ".rs": "rs"}
_SLUG = re.compile(r"[^a-z0-9]+")
#: HTML a model might write. Generics such as `List<T>` or `Promise<void>` aren't tags and stay.
_TAG = re.compile(
    r"</?(?:a|b|i|u|s|em|strong|code|pre|br|hr|p|div|span|ul|ol|li|h[1-6]|img|table|thead|tbody|tr|td|th"
    r"|sup|sub|small|mark|blockquote|script|style|iframe|svg)\b[^<>]{0,200}>"
)


class TextError(Exception):
    """No provider produced usable JSON."""


GROUP_SYSTEM = f"""You map a code repository into the stages of a guided tour: the parts an engineer new to it \
should learn, in the order a request or a job moves through them.

Return JSON:
{{"intro": "2-3 sentences: what this repository is and how it is built, for someone who has never seen it",
  "examples": ["three short questions a newcomer might ask about this codebase"],
  "stages": [{{"id": "lowercase-kebab, 1-2 words", "label": "1-3 plain words", "kind": "entry|process|transform|store",
              "files": ["paths from the list"]}}]}}

Rules:
- 5 to {MAX_STAGES} stages. Group files by what they do together, not by folder alone. A frontend is usually \
one or two stages unless its parts do very different jobs.
- kind: entry = where requests or jobs come in (routes, CLI, pages); process = logic that coordinates; \
transform = parsing, analysis, ML, maths; store = code that persists or caches data.
- Use only paths from the list, each in at most one stage. A file you can't place: leave it out.
- Plain text only. Put code identifiers in backticks. No markdown, no HTML.

{UNTRUSTED_CODE_DISCLAIMER}"""

STOP_SYSTEM = f"""You write one stop of a guided tour through a code repository, for an engineer new to it. \
Be concrete and brief. Every claim must be backed by the excerpts.

Return JSON:
{{"label": "1-3 words naming this stage",
  "lede": "2 sentences: what this stage does and why it exists",
  "how": [{{"text": "one sentence on one step of how it works", "cite": {{"file": "path", "line": 0, "end": 0}}}}],
  "code": {{"file": "path", "start": 0, "end": 0, "hl": [0]}},
  "why": "2-3 sentences: one design choice visible in the excerpts, and what it trades off",
  "why_cite": {{"file": "path", "line": 0, "end": 0}},
  "why_q": "a question whose answer is the why paragraph, starting with Why",
  "question": {{"text": "an interview-style design question about this stage", "hint": "one sentence on where to look"}},
  "recall": [{{"text": "a non-obvious fact worth remembering, one sentence", "cite": {{"file": "path", "line": 0}}}}]}}

Rules:
- "how": 3 or 4 items, in the order things happen. "recall": 2 items.
- "code": 6 to {CODE_MAX_LINES} lines from one excerpt, the lines worth reading first; "hl": up to 3 key lines.
- Cite only lines inside the excerpts shown, with the file path exactly as given and the line numbers as numbered.
- If the excerpts don't show something, don't claim it.
- Plain text only. Put code identifiers in backticks. No markdown, no HTML, no lists inside strings.

{UNTRUSTED_CODE_DISCLAIMER}"""


def _clip(text: Any, limit: int) -> str:
    s = re.sub(r"\s+", " ", str(text or "")).strip()
    s = _TAG.sub("", s)  # no markup survives, even if a model writes some
    return s if len(s) <= limit else s[: limit - 1].rstrip() + "…"


def _items(value: Any) -> list:
    """A list from a model's JSON, or [] when it wrote something else there."""
    return value if isinstance(value, list) else []


def _parse_json(text: str) -> dict | None:
    text = (text or "").strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*|\s*```$", "", text)
    try:
        data = json.loads(text)
    except (ValueError, TypeError):
        m = re.search(r"\{.*\}", text, re.S)
        if not m:
            return None
        try:
            data = json.loads(m.group(0))
        except ValueError:
            return None
    return data if isinstance(data, dict) else None


async def complete_json(system: str, user: str, *, max_tokens: int, user_id: str | None) -> tuple[dict, dict]:
    """Groq first; Gemini when Groq fails, rate-limits or twice returns something that isn't JSON.

    Groq gets one try per call (no backoff sleeps) and low reasoning effort: a rate limit goes
    to Gemini at once, and the prose is short.
    """
    errors: list[str] = []
    for name in ("groq", "gemini"):
        try:
            provider = get_provider(name)
        except Exception as e:  # not configured
            errors.append(f"{name}: {type(e).__name__}")
            continue
        for _ in range(2):
            try:
                content, usage = await provider.generate_with_usage(
                    system,
                    user,
                    temperature=0.2,
                    max_tokens=max_tokens,
                    json_mode=True,
                    user_id=user_id,
                    retry_rate_limit=False,
                    reasoning_effort="low",
                )
            except (RateLimitError, ProviderError) as e:
                errors.append(f"{name}: {type(e).__name__}")
                break
            except Exception as e:  # SDK errors: try the other provider
                logger.warning("tour text: %s call failed: %s", name, e)
                errors.append(f"{name}: {type(e).__name__}")
                break
            data = _parse_json(content)
            if data is not None:
                tokens = int((usage or {}).get("total_tokens") or 0)
                return data, {"provider": name, "model": getattr(provider, "model_name", name), "tokens": tokens}
            errors.append(f"{name}: invalid JSON")
    raise TextError("; ".join(errors) or "no provider")


# ── Step 1: grouping ──────────────────────────────────────────────────────


def _file_line(path: str, f: dict | None, routes: list[str]) -> str:
    text, _ = file_description(f)
    names = ", ".join(str(s.get("name")) for s in top_symbols(f, 3) if s.get("name"))
    parts = [path]
    if text:
        parts.append(_clip(text, 90))
    if routes:
        parts.append("routes: " + ", ".join(routes[:3]))
    if names:
        parts.append("functions: " + names)
    return " | ".join(parts)


def group_prompt(model: dict, facts: dict[str, dict], importance: dict[str, float]) -> tuple[str, list[str]]:
    """The grouping prompt and the paths it lists."""
    files = [f for d in model["stages"].values() for f in d["files"]]
    files.sort(key=lambda f: (-importance.get(f["path"], 0.0), f["path"]))
    listed = files[:GROUP_MAX_FILES]
    repo = model["repo"]
    lines = [f"Repository: {repo['owner']}/{repo['name']} ({repo['shown']} source files; {len(listed)} listed)."]
    lines.append("Files (path | what it is for | routes | key functions):")
    lines += [_file_line(f["path"], facts.get(f["path"]), f.get("routes") or []) for f in listed]
    services = [n for n in model["system"]["nodes"] if n["type"] in ("service", "db") and n["id"].startswith("svc-")]
    if services:
        lines.append("External services it uses: " + ", ".join(f"{n['label']} ({n.get('tag', '')})" for n in services))
    return "\n".join(lines), [f["path"] for f in listed]


def parse_grouping(data: dict, allowed: list[str]) -> dict[str, dict] | None:
    """{stage id: {label, kind, files}} from the model's answer, or None when it isn't usable."""
    ok = set(allowed)
    seen: set[str] = set()
    out: dict[str, dict] = {}
    for raw in _items(data.get("stages"))[:MAX_STAGES]:
        if not isinstance(raw, dict):
            continue
        sid = _SLUG.sub("-", str(raw.get("id") or raw.get("label") or "").lower()).strip("-")[:24]
        files = [p for p in _items(raw.get("files")) if isinstance(p, str) and p in ok and p not in seen]
        if not sid or sid in out or not files:
            continue
        seen.update(files)
        kind = raw.get("kind") if raw.get("kind") in KIND_CAT else ""
        out[sid] = {"label": _clip(raw.get("label") or sid, 32), "kind": kind, "files": files}
    if len(out) < 3 or len(seen) < max(3, len(ok) // 3):
        return None  # too thin to beat the folder map
    return out


# ── Step 2: one stop per stage ────────────────────────────────────────────


async def _excerpts(stage: dict, facts: dict[str, dict], read: ReadLines) -> list[dict]:
    """Up to EXCERPTS_PER_STAGE excerpts: the busiest function of each of the stage's top files
    (a file of classes only, its first class)."""
    out: list[dict] = []
    for f in stage["files"]:
        if len(out) >= EXCERPTS_PER_STAGE:
            break
        sym = lead_symbol(facts.get(f["path"]))
        if not sym:
            continue
        lines = await read(f["path"])
        if not lines:
            continue
        start = max(1, int(sym.get("line") or 1))
        end = int(sym.get("end_line") or start)
        end = min(len(lines), max(start, min(end, start + EXCERPT_MAX_LINES - 1)))
        if start > len(lines):
            continue
        out.append({"file": f["path"], "start": start, "end": end, "lines": lines[start - 1 : end]})
    return out


def stop_prompt(stop: dict, stage: dict, model: dict, facts: dict[str, dict], excerpts: list[dict]) -> str:
    labels = {n["id"]: n["label"] for n in model["system"]["nodes"]}
    lines = [f"Stage: {stop['label']} ({stop['kind']}). Repository: {model['repo']['owner']}/{model['repo']['name']}."]
    lines.append("Files (path | what it is for | routes | key functions):")
    lines += [_file_line(f["path"], facts.get(f["path"]), f.get("routes") or []) for f in stage["files"][:STAGE_FILES]]
    if stage.get("more"):
        lines.append(f"(+{stage['more']} more files)")
    links = []
    for e in model["system"]["edges"]:
        if e["source"] == stop["id"]:
            links.append(f"uses {labels.get(e['target'], e['target'])}: {e['label']}")
        elif e["target"] == stop["id"] and e["source"] != "client":
            links.append(f"used by {labels.get(e['source'], e['source'])}: {e['label']}")
        elif e["target"] == stop["id"]:
            links.append(f"called by the client: {e['label']}")
    if links:
        lines.append("Links: " + "; ".join(links[:10]))
    for ex in excerpts:
        lines.append(f"--- {ex['file']} lines {ex['start']}-{ex['end']} ---")
        lines += [f"{ex['start'] + i} | {text[:EXCERPT_LINE_CHARS]}" for i, text in enumerate(ex["lines"])]
    if not excerpts:
        lines.append("(No code excerpts are available: cite nothing, keep claims to what the file list shows.)")
    return "\n".join(lines)


def _in_excerpt(cite: Any, excerpts: list[dict]) -> dict | None:
    if not isinstance(cite, dict):
        return None
    try:
        line = int(cite.get("line") or cite.get("start") or 0)
        end = int(cite.get("end") or line)
    except (TypeError, ValueError):
        return None
    for ex in excerpts:
        if cite.get("file") == ex["file"] and ex["start"] <= line <= ex["end"]:
            end = min(max(end, line), ex["end"])
            out: dict[str, Any] = {"file": ex["file"], "line": line}
            if end > line:
                out["end"] = end
            return out
    return None


def _code_block(pick: Any, excerpts: list[dict]) -> dict | None:
    """The excerpt lines the model picked (at most CODE_MAX_LINES), else the first excerpt's opening."""
    if not excerpts:
        return None
    pick = pick if isinstance(pick, dict) else {}
    cite = _in_excerpt({"file": pick.get("file"), "line": pick.get("start"), "end": pick.get("end")}, excerpts)
    ex = next((e for e in excerpts if cite and e["file"] == cite["file"]), excerpts[0])
    start = cite["line"] if cite else ex["start"]
    end = cite.get("end", start + CODE_MAX_LINES - 1) if cite else ex["end"]
    end = min(ex["end"], max(start, end), start + CODE_MAX_LINES - 1)
    lines = ex["lines"][start - ex["start"] : end - ex["start"] + 1]
    hl: list[int] = []
    for n in _items(pick.get("hl")):
        try:
            k = int(n)
        except (TypeError, ValueError):
            continue
        if start <= k <= end and k not in hl:
            hl.append(k)
    ext = "." + ex["file"].rsplit(".", 1)[-1].lower() if "." in ex["file"] else ""
    return {"file": ex["file"], "start": start, "lang": _LANG.get(ext, ""), "lines": lines, "hl": hl[:3]}


def parse_stop(data: dict, excerpts: list[dict]) -> dict:
    """The stop's prose, every citation checked against the excerpts."""
    how = []
    for item in _items(data.get("how"))[:4]:
        if isinstance(item, dict) and item.get("text"):
            how.append({"text": _clip(item["text"], 280), "cite": _in_excerpt(item.get("cite"), excerpts)})
    recall = []
    for item in _items(data.get("recall"))[:2]:
        if isinstance(item, dict) and item.get("text"):
            recall.append({"text": _clip(item["text"], 240), "cite": _in_excerpt(item.get("cite"), excerpts)})
    raw_q = data.get("question")
    q: dict = raw_q if isinstance(raw_q, dict) else {}
    return {
        "label": _clip(data.get("label"), 32),
        "lede": _clip(data.get("lede"), 420),
        "how": how,
        "code": _code_block(data.get("code"), excerpts),
        "why": _clip(data.get("why"), 600),
        "whyCite": _in_excerpt(data.get("why_cite"), excerpts),
        "whyQ": _clip(data.get("why_q"), 200),
        "question": {"text": _clip(q.get("text"), 240), "hint": _clip(q.get("hint"), 240)} if q.get("text") else None,
        "recall": recall,
    }


# ── The job ───────────────────────────────────────────────────────────────


async def write_text(
    model_for: Callable[[dict | None], dict],
    facts: dict[str, dict],
    importance: dict[str, float],
    read: ReadLines,
    *,
    user_id: str | None,
) -> dict:
    """Run both steps and return the text artifact (status "ready"). ``model_for(grouping)`` builds the
    tour model for a grouping (None: the folder map). Raises TextError when no provider answers."""
    started = time.monotonic()
    tokens = 0
    meta: dict = {}
    folder_model = model_for(None)
    grouping = None
    intro, examples = "", []
    prompt, listed = group_prompt(folder_model, facts, importance)
    try:
        data, meta = await complete_json(GROUP_SYSTEM, prompt, max_tokens=GROUP_MAX_TOKENS, user_id=user_id)
        tokens += meta.get("tokens", 0)
        grouping = parse_grouping(data, listed)
        intro = _clip(data.get("intro"), 600)
        examples = [_clip(q, 120) for q in _items(data.get("examples")) if isinstance(q, str) and q.strip()][:3]
    except TextError as e:
        logger.warning("tour text: grouping failed, keeping the folder map: %s", e)
    model = model_for(grouping) if grouping else folder_model

    sem = asyncio.Semaphore(STAGE_CONCURRENCY)

    async def one(stop: dict) -> tuple[str, dict | None, int]:
        stage = model["stages"].get(stop["id"])
        if not stage:
            return stop["id"], None, 0
        async with sem:
            try:
                excerpts = await _excerpts(stage, facts, read)
                data, m = await complete_json(
                    STOP_SYSTEM,
                    stop_prompt(stop, stage, model, facts, excerpts),
                    max_tokens=STOP_MAX_TOKENS,
                    user_id=user_id,
                )
                parsed = parse_stop(data, excerpts)
            except Exception as e:  # TextError, a failed read, a reply of the wrong shape
                logger.warning("tour text: stop %s failed: %s", stop["id"], e)
                return stop["id"], None, 0
        meta.update({k: v for k, v in m.items() if k != "tokens"})
        return stop["id"], parsed, int(m.get("tokens") or 0)

    results = await asyncio.gather(*(one(s) for s in model["stops"] if s["id"] != "recap"))
    stops = {sid: text for sid, text, _ in results if text}
    tokens += sum(t for _, _, t in results)
    if not stops:
        raise TextError("no stop was written")
    return {
        "v": TEXT_VERSION,
        "base": MODEL_VERSION,
        "status": "ready",
        "grouping": grouping,
        "intro": intro,
        "examples": examples,
        "stops": stops,
        "provider": meta.get("provider"),
        "model": meta.get("model"),
        "tokens": tokens,
        "seconds": round(time.monotonic() - started, 1),
        "at": int(time.time()),
    }


def usable(text: dict | None) -> bool:
    """Ready prose written by this code for this model version."""
    return bool(
        text and text.get("status") == "ready" and text.get("v") == TEXT_VERSION and text.get("base") == MODEL_VERSION
    )


def pending(text: dict | None) -> bool:
    return bool(text and text.get("status") == "pending" and time.time() - float(text.get("at") or 0) < PENDING_STALE_S)


def design_questions(model: dict, text: dict) -> list[dict]:
    """Deck entries from each stop's design question, citing what the stop cited."""
    out = []
    for stop in model["stops"]:
        t = (text.get("stops") or {}).get(stop["id"])
        if not t or not t.get("question"):
            continue
        cites = [c for c in [t.get("whyCite")] + [h.get("cite") for h in t.get("how") or []] if c]
        out.append(
            {
                "id": f"design:{stop['id']}",
                "group": "design",
                "stage": stop["id"],
                "text": t["question"]["text"],
                "hint": t["question"]["hint"],
                "cites": cites[:4],
            }
        )
    return out
