-- Use run.sh only. The isolated database contains no Supabase user records.
-- 196 synthetic profiles, 427 rooms, 107 chat messages, 147 challenges.
BEGIN;
INSERT INTO auth.users
SELECT md5(i::text)::UUID
FROM generate_series(1, 198) i;

INSERT INTO public.kid_profiles(id, username, full_name, grade, gender, ROLE, is_active)
SELECT md5(i::text)::UUID,
       'user'||i,
       'Test '||i,
       CASE
           WHEN i=5 THEN 'ב'
           ELSE 'א'
       END,
       (CASE
            WHEN i%2=1 THEN 'boy'
            ELSE 'girl'
        END)::gender_type,
       (CASE
            WHEN i=3 THEN 'teacher'
            ELSE 'kid'
        END)::user_role,
       i<>4
FROM generate_series(1, 196) i;

INSERT INTO public.admin_profiles(id, email, full_name)
VALUES(md5('197')::UUID,'fixture@example.invalid','Admin');

INSERT INTO public.recess_schedules(day_of_week, start_time, end_time, name_he)
VALUES(1,'08:00','09:00','default');

INSERT INTO public.class_recess_schedule_settings(grade, gender, override_enabled)
VALUES('א','boy',TRUE),
      ('א','girl',FALSE);

INSERT INTO public.class_recess_schedule_exceptions(grade, gender, day_of_week, start_time, end_time, MODE, name_he, is_active)
VALUES('א','boy',1,'08:15','08:30','class_time','class',TRUE),
      ('א','boy',2,'08:30','09:00','recess','break',TRUE),
      ('א','boy',3,'08:30','09:00','recess','hidden',FALSE),
      ('א','girl',1,'08:15','08:30','recess','other',TRUE);

INSERT INTO public.game_sessions(id, game_id, host_id, host_name, player_ids, player_names, status, is_open, invitation_code, gender, created_at, last_activity)
SELECT md5('game'||i)::UUID,
  (SELECT id
   FROM games
   LIMIT 1),md5(p::text)::UUID,
            'user'||p,array[md5(p::text)::UUID],array['user'||p],(CASE
                                                                      WHEN i<=4 THEN 'playing'
                                                                      WHEN i<=14 THEN 'waiting'
                                                                      WHEN i<=19 THEN 'paused'
                                                                      ELSE 'completed'
                                                                  END)::game_session_status,
                                                                 i<=14,
                                                                 'test'||i,
                                                                 (CASE
                                                                      WHEN p%2=1 THEN 'boy'
                                                                      ELSE 'girl'
                                                                  END)::gender_type,
                                                                 now()-i*interval '1 minute',
                                                                 now()-i*interval '1 minute'
FROM generate_series(1, 427) i
CROSS JOIN LATERAL
  (SELECT CASE
              WHEN i%5=1 THEN 1
              ELSE 6+i%100
          END p) x;

INSERT INTO public.chat_messages(session_id, sender_id, sender_name, message)
SELECT md5('game'||CASE
                       WHEN i<=15 THEN 1
                       ELSE i
                   END)::UUID,
       md5('1')::UUID,
       'user1',
       'test'||i
FROM generate_series(1, 107)i;

INSERT INTO public.game_challenges(from_kid_id, to_kid_id, session_id, game_id, status)
SELECT md5('1')::UUID,
       md5((i+6)::text)::UUID,
       md5('game'||CASE
                       WHEN i<=5 THEN i
                       ELSE 20+i
                   END)::UUID,
  (SELECT id
   FROM games
   LIMIT 1),(CASE
                 WHEN i<=5 THEN 'accepted'
                 ELSE 'declined'
             END)::game_challenge_status
FROM generate_series(1, 147)i;

analyze;
CREATE OR REPLACE FUNCTION public.perf_candidate() RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT jsonb_build_object(
    'admin', EXISTS (SELECT 1 FROM public.admin_profiles WHERE id = (select auth.uid())),
    'profile', CASE WHEN p.id IS NOT NULL THEN jsonb_build_object(
      'role', p.role, 'is_active', p.is_active, 'grade', p.grade, 'gender', p.gender
    ) END,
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
  FROM (SELECT (select auth.uid()) AS id) caller
  LEFT JOIN public.kid_profiles p ON p.id = caller.id
  WHERE caller.id IS NOT NULL;
$$;
set role authenticated;
set request.jwt.claim.role='authenticated';
create temporary table perf(u integer,phase int,kind text,j integer,ms numeric,answer jsonb);
reset role;

-- Normalize result sets by ID to test membership and projected values.
-- Preserve the underlying query ordering and limits. Run the same SQL in both phases.
CREATE FUNCTION pg_temp.measure(phase_id integer) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
  i integer;
  j integer;
  t timestamptz;
  v jsonb;
BEGIN
  FOREACH i IN ARRAY ARRAY[1,2,3,4,5,197,198] LOOP
    PERFORM set_config('request.jwt.claim.sub',md5(i::text),false);
    FOR j IN 0..(CASE WHEN i=1 THEN 20 ELSE 1 END) LOOP
      t := clock_timestamp();
      SELECT public.playground_invitation_snapshot() INTO v;
      INSERT INTO perf VALUES(i,phase_id,'invites',j,extract(epoch FROM clock_timestamp()-t)*1000,v);

      t := clock_timestamp();
      SELECT CASE
                 WHEN phase_id = 0 THEN public.playground_access_snapshot()
                 ELSE public.perf_candidate()
             END INTO v;
      INSERT INTO perf VALUES(i,phase_id,'access',j,extract(epoch FROM clock_timestamp()-t)*1000,v);

      t := clock_timestamp();
      SELECT jsonb_agg(to_jsonb(x)
                       ORDER BY grade, gender)
      FROM class_recess_schedule_settings x INTO v;
      INSERT INTO perf VALUES(i,phase_id,'settings',j,extract(epoch FROM clock_timestamp()-t)*1000,v);

      t := clock_timestamp();
      SELECT jsonb_agg(to_jsonb(x)
                       ORDER BY id)
      FROM class_recess_schedule_exceptions x INTO v;
      INSERT INTO perf VALUES(i,phase_id,'exceptions',j,extract(epoch FROM clock_timestamp()-t)*1000,v);

      t := clock_timestamp();
      WITH pgrst_source AS
        (SELECT "public"."game_sessions"."id",
                "public"."game_sessions"."status",
                "public"."game_sessions"."host_name",
                "public"."game_sessions"."game_id",
                "public"."game_sessions"."last_activity",
                "public"."game_sessions"."classroom_id",
                "public"."game_sessions"."player_ids",
                "public"."game_sessions"."connected_player_ids",
                "public"."game_sessions"."connected_player_names",
                "public"."game_sessions"."voxel_presence_expires_at",
                row_to_json("game_sessions_games_1".*)::JSONB AS "games",
                COALESCE("game_sessions_game_challenges_1"."game_sessions_game_challenges_1", '[]') AS "game_challenges"
         FROM "public"."game_sessions"
         LEFT JOIN LATERAL
           (SELECT "games_1"."name_he",
                   "games_1"."game_url"
            FROM "public"."games" AS "games_1"
            WHERE "games_1"."id" = "public"."game_sessions"."game_id"
            LIMIT NULL
            OFFSET 0) AS "game_sessions_games_1" ON TRUE
         LEFT JOIN LATERAL
           (SELECT json_agg("game_sessions_game_challenges_1")::JSONB AS "game_sessions_game_challenges_1"
            FROM
              (SELECT "game_challenges_1"."withdrawn_by"
               FROM "public"."game_challenges" AS "game_challenges_1"
               WHERE "game_challenges_1"."session_id" = "public"."game_sessions"."id"
               LIMIT NULL
               OFFSET 0) AS "game_sessions_game_challenges_1") AS "game_sessions_game_challenges_1" ON TRUE
         WHERE "public"."game_sessions"."status" = ANY ('{paused,playing}')
           AND "public"."game_sessions"."player_ids" @> array[md5(i::text)::UUID]
           AND "public"."game_sessions"."classroom_id" IS NULL
         ORDER BY "public"."game_sessions"."last_activity" DESC NULLS LAST,
                  "public"."game_sessions"."id" DESC
         LIMIT 20
         OFFSET 0)
      SELECT jsonb_agg(to_jsonb(x)
                       ORDER BY id)
      FROM pgrst_source x INTO v;
      INSERT INTO perf VALUES(i,phase_id,'saved',j,extract(epoch FROM clock_timestamp()-t)*1000,v);

      t := clock_timestamp();
      WITH pgrst_source AS
        (SELECT "public"."game_sessions"."id",
                "public"."game_sessions"."game_id",
                "public"."game_sessions"."host_id",
                "public"."game_sessions"."host_name",
                "public"."game_sessions"."player_ids",
                "public"."game_sessions"."player_names",
                "public"."game_sessions"."connected_player_names",
                "public"."game_sessions"."voxel_presence_expires_at",
                "public"."game_sessions"."status",
                "public"."game_sessions"."is_open",
                "public"."game_sessions"."gender",
                "public"."game_sessions"."host_grade",
                "public"."game_sessions"."created_at",
                row_to_json("game_sessions_games_1".*)::JSONB AS "games"
         FROM "public"."game_sessions"
         LEFT JOIN LATERAL
           (SELECT "games_1"."name_he",
                   "games_1"."game_url",
                   "games_1"."max_players"
            FROM "public"."games" AS "games_1"
            WHERE "games_1"."id" = "public"."game_sessions"."game_id"
            LIMIT NULL
            OFFSET 0) AS "game_sessions_games_1" ON TRUE
         WHERE "public"."game_sessions"."is_open" = TRUE
           AND "public"."game_sessions"."status" = ANY ('{waiting,playing}')
         ORDER BY "public"."game_sessions"."created_at" DESC
         LIMIT 40
         OFFSET 0)
      SELECT jsonb_agg(to_jsonb(x)
                       ORDER BY id)
      FROM pgrst_source x INTO v;
      INSERT INTO perf VALUES(i,phase_id,'open',j,extract(epoch FROM clock_timestamp()-t)*1000,v);

      t := clock_timestamp();
      WITH pgrst_source AS
        (SELECT "public"."chat_messages"."id",
                "public"."chat_messages"."sender_name",
                "public"."chat_messages"."message",
                "public"."chat_messages"."timestamp",
                "public"."chat_messages"."is_system",
                "public"."chat_messages"."is_deleted"
         FROM "public"."chat_messages"
         WHERE "public"."chat_messages"."session_id" = md5('game1')::UUID
           AND "public"."chat_messages"."is_deleted" = FALSE
         ORDER BY "public"."chat_messages"."timestamp" DESC
         LIMIT 200
         OFFSET 0)
      SELECT jsonb_agg(to_jsonb(x)
                       ORDER BY id)
      FROM pgrst_source x INTO v;
      INSERT INTO perf VALUES(i,phase_id,'chat',j,extract(epoch FROM clock_timestamp()-t)*1000,v);


    END LOOP;
  END LOOP;
END $$;
SET ROLE authenticated;
SELECT pg_temp.measure(0);
RESET ROLE;

-- Local experiment only. Each altered policy retains its existing predicate.
DO $$
DECLARE
  r record;
  changed integer := 0;
BEGIN
  FOR r IN SELECT * FROM pg_policies WHERE schemaname='public' AND policyname IN (
    'class_recess_settings_select_own_or_admin','class_recess_exceptions_select_own_or_admin',
    'game_sessions_select_participant_or_gender','game_sessions_select_teacher','chat_messages_select_staff'
  ) LOOP
    EXECUTE format('ALTER POLICY %I ON public.%I USING (%s)',r.policyname,r.tablename,
                   replace(r.qual,'auth.uid()', '(select auth.uid())'));
    changed := changed + 1;
  END LOOP;
  IF changed <> 5 THEN RAISE EXCEPTION 'Unexpected policy count'; END IF;
END $$;
SET ROLE authenticated;
SELECT pg_temp.measure(1);
RESET ROLE;

SELECT kind, count(*) FILTER (WHERE a.answer IS DISTINCT FROM b.answer) mismatches, count(*) checks
FROM perf a JOIN perf b USING(u,j,kind)
WHERE a.phase=0 AND b.phase=1 GROUP BY kind ORDER BY kind;
SELECT kind,phase,round(percentile_cont(.5) WITHIN GROUP(ORDER BY ms)::numeric,3) median_ms,
       round(percentile_cont(.95) WITHIN GROUP(ORDER BY ms)::numeric,3) p95_ms
FROM perf WHERE j>0 AND u=1 GROUP BY 1,2 ORDER BY 1,2;
DO $$
BEGIN
  IF (SELECT count(*) FROM perf) <> 462 OR EXISTS (
    SELECT FROM perf a JOIN perf b USING(u,j,kind)
    WHERE a.phase=0 AND b.phase=1 AND a.answer IS DISTINCT FROM b.answer
  ) THEN RAISE EXCEPTION 'Benchmark row count or output mismatch'; END IF;
END $$;
ROLLBACK;
