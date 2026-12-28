-- Supabase SQL: Create RPC function for efficient message counts
-- Run this in the Supabase SQL Editor for your project
--
-- Issue #17: Replaces the N+1 query pattern in sessions.ts
-- where all messages were fetched client-side just to count them.

CREATE OR REPLACE FUNCTION get_session_message_counts(session_ids UUID[])
RETURNS TABLE(session_id UUID, count BIGINT)
LANGUAGE SQL STABLE
AS $$
  SELECT m.session_id, COUNT(*) as count
  FROM messages m
  WHERE m.session_id = ANY(session_ids)
  GROUP BY m.session_id
$$;
