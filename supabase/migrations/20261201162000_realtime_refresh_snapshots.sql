CREATE OR REPLACE FUNCTION public.playground_access_snapshot() RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT jsonb_build_object(
    'admin', EXISTS (SELECT 1 FROM public.admin_profiles WHERE id = auth.uid()),
    'profile', (SELECT jsonb_build_object(
      'role', p.role, 'is_active', p.is_active, 'grade', p.grade, 'gender', p.gender
    ) FROM public.kid_profiles p WHERE p.id = auth.uid()),
    'defaultWindows', CASE WHEN p.is_active AND p.role = 'kid' THEN
      coalesce((SELECT jsonb_agg(to_jsonb(w)) FROM (
        SELECT day_of_week, start_time, end_time, is_active
        FROM public.recess_schedules WHERE is_active
      ) w), '[]'::jsonb) ELSE '[]'::jsonb END,
    'classSchedule', CASE WHEN p.is_active AND p.role = 'kid' THEN (
      SELECT jsonb_build_object('overrideEnabled', s.override_enabled, 'exceptions',
        coalesce((SELECT jsonb_agg(to_jsonb(e)) FROM (
          SELECT day_of_week, start_time, end_time, mode, is_active
          FROM public.class_recess_schedule_exceptions
          WHERE grade = p.grade AND gender = p.gender
        ) e), '[]'::jsonb))
      FROM public.class_recess_schedule_settings s
      WHERE s.grade = p.grade AND s.gender = p.gender
    ) END
  )
  FROM (SELECT auth.uid() AS id) caller
  LEFT JOIN public.kid_profiles p ON p.id = caller.id
  WHERE caller.id IS NOT NULL;
$$;

REVOKE ALL ON FUNCTION public.playground_access_snapshot() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.playground_access_snapshot() TO authenticated;

CREATE SCHEMA IF NOT EXISTS private;

CREATE POLICY "Playground snapshot notifications"
ON realtime.messages FOR SELECT TO authenticated
USING (
  extension = 'broadcast' AND realtime.topic() IN (
    'playground-access-school',
    'playground-access:' || (SELECT auth.uid())::text,
    'playground-invitations:' || (SELECT auth.uid())::text
  )
);

CREATE FUNCTION private.notify_playground_snapshot(topic text) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM realtime.send('{}'::jsonb, 'invalidate', topic, true);
EXCEPTION WHEN OTHERS THEN
  -- Authorization and game writes must commit even if the notification expires or is unavailable.
  RAISE LOG 'playground snapshot invalidation failed (%)', SQLSTATE;
END;
$$;
REVOKE ALL ON FUNCTION private.notify_playground_snapshot(text) FROM PUBLIC;

CREATE FUNCTION private.notify_playground_access() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE affected uuid;
BEGIN
  IF TG_TABLE_NAME IN ('kid_profiles', 'admin_profiles') THEN
    affected := CASE WHEN TG_OP = 'DELETE' THEN OLD.id ELSE NEW.id END;
    PERFORM private.notify_playground_snapshot('playground-access:' || affected);
  ELSIF TG_TABLE_NAME = 'recess_schedules' THEN
    PERFORM private.notify_playground_snapshot('playground-access-school');
  ELSE
    FOR affected IN
      SELECT id FROM public.kid_profiles p
      WHERE p.is_active AND p.role = 'kid' AND (
        (TG_OP <> 'DELETE' AND p.grade = NEW.grade AND p.gender = NEW.gender)
        OR (TG_OP <> 'INSERT' AND p.grade = OLD.grade AND p.gender = OLD.gender)
      )
    LOOP
      PERFORM private.notify_playground_snapshot('playground-access:' || affected);
    END LOOP;
  END IF;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION private.notify_playground_access() FROM PUBLIC;

CREATE TRIGGER playground_profile_invalidation
AFTER INSERT OR DELETE OR UPDATE OF role, is_active, grade, gender ON public.kid_profiles
FOR EACH ROW EXECUTE FUNCTION private.notify_playground_access();
CREATE TRIGGER playground_admin_invalidation AFTER INSERT OR DELETE ON public.admin_profiles
FOR EACH ROW EXECUTE FUNCTION private.notify_playground_access();
CREATE TRIGGER playground_school_schedule_invalidation
AFTER INSERT OR UPDATE OR DELETE ON public.recess_schedules
FOR EACH STATEMENT EXECUTE FUNCTION private.notify_playground_access();
CREATE TRIGGER playground_class_schedule_invalidation
AFTER INSERT OR UPDATE OR DELETE ON public.class_recess_schedule_settings
FOR EACH ROW EXECUTE FUNCTION private.notify_playground_access();
CREATE TRIGGER playground_class_exception_invalidation
AFTER INSERT OR UPDATE OR DELETE ON public.class_recess_schedule_exceptions
FOR EACH ROW EXECUTE FUNCTION private.notify_playground_access();

CREATE FUNCTION private.notify_playground_invitations() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
DECLARE
  affected uuid;
  changed_session uuid;
  changed_user uuid;
BEGIN
  IF TG_TABLE_NAME = 'game_sessions' THEN
    IF NEW.status IS NOT DISTINCT FROM OLD.status THEN RETURN NULL; END IF;
    changed_session := NEW.id;
  ELSE
    IF TG_OP = 'UPDATE' AND NEW.session_id = OLD.session_id AND OLD.expires_at > now()
    THEN RETURN NULL; END IF;
    changed_user := CASE WHEN TG_OP = 'DELETE' THEN OLD.user_id ELSE NEW.user_id END;
  END IF;
  FOR affected IN
    SELECT DISTINCT participants.user_id
    FROM public.game_challenges c
    CROSS JOIN LATERAL (VALUES (c.from_kid_id), (c.to_kid_id)) participants(user_id)
    WHERE c.status IN ('pending','accepted') AND c.fulfilled_at IS NULL
      AND (c.session_id = changed_session OR changed_user IN (c.from_kid_id, c.to_kid_id))
  LOOP
    PERFORM private.notify_playground_snapshot('playground-invitations:' || affected);
  END LOOP;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION private.notify_playground_invitations() FROM PUBLIC;

CREATE TRIGGER playground_invitation_session_invalidation AFTER UPDATE OF status ON public.game_sessions
FOR EACH ROW EXECUTE FUNCTION private.notify_playground_invitations();
CREATE TRIGGER playground_invitation_claim_invalidation AFTER INSERT OR UPDATE OR DELETE ON public.player_game_claims
FOR EACH ROW EXECUTE FUNCTION private.notify_playground_invitations();

CREATE FUNCTION private.playground_invitation_deadline() RETURNS timestamptz
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = '' AS $$
  WITH active AS (
    SELECT * FROM public.game_challenges
    WHERE auth.uid() IN (from_kid_id,to_kid_id)
      AND status IN ('pending','accepted') AND fulfilled_at IS NULL
  )
  SELECT min(deadline) FROM (
    SELECT expires_at AS deadline FROM active WHERE status = 'pending'
    UNION ALL
    SELECT claims.expires_at FROM active
    JOIN public.player_game_claims claims ON claims.user_id IN (active.from_kid_id,active.to_kid_id)
  ) deadlines WHERE deadline > now();
$$;
REVOKE ALL ON FUNCTION private.playground_invitation_deadline() FROM PUBLIC;
GRANT USAGE ON SCHEMA private TO authenticated;
GRANT EXECUTE ON FUNCTION private.playground_invitation_deadline() TO authenticated;

CREATE FUNCTION public.playground_invitation_snapshot() RETURNS jsonb
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  SELECT jsonb_build_object(
    'invitations', public.list_game_challenges(),
    'refreshAt', private.playground_invitation_deadline()
  );
$$;
REVOKE ALL ON FUNCTION public.playground_invitation_snapshot() FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.playground_invitation_snapshot() TO authenticated;

CREATE FUNCTION public.playground_challenge_departure(p_session_id uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT jsonb_build_object(
    'participant', EXISTS (
      SELECT 1 FROM public.game_challenges
      WHERE session_id = p_session_id AND auth.uid() IN (from_kid_id, to_kid_id)
    ),
    'withdrawal', public.challenge_departure(p_session_id)
  );
$$;
REVOKE ALL ON FUNCTION public.playground_challenge_departure(uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION public.playground_challenge_departure(uuid) TO authenticated;

-- Return the committed fields along with the lease renewal so viewers need no HTTP
-- read on projection heartbeats. The service still owns projection writes.
CREATE FUNCTION public.voxel_project_session_snapshot(
  p_session uuid, p_world uuid, p_owner uuid, p_epoch bigint, p_sequence bigint,
  p_state text, p_participants uuid[]
) RETURNS jsonb
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE result jsonb;
BEGIN
  IF NOT public.voxel_project_session(p_session, p_world, p_owner, p_epoch, p_sequence, p_state, p_participants)
  THEN RETURN NULL; END IF;
  SELECT to_jsonb(s) INTO result FROM (
    SELECT id, host_id, host_name, status, connected_player_ids,
           connected_player_names, voxel_presence_expires_at
    FROM public.game_sessions WHERE id = p_session
  ) s;
  RETURN result;
END;
$$;
REVOKE ALL ON FUNCTION public.voxel_project_session_snapshot(uuid,uuid,uuid,bigint,bigint,text,uuid[]) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.voxel_project_session_snapshot(uuid,uuid,uuid,bigint,bigint,text,uuid[]) TO service_role;

CREATE POLICY "Classroom admin snapshot notifications"
ON realtime.messages FOR SELECT TO authenticated
USING (extension = 'broadcast' AND realtime.topic() = 'playground-classroom-admin' AND (SELECT public.is_admin()));

CREATE FUNCTION private.notify_classroom_admin() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  PERFORM private.notify_playground_snapshot('playground-classroom-admin');
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION private.notify_classroom_admin() FROM PUBLIC;

CREATE TRIGGER admin_classroom_invalidation
AFTER INSERT OR DELETE OR UPDATE OF status, title ON public.classroom_sessions
FOR EACH STATEMENT EXECUTE FUNCTION private.notify_classroom_admin();
CREATE TRIGGER admin_classroom_attendance_invalidation
AFTER INSERT OR DELETE OR UPDATE OF left_at ON public.classroom_participant_visits
FOR EACH STATEMENT EXECUTE FUNCTION private.notify_classroom_admin();

CREATE TABLE public.classroom_close_jobs (
  classroom_id uuid PRIMARY KEY,
  room_code text UNIQUE NOT NULL,
  ended_at timestamptz NOT NULL,
  board_closed boolean NOT NULL DEFAULT false,
  participants_evicted boolean NOT NULL DEFAULT false,
  media_deleted boolean NOT NULL DEFAULT false,
  attempts integer NOT NULL DEFAULT 0,
  retry_at timestamptz NOT NULL DEFAULT now(),
  claimed_until timestamptz,
  claim_id uuid
);
ALTER TABLE public.classroom_close_jobs ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.classroom_close_jobs FROM PUBLIC, anon, authenticated;
GRANT SELECT, UPDATE, DELETE ON public.classroom_close_jobs TO service_role;
CREATE INDEX classroom_close_job_retry ON public.classroom_close_jobs (retry_at);

CREATE FUNCTION private.queue_classroom_close() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  IF NEW.status = 'active' THEN
    IF EXISTS (SELECT 1 FROM public.classroom_close_jobs WHERE room_code = NEW.room_code)
    THEN RAISE EXCEPTION 'CLASSROOM_CLOSE_PENDING'; END IF;
  ELSIF TG_OP = 'UPDATE' AND NEW.status = 'ended' AND OLD.status IS DISTINCT FROM NEW.status THEN
    INSERT INTO public.classroom_close_jobs (classroom_id, room_code, ended_at)
      VALUES (NEW.id, NEW.room_code, coalesce(NEW.ended_at, now()))
      ON CONFLICT (classroom_id) DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION private.queue_classroom_close() FROM PUBLIC;
CREATE TRIGGER queue_classroom_close
BEFORE INSERT OR UPDATE OF status, room_code ON public.classroom_sessions
FOR EACH ROW EXECUTE FUNCTION private.queue_classroom_close();

CREATE FUNCTION public.claim_classroom_close_job(p_room_code text DEFAULT NULL)
RETURNS SETOF public.classroom_close_jobs
LANGUAGE sql SECURITY INVOKER SET search_path = '' AS $$
  WITH candidate AS (
    SELECT classroom_id FROM public.classroom_close_jobs
    WHERE retry_at <= now() AND (claimed_until IS NULL OR claimed_until <= now())
      AND (p_room_code IS NULL OR room_code = p_room_code)
    ORDER BY retry_at LIMIT 1 FOR UPDATE SKIP LOCKED
  )
  UPDATE public.classroom_close_jobs j
  SET claimed_until = now() + interval '60 seconds', claim_id = gen_random_uuid()
  FROM candidate WHERE j.classroom_id = candidate.classroom_id
  RETURNING j.*;
$$;
REVOKE ALL ON FUNCTION public.claim_classroom_close_job(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.claim_classroom_close_job(text) TO service_role;

CREATE TABLE public.game_pending_completions (
  session_id uuid PRIMARY KEY REFERENCES public.game_sessions(id) ON DELETE CASCADE,
  game_state jsonb,
  stopped_by uuid,
  connected_player_ids uuid[] NOT NULL DEFAULT '{}',
  connected_player_names text[] NOT NULL DEFAULT '{}',
  ended_at timestamptz NOT NULL
);
ALTER TABLE public.game_pending_completions ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.game_pending_completions FROM PUBLIC, anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.game_pending_completions TO service_role;

CREATE FUNCTION public.flush_game_completions(p_session_id uuid DEFAULT NULL)
RETURNS void LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
DECLARE pending public.game_pending_completions%ROWTYPE;
BEGIN
  FOR pending IN
    SELECT * FROM public.game_pending_completions
    WHERE p_session_id IS NULL OR session_id = p_session_id
    ORDER BY session_id LIMIT 100 FOR UPDATE
  LOOP
    UPDATE public.game_sessions SET
      status = 'completed', game_state = pending.game_state,
      connected_player_ids = pending.connected_player_ids,
      connected_player_names = pending.connected_player_names,
      ended_at = pending.ended_at, last_activity = pending.ended_at,
      stopped_by = pending.stopped_by,
      is_open = CASE WHEN pending.stopped_by IS NOT NULL THEN false ELSE is_open END
    WHERE id = pending.session_id AND status <> 'completed'
      AND (last_activity IS NULL OR last_activity <= pending.ended_at);
    DELETE FROM public.game_pending_completions WHERE session_id = pending.session_id;
  END LOOP;
END;
$$;
REVOKE ALL ON FUNCTION public.flush_game_completions(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.flush_game_completions(uuid) TO service_role;
