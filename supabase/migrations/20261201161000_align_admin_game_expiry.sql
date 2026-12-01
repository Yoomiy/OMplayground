-- Both age-based cleanup paths use the same pause clock. Allocated Voxel
-- sessions can only be changed by the trusted server path.
CREATE FUNCTION public.expire_paused_game_saves(p_include_allocated_voxel boolean)
RETURNS integer LANGUAGE sql SET search_path = '' AS $$
  WITH expired_pauses AS (
    SELECT s.id FROM public.game_sessions s
    WHERE s.status = 'paused'
      AND s.classroom_id IS NULL AND s.invitation_code NOT LIKE 'class-draw-%'
      AND coalesce(s.paused_at, s.last_activity) <= statement_timestamp() - interval '720 hours'
      AND (p_include_allocated_voxel OR NOT EXISTS (
        SELECT 1 FROM public.voxel_worlds w WHERE w.session_id = s.id
      ))
    ORDER BY coalesce(s.paused_at, s.last_activity), s.id
    LIMIT 64 FOR UPDATE OF s SKIP LOCKED
  ), finished AS (
    UPDATE public.game_sessions s SET status = 'completed', ended_at = statement_timestamp()
    FROM expired_pauses e WHERE s.id = e.id
    RETURNING s.id
  )
  SELECT count(*)::integer FROM finished;
$$;

REVOKE ALL ON FUNCTION public.expire_paused_game_saves(boolean) FROM PUBLIC, anon, authenticated, service_role;

CREATE INDEX game_sessions_waiting_expiry
  ON public.game_sessions (last_activity, id)
  WHERE status = 'waiting' AND classroom_id IS NULL AND invitation_code NOT LIKE 'class-draw-%';

CREATE OR REPLACE FUNCTION public.cleanup_game_saves()
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  ts timestamptz := statement_timestamp();
  previous_authority text := current_setting('playground.allow_game_session_authority_write', true);
BEGIN
  PERFORM set_config('playground.allow_game_session_authority_write', 'true', true);
  PERFORM public.expire_paused_game_saves(true);

  -- Presence arrays can outlive a crashed process. Check the actual player
  -- claims and allocation leases before closing an abandoned lobby.
  WITH expired_lobbies AS (
    SELECT s.id FROM public.game_sessions s
    WHERE s.status = 'waiting' AND s.last_activity <= ts - interval '24 hours'
      AND s.classroom_id IS NULL AND s.invitation_code NOT LIKE 'class-draw-%'
      AND NOT EXISTS (
        SELECT 1 FROM public.player_game_claims claim
        WHERE claim.session_id = s.id AND claim.expires_at > ts
      )
      AND NOT EXISTS (
        SELECT 1 FROM public.voxel_worlds w
        WHERE w.session_id = s.id AND w.lease_expires_at > ts
      )
      AND NOT CASE
        WHEN jsonb_typeof(s.game_state -> 'leaseUntil') = 'number'
        THEN (s.game_state ->> 'leaseUntil')::numeric > extract(epoch FROM ts) * 1000
        ELSE false
      END
    ORDER BY s.last_activity, s.id
    LIMIT 64 FOR UPDATE OF s SKIP LOCKED
  )
  UPDATE public.game_sessions s SET
    status = 'completed', ended_at = ts, is_open = false,
    connected_player_ids = '{}', connected_player_names = '{}', connected_observer_ids = '{}'
  FROM expired_lobbies e WHERE s.id = e.id;

  WITH expired_saves AS (
    SELECT s.id FROM public.game_sessions s
    WHERE s.status = 'completed' AND s.game_state IS NOT NULL
      AND s.classroom_id IS NULL AND s.invitation_code NOT LIKE 'class-draw-%'
      AND coalesce(s.ended_at, s.last_activity) <= ts - interval '24 hours'
    ORDER BY coalesce(s.ended_at, s.last_activity), s.id
    LIMIT 64 FOR UPDATE OF s SKIP LOCKED
  )
  UPDATE public.game_sessions s SET
    -- Keep outcomes and scores without retaining the board, world or replay state.
    game_result = CASE
      WHEN s.game_state ->> 'rocket' = 'true' THEN jsonb_build_object(
        'blueScore', coalesce(s.game_state -> 'blueScore', s.game_state #> '{checkpoint,payload,progress,blueScore}'),
        'orangeScore', coalesce(s.game_state -> 'orangeScore', s.game_state #> '{checkpoint,payload,progress,orangeScore}')
      )
      WHEN s.game_state ->> 'wobble' = 'true' THEN jsonb_build_object(
        'races', s.game_state #> '{checkpoint,data,results}'
      )
      WHEN s.game_state ->> 'status' IN ('won', 'draw', 'lost') THEN jsonb_build_object(
        'status', s.game_state -> 'status', 'winner', s.game_state -> 'winner',
        'scores', s.game_state -> 'scores', 'seats', s.game_state -> 'seats',
        'drawReason', s.game_state -> 'drawReason'
      )
    END,
    game_state = NULL
  FROM expired_saves e WHERE s.id = e.id;

  PERFORM set_config('playground.allow_game_session_authority_write', coalesce(previous_authority, ''), true);
END $$;

CREATE OR REPLACE FUNCTION public.admin_expire_old_sessions(p_hours integer DEFAULT 24)
RETURNS jsonb LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  ts timestamptz := statement_timestamp();
  paused_count integer;
  active_count integer;
BEGIN
  IF NOT public.is_admin() THEN
    RAISE EXCEPTION 'forbidden';
  END IF;

  paused_count := public.expire_paused_game_saves(false);

  WITH expired_active AS (
    SELECT s.id FROM public.game_sessions s
    WHERE s.status IN ('waiting', 'playing')
      AND s.last_activity < ts - make_interval(hours => p_hours)
      AND s.classroom_id IS NULL AND s.invitation_code NOT LIKE 'class-draw-%'
      AND NOT EXISTS (SELECT 1 FROM public.voxel_worlds w WHERE w.session_id = s.id)
    FOR UPDATE OF s SKIP LOCKED
  )
  UPDATE public.game_sessions s
  SET status = 'completed', ended_at = ts, last_activity = ts
  FROM expired_active e WHERE s.id = e.id;
  GET DIAGNOSTICS active_count = ROW_COUNT;

  PERFORM public.append_audit_log(
    auth.uid(), 'admin', 'expire_old_sessions', 'system', NULL,
    jsonb_build_object('hours', p_hours, 'updated', paused_count + active_count)
  );
  RETURN jsonb_build_object('completed_sessions', paused_count + active_count);
END $$;
