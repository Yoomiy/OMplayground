ALTER TABLE public.game_sessions
  ADD COLUMN paused_at timestamptz,
  ADD COLUMN game_result jsonb;

-- Heartbeats, reconnect checks and checkpoint writes can update last_activity
-- while a game is paused. Only entering the paused state starts a new window.
CREATE FUNCTION public.track_game_save_retention()
RETURNS trigger LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  NEW.paused_at := NULL;
  IF NEW.classroom_id IS NOT NULL OR NEW.invitation_code LIKE 'class-draw-%' THEN
    NEW.game_result := NULL;
    RETURN NEW;
  END IF;

  IF NEW.status = 'paused' THEN
    IF TG_OP = 'UPDATE' AND OLD.status = 'paused' THEN
      NEW.paused_at := coalesce(OLD.paused_at, OLD.last_activity);
    ELSIF TG_OP = 'UPDATE' AND NEW.last_activity IS DISTINCT FROM OLD.last_activity THEN
      -- A recovering service can supply the time of the last durable save.
      NEW.paused_at := least(NEW.last_activity, statement_timestamp());
    ELSE
      NEW.paused_at := statement_timestamp();
    END IF;
  END IF;

  IF NEW.status = 'completed' THEN
    IF TG_OP = 'UPDATE' AND OLD.status = 'completed' THEN
      -- Only a trusted write clearing the full snapshot can store its result.
      IF OLD.game_state IS NULL OR NEW.game_state IS NOT NULL THEN
        NEW.game_result := OLD.game_result;
      END IF;
      RETURN NEW;
    END IF;
    NEW.ended_at := coalesce(NEW.ended_at, statement_timestamp());
  END IF;

  NEW.game_result := NULL;
  RETURN NEW;
END $$;

CREATE TRIGGER game_sessions_save_retention
  BEFORE INSERT OR UPDATE OF status, last_activity, paused_at, game_state, game_result
  ON public.game_sessions FOR EACH ROW EXECUTE FUNCTION public.track_game_save_retention();
REVOKE EXECUTE ON FUNCTION public.track_game_save_retention() FROM PUBLIC, anon, authenticated;

CREATE INDEX game_sessions_pause_expiry
  ON public.game_sessions (coalesce(paused_at, last_activity), id)
  WHERE status = 'paused' AND classroom_id IS NULL AND invitation_code NOT LIKE 'class-draw-%';

CREATE INDEX game_sessions_completed_save_expiry
  ON public.game_sessions (coalesce(ended_at, last_activity), id)
  WHERE status = 'completed' AND game_state IS NOT NULL
    AND classroom_id IS NULL AND invitation_code NOT LIKE 'class-draw-%';

-- Invoked by the game server. Bound work per run and skip concurrent room
-- updates. Dates on pre-migration rows fall back to their last activity.
CREATE FUNCTION public.cleanup_game_saves()
RETURNS void LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  ts timestamptz := statement_timestamp();
  previous_authority text := current_setting('playground.allow_game_session_authority_write', true);
BEGIN
  PERFORM set_config('playground.allow_game_session_authority_write', 'true', true);

  WITH expired_pauses AS (
    SELECT s.id FROM public.game_sessions s
    WHERE s.status = 'paused'
      AND s.classroom_id IS NULL AND s.invitation_code NOT LIKE 'class-draw-%'
      AND coalesce(s.paused_at, s.last_activity) <= ts - interval '720 hours'
    ORDER BY coalesce(s.paused_at, s.last_activity), s.id
    LIMIT 64 FOR UPDATE OF s SKIP LOCKED
  )
  UPDATE public.game_sessions s SET status = 'completed', ended_at = ts
  FROM expired_pauses e WHERE s.id = e.id;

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
        'scores', s.game_state -> 'scores', s.game_state -> 'seats',
        'drawReason', s.game_state -> 'drawReason'
      )
    END,
    game_state = NULL
  FROM expired_saves e WHERE s.id = e.id;

  PERFORM set_config('playground.allow_game_session_authority_write', coalesce(previous_authority, ''), true);
END $$;

REVOKE ALL ON FUNCTION public.cleanup_game_saves() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_game_saves() TO service_role;

-- Keep the world row and its moderation/chat graph. Releasing just the saved
-- checkpoints lets the existing Storage collector handle unreferenced files.
CREATE OR REPLACE FUNCTION public.voxel_prune_checkpoints()
RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  cutoff timestamptz := statement_timestamp() - interval '24 hours';
  superseded bigint;
  completed bigint;
BEGIN
  -- A prune touches checkpoints across worlds. Serialize the two deletes so
  -- replicas cannot each hold checkpoint rows the other needs to release.
  IF NOT pg_try_advisory_xact_lock(hashtext('public.voxel_prune_checkpoints')::bigint) THEN
    RETURN 0;
  END IF;

  DELETE FROM public.voxel_checkpoints c USING public.voxel_worlds w
  WHERE c.world_id = w.world_id AND c.sequence <> w.checkpoint_sequence
    AND c.created_at < cutoff;
  GET DIAGNOSTICS superseded = ROW_COUNT;

  WITH completed_worlds AS (
    SELECT w.world_id FROM public.voxel_worlds w
    JOIN public.game_sessions s ON s.id = w.session_id
    WHERE s.status = 'completed' AND coalesce(s.ended_at, s.last_activity) <= cutoff
      AND s.classroom_id IS NULL AND s.invitation_code NOT LIKE 'class-draw-%'
      AND w.checkpoint_sequence > 0
      AND (w.lease_expires_at IS NULL OR w.lease_expires_at <= statement_timestamp())
    ORDER BY coalesce(s.ended_at, s.last_activity), s.id
    LIMIT 64 FOR UPDATE OF w, s SKIP LOCKED
  ), released_worlds AS (
    UPDATE public.voxel_worlds w SET checkpoint_sequence = 0
    FROM completed_worlds c WHERE w.world_id = c.world_id
    RETURNING w.world_id
  )
  DELETE FROM public.voxel_checkpoints c USING released_worlds w
  WHERE c.world_id = w.world_id;
  GET DIAGNOSTICS completed = ROW_COUNT;

  RETURN superseded + completed;
END $$;
