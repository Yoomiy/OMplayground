-- Keep room metadata available to existing lobby and Realtime consumers.
-- Only the host RPC and trusted game services can read the invitation secret.
ALTER TABLE public.game_sessions
  ALTER COLUMN invitation_code SET DEFAULT replace(gen_random_uuid()::text, '-', '');

REVOKE SELECT, INSERT, UPDATE ON public.game_sessions FROM PUBLIC, anon, authenticated;
REVOKE SELECT (invitation_code), INSERT (invitation_code), UPDATE (invitation_code)
  ON public.game_sessions FROM PUBLIC, anon, authenticated;

DO $$
DECLARE room_columns text;
BEGIN
  SELECT string_agg(quote_ident(attname), ', ' ORDER BY attnum) INTO room_columns
  FROM pg_attribute
  WHERE attrelid = 'public.game_sessions'::regclass
    AND attnum > 0 AND NOT attisdropped AND attname <> 'invitation_code';

  EXECUTE format('GRANT SELECT (%s) ON public.game_sessions TO anon, authenticated', room_columns);
  EXECUTE format('GRANT INSERT (%1$s), UPDATE (%1$s) ON public.game_sessions TO authenticated', room_columns);
END $$;

-- Previously published codes must be replaced. Preserve classroom board keys.
UPDATE public.game_sessions
SET invitation_code = DEFAULT
WHERE classroom_id IS NULL AND invitation_code NOT LIKE 'class-draw-%';

CREATE FUNCTION public.resolve_game_invite(p_code text) RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT s.id
  FROM public.game_sessions s
  WHERE s.invitation_code = p_code
    AND s.classroom_id IS NULL
    AND s.status <> 'completed'
    AND (
      public.is_admin()
      OR EXISTS (
        SELECT 1 FROM public.kid_profiles p
        WHERE p.id = auth.uid() AND p.is_active AND p.gender = s.gender
      )
    )
$$;

CREATE FUNCTION public.get_game_invite_code(p_session_id uuid) RETURNS text
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = ''
AS $$
  SELECT s.invitation_code
  FROM public.game_sessions s
  JOIN public.kid_profiles p ON p.id = s.host_id AND p.is_active
  WHERE s.id = p_session_id AND s.host_id = auth.uid()
    AND s.classroom_id IS NULL AND s.status <> 'completed'
$$;

REVOKE ALL ON FUNCTION public.resolve_game_invite(text), public.get_game_invite_code(uuid)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.resolve_game_invite(text), public.get_game_invite_code(uuid)
  TO authenticated;

-- Merge a join into the current roster under the session row lock. The socket
-- server serializes the corresponding live membership updates for each room.
CREATE FUNCTION public.persist_board_player_join(
  p_session_id uuid,
  p_user_id uuid,
  p_display_name text,
  p_connected_player_ids uuid[],
  p_connected_player_names text[],
  p_room_idle boolean,
  p_peak_player_count integer
) RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path = ''
AS $$
DECLARE
  session public.game_sessions%ROWTYPE;
  new_member boolean;
BEGIN
  SELECT * INTO session FROM public.game_sessions
  WHERE id = p_session_id AND classroom_id IS NULL FOR UPDATE;
  IF NOT FOUND OR session.status = 'completed' THEN
    RAISE EXCEPTION 'SESSION_COMPLETED';
  END IF;
  new_member := NOT (p_user_id = ANY(session.player_ids));
  IF new_member AND session.status = 'paused' THEN
    RAISE EXCEPTION 'NOT_IN_ROSTER';
  END IF;

  UPDATE public.game_sessions
  SET player_ids = CASE WHEN new_member THEN array_append(session.player_ids, p_user_id) ELSE session.player_ids END,
      player_names = CASE WHEN new_member THEN array_append(session.player_names, p_display_name) ELSE session.player_names END,
      connected_player_ids = p_connected_player_ids,
      connected_player_names = p_connected_player_names,
      status = CASE WHEN session.status = 'waiting' AND NOT p_room_idle
        AND (new_member OR cardinality(p_connected_player_ids) > 1)
        THEN 'playing'::public.game_session_status ELSE session.status END,
      last_activity = clock_timestamp(),
      peak_player_count = greatest(session.peak_player_count, p_peak_player_count)
  WHERE id = p_session_id;
  RETURN new_member;
END;
$$;

REVOKE ALL ON FUNCTION public.persist_board_player_join(uuid, uuid, text, uuid[], text[], boolean, integer)
  FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.persist_board_player_join(uuid, uuid, text, uuid[], text[], boolean, integer)
  TO service_role;
