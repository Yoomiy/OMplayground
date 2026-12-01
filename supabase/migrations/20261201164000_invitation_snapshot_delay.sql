CREATE OR REPLACE FUNCTION public.playground_invitation_snapshot() RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT jsonb_build_object(
    'invitations', public.list_game_challenges(),
    'refreshAt', deadline,
    'refreshInMs', CASE WHEN deadline IS NOT NULL THEN
      greatest(0, ceil(extract(epoch FROM deadline - statement_timestamp()) * 1000))
    END
  ) FROM (SELECT private.playground_invitation_deadline() AS deadline) snapshot;
$$;
