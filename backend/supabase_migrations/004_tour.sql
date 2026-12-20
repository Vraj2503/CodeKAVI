-- Migration 004: the Tour's stored artifacts, and each user's recall cards.
--
-- analysis_tour_artifacts: what the Tour keeps beside an analysis, one row per kind:
-- "calls" (the call traces, extracted during the analysis because the clone may be gone
-- by the time someone opens the Tour) and "text" (the model-written prose, written on the
-- first Tour open of a commit). blob is base64(zlib(json)), the same string Redis holds.
-- Kept out of analysis_cache on purpose: chat loads that whole record on every cache miss.
--
-- tour_recall: one user's spaced-recall cards for one repo (repo_key, the route's name for
-- it, e.g. "owner/repo@commit"), as the Tour's scheduler stores them (store), so the cards follow
-- the user across browsers.
--
-- Until this runs, the backend keeps tour artifacts in memory and Redis only, so they last
-- as long as Redis keeps them (a day); recall cards stay in the browser's localStorage (the
-- recall endpoints answer persist: false); and each store logs once that its table is
-- missing. Nothing fails.

CREATE TABLE IF NOT EXISTS analysis_tour_artifacts (
    repo_id    TEXT        NOT NULL,
    kind       TEXT        NOT NULL,
    blob       TEXT        NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (repo_id, kind)
);

CREATE TABLE IF NOT EXISTS tour_recall (
    user_id    TEXT        NOT NULL,
    repo_key   TEXT        NOT NULL,
    store      JSONB       NOT NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, repo_key)
);

-- Row Level Security on, with no policies: only the backend's service role, which
-- bypasses RLS, can read or write. A "FOR ALL USING (true)" policy without
-- "TO service_role" would open both tables to the public anon key the browser has,
-- and with it every user's recall cards.
ALTER TABLE analysis_tour_artifacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE tour_recall ENABLE ROW LEVEL SECURITY;
