-- Migration: Create analysis_cache table for persisting repo analysis results.
-- This table stores the full analysis output so it survives backend restarts
-- and repo directory cleanup.

CREATE TABLE IF NOT EXISTS analysis_cache (
    repo_id TEXT PRIMARY KEY,
    repo_name TEXT NOT NULL,
    owner TEXT DEFAULT '',
    result_json JSONB NOT NULL,
    created_at TIMESTAMPTZ DEFAULT NOW(),
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

-- Index for cleanup queries (find stale caches)
CREATE INDEX IF NOT EXISTS idx_analysis_cache_updated ON analysis_cache (updated_at);

-- Row Level Security on, with no policies: only the backend's service role, which bypasses
-- RLS, can read or write. This file used to add the policy dropped here. Without
-- "TO service_role" it opened every user's analysis to the public anon key the browser has.
ALTER TABLE analysis_cache ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "Service role full access on analysis_cache" ON analysis_cache;
