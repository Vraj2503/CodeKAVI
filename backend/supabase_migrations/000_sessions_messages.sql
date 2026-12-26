-- Migration 000: each user's list of analyzed repositories, and the chat kept with each.
--
-- These two tables were first created by hand, so this is written from what the app reads and
-- writes (frontend/lib/sessions.ts, backend/rune/routes/chat.py). Where they exist already it
-- leaves the tables as they are and only adds the policies below.

CREATE TABLE IF NOT EXISTS sessions (
    id                   UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    user_id              UUID        NOT NULL REFERENCES auth.users (id),
    repo_id              TEXT        NOT NULL,
    repo_name            TEXT        NOT NULL,
    owner                TEXT        NOT NULL DEFAULT '',
    github_url           TEXT        NOT NULL DEFAULT '',
    total_files          INTEGER     NOT NULL DEFAULT 0,
    total_size_formatted TEXT        NOT NULL DEFAULT '',
    languages            JSONB       NOT NULL DEFAULT '{}',
    created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS messages (
    id         UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id UUID        NOT NULL REFERENCES sessions (id),
    role       TEXT        NOT NULL,
    content    TEXT        NOT NULL,
    sources    JSONB       NOT NULL DEFAULT '[]',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions (user_id, updated_at);
CREATE INDEX IF NOT EXISTS idx_messages_session ON messages (session_id, created_at);

-- The browser reads and writes both tables itself, with the public anon key and the user's
-- login, so these policies are what keeps users out of each other's rows. There is none for
-- DELETE: that goes through the backend, which removes the analysis too.
ALTER TABLE sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE messages ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Users read their own sessions" ON sessions;
CREATE POLICY "Users read their own sessions" ON sessions
    FOR SELECT TO authenticated USING (user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "Users add their own sessions" ON sessions;
CREATE POLICY "Users add their own sessions" ON sessions
    FOR INSERT TO authenticated WITH CHECK (user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "Users update their own sessions" ON sessions;
CREATE POLICY "Users update their own sessions" ON sessions
    FOR UPDATE TO authenticated
    USING (user_id = (SELECT auth.uid())) WITH CHECK (user_id = (SELECT auth.uid()));

DROP POLICY IF EXISTS "Users read their own messages" ON messages;
CREATE POLICY "Users read their own messages" ON messages
    FOR SELECT TO authenticated
    USING (session_id IN (SELECT id FROM sessions WHERE user_id = (SELECT auth.uid())));

DROP POLICY IF EXISTS "Users add their own messages" ON messages;
CREATE POLICY "Users add their own messages" ON messages
    FOR INSERT TO authenticated
    WITH CHECK (session_id IN (SELECT id FROM sessions WHERE user_id = (SELECT auth.uid())));
