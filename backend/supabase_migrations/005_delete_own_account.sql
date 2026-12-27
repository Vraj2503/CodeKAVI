-- Migration 005: what "Delete account" on the dashboard calls
-- (frontend/components/dashboard/DeleteAccount.tsx).
--
-- It runs as the role that creates it (SECURITY DEFINER), because a browser may neither touch
-- the analysis tables nor remove a login. So it checks who is calling and deletes only that
-- user's data. What lives outside Postgres goes with the backend's own clean-ups: copies in
-- memory, in Redis and on disk within a day, search vectors at its next start.

-- Finding a user's analyses, and what other analyses read of them, would otherwise unpack
-- every multi-MB record and run into Supabase's time limit.
CREATE INDEX IF NOT EXISTS idx_analysis_cache_owner_user ON analysis_cache ((result_json->>'owner_user_id'));
CREATE INDEX IF NOT EXISTS idx_analysis_cache_origin ON analysis_cache ((result_json->>'_origin_repo_id'));

CREATE OR REPLACE FUNCTION delete_own_account(expected_user UUID)
RETURNS VOID
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
    caller UUID := auth.uid();
    read_ids TEXT[];
BEGIN
    -- expected_user is the account the page showed; another tab may have switched accounts since.
    IF caller IS NULL OR expected_user IS DISTINCT FROM caller THEN
        RAISE EXCEPTION 'Not signed in to the account to delete.' USING ERRCODE = '42501';
    END IF;

    DELETE FROM public.messages WHERE session_id IN (SELECT id FROM public.sessions WHERE user_id = caller);
    DELETE FROM public.sessions WHERE user_id = caller;
    DELETE FROM public.tour_recall WHERE user_id = caller::TEXT;

    WITH deleted AS (
        DELETE FROM public.analysis_cache WHERE result_json->>'owner_user_id' = caller::TEXT
        RETURNING repo_id, result_json->>'_origin_repo_id' AS origin
    )
    SELECT array_agg(repo_id) || array_agg(origin) INTO read_ids FROM deleted;

    -- An analysis of an unchanged commit is a copy that reads the first one's file facts and
    -- tour, so those stay while anyone's analysis still reads them.
    read_ids := ARRAY(
        SELECT id FROM unnest(read_ids) AS id
        WHERE id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM public.analysis_cache WHERE repo_id = id)
          AND NOT EXISTS (SELECT 1 FROM public.analysis_cache WHERE result_json->>'_origin_repo_id' = id)
    );
    DELETE FROM public.analysis_file_facts WHERE repo_id = ANY (read_ids);
    DELETE FROM public.analysis_tour_artifacts WHERE repo_id = ANY (read_ids);

    DELETE FROM auth.users WHERE id = caller;
END
$$;

REVOKE ALL ON FUNCTION delete_own_account(UUID) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION delete_own_account(UUID) TO authenticated;
