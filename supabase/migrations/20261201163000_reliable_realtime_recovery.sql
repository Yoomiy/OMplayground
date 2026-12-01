ALTER TABLE public.classroom_close_jobs
  ADD COLUMN attendance_finalized boolean NOT NULL DEFAULT false;

ALTER TABLE public.game_sessions
  ADD COLUMN native_round uuid NOT NULL DEFAULT '00000000-0000-0000-0000-000000000000',
  ADD COLUMN native_round_started_at timestamptz NOT NULL DEFAULT '-infinity',
  ADD COLUMN native_completion_id uuid;

ALTER TABLE public.game_pending_completions
  ADD COLUMN round_id uuid,
  ADD COLUMN completion_id uuid;

-- A rematch advances the round. Reconnects, pauses, and roster changes keep it.
CREATE FUNCTION private.advance_game_round() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF OLD.status = 'completed' AND NEW.status = 'playing' THEN
    -- Updated game servers supply a stable round ID for rematch retries.
    IF NEW.native_round = OLD.native_round THEN
      NEW.native_round := gen_random_uuid();
    END IF;
    NEW.native_round_started_at := clock_timestamp();
    NEW.native_completion_id := NULL;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.advance_game_round() FROM PUBLIC;
CREATE TRIGGER advance_game_round BEFORE UPDATE OF status ON public.game_sessions
FOR EACH ROW EXECUTE FUNCTION private.advance_game_round();

-- Keep the original session key so existing jobs and workers can finish during rollout.
CREATE FUNCTION public.queue_game_round_completion(
  p_session_id uuid,
  p_round_id uuid,
  p_completion_id uuid,
  p_game_state jsonb,
  p_stopped_by uuid,
  p_connected_player_ids uuid[],
  p_connected_player_names text[],
  p_ended_at timestamptz
) RETURNS void
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE round_started_at timestamptz;
BEGIN
  -- Serialize enqueues and flushes on the same row before touching the outbox.
  SELECT native_round_started_at INTO round_started_at
  FROM public.game_sessions WHERE id = p_session_id AND native_round = p_round_id FOR UPDATE;
  IF NOT FOUND THEN RETURN; END IF;

  INSERT INTO public.game_pending_completions AS job (
    session_id, round_id, completion_id, game_state, stopped_by,
    connected_player_ids, connected_player_names, ended_at
  ) VALUES (
    p_session_id, p_round_id, p_completion_id, p_game_state, p_stopped_by,
    p_connected_player_ids, p_connected_player_names, p_ended_at
  )
  ON CONFLICT (session_id) DO UPDATE SET
    round_id = EXCLUDED.round_id, completion_id = EXCLUDED.completion_id,
    game_state = EXCLUDED.game_state, stopped_by = EXCLUDED.stopped_by,
    connected_player_ids = EXCLUDED.connected_player_ids,
    connected_player_names = EXCLUDED.connected_player_names, ended_at = EXCLUDED.ended_at
  WHERE job.round_id <> EXCLUDED.round_id
    OR (job.round_id IS NULL AND job.ended_at < round_started_at);
END;
$$;
REVOKE ALL ON FUNCTION public.queue_game_round_completion(uuid, uuid, uuid, jsonb, uuid, uuid[], text[], timestamptz)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.queue_game_round_completion(uuid, uuid, uuid, jsonb, uuid, uuid[], text[], timestamptz)
  TO service_role;

CREATE OR REPLACE FUNCTION public.flush_game_completions(p_session_id uuid DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE
  target uuid;
  pending public.game_pending_completions%ROWTYPE;
BEGIN
  FOR target IN
    SELECT session_id FROM public.game_pending_completions
    WHERE p_session_id IS NULL OR session_id = p_session_id
    ORDER BY session_id LIMIT 100
  LOOP
    PERFORM id FROM public.game_sessions WHERE id = target FOR UPDATE;
    SELECT * INTO pending FROM public.game_pending_completions WHERE session_id = target FOR UPDATE;
    IF NOT FOUND THEN CONTINUE; END IF;

    UPDATE public.game_sessions SET
      status = 'completed',
      game_state = CASE WHEN status = 'completed' THEN game_state ELSE pending.game_state END,
      connected_player_ids = pending.connected_player_ids,
      connected_player_names = pending.connected_player_names,
      ended_at = CASE WHEN status = 'completed' THEN ended_at ELSE pending.ended_at END,
      last_activity = greatest(last_activity, pending.ended_at),
      stopped_by = pending.stopped_by, native_completion_id = pending.completion_id,
      is_open = CASE WHEN pending.stopped_by IS NOT NULL THEN false ELSE is_open END
    WHERE id = target
      AND (native_round = pending.round_id OR (
        pending.round_id IS NULL AND pending.ended_at >= native_round_started_at
      ))
      AND (status <> 'completed' OR (pending.stopped_by IS NOT NULL AND stopped_by IS NULL));
    DELETE FROM public.game_pending_completions WHERE session_id = target;
  END LOOP;
END;
$$;

CREATE FUNCTION public.flush_game_round_completion(p_session_id uuid, p_round_id uuid, p_completion_id uuid)
RETURNS text LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  PERFORM public.flush_game_completions(p_session_id);
  IF EXISTS (
    SELECT 1 FROM public.game_sessions
    WHERE id = p_session_id AND native_round = p_round_id AND status = 'completed'
      AND native_completion_id = p_completion_id
  ) THEN
    RETURN 'applied';
  END IF;
  RETURN 'superseded';
END;
$$;
REVOKE ALL ON FUNCTION public.flush_game_round_completion(uuid, uuid, uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.flush_game_round_completion(uuid, uuid, uuid) TO service_role;
