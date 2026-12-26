-- Migration 003: per-file facts for the visualizations (T16).
--
-- One row per file of an analysis: its purpose line and its symbols with their
-- own complexity (facts), and later a one-sentence summary (summary, T34). Kept
-- out of analysis_cache on purpose: chat loads that whole record on every cache
-- miss, while a view reads only the files it shows (.in_("path", ...)).
--
-- Until this runs, the backend keeps these facts in memory and Redis only and
-- logs once that the table is missing; nothing fails.

CREATE TABLE IF NOT EXISTS analysis_file_facts (
    repo_id    TEXT        NOT NULL,
    path       TEXT        NOT NULL,
    facts      JSONB       NOT NULL,
    summary    TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (repo_id, path)
);

-- Row Level Security on, with no policies: only the backend's service role, which
-- bypasses RLS, can read or write. A "FOR ALL USING (true)" policy without
-- "TO service_role" would open the table to the public anon key the browser has.
ALTER TABLE analysis_file_facts ENABLE ROW LEVEL SECURITY;
