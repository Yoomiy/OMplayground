-- Run against both the baseline and migrated schema, preserving the timing fixture.
SAVEPOINT visibility;
INSERT INTO public.kid_blocks(blocker_id,blocked_id) VALUES(md5('1')::uuid,md5('5')::uuid);
INSERT INTO public.classroom_sessions(id,title,teacher_name,room_code)
VALUES(md5('class')::uuid,'Test','Teacher','ABC123');
INSERT INTO public.game_sessions(id,game_id,host_name,gender,classroom_id,invitation_code)
SELECT md5('board')::uuid,id,'Teacher','girl',md5('class')::uuid,'class-draw-ABC123' FROM public.games LIMIT 1;
UPDATE public.chat_messages SET is_deleted=true WHERE message='test1';
UPDATE public.game_sessions SET connected_observer_ids=ARRAY[md5('7')::uuid] WHERE id=md5('game1')::uuid;

-- Alternate callers on the same connection and reuse the same statements.
SET LOCAL ROLE authenticated;
DO $$
DECLARE
  who integer;
  snapshot jsonb;
  boy_room boolean;
  girl_board boolean;
  can_chat boolean;
  sees_deleted boolean;
BEGIN
  FOREACH who IN ARRAY ARRAY[1,2,3,4,5,7,197,198,1,3,2,197,198,7] LOOP
    PERFORM set_config('request.jwt.claim.sub',md5(who::text),true);
    snapshot := public.playground_access_snapshot();
    IF (snapshot->>'admin')::boolean IS DISTINCT FROM (who=197)
       OR (snapshot->'profile'='null'::jsonb) IS DISTINCT FROM (who IN (197,198))
       OR (snapshot->'classSchedule'<>'null'::jsonb) IS DISTINCT FROM (who IN (1,2,7))
       OR (snapshot->'defaultWindows'<>'[]'::jsonb) IS DISTINCT FROM (who IN (1,2,5,7))
    THEN RAISE EXCEPTION 'Unexpected access for fixture %',who; END IF;
    IF who=1 AND (snapshot#>>'{classSchedule,overrideEnabled}' IS DISTINCT FROM 'true'
       OR jsonb_array_length(snapshot#>'{classSchedule,exceptions}') IS DISTINCT FROM 3
       OR EXISTS(SELECT FROM public.kid_profiles WHERE id=md5('5')::uuid))
    THEN RAISE EXCEPTION 'Class override or blocked profile mismatch'; END IF;

    SELECT EXISTS(SELECT FROM public.game_sessions WHERE id=md5('game1')::uuid),
           EXISTS(SELECT FROM public.game_sessions WHERE classroom_id=md5('class')::uuid),
           EXISTS(SELECT FROM public.chat_messages WHERE message='test2' AND NOT is_deleted),
           EXISTS(SELECT FROM public.chat_messages WHERE message='test1' AND is_deleted)
    INTO boy_room,girl_board,can_chat,sees_deleted;
    -- Deleted rows remain visible to the authorized feed for moderation events.
    IF boy_room <> (who IN (1,3,5,7,197)) OR girl_board <> (who IN (2,4,197))
       OR can_chat <> (who IN (1,3,7,197)) OR sees_deleted <> can_chat
       OR EXISTS(SELECT FROM public.chat_messages WHERE message='test1' AND NOT is_deleted)
    THEN RAISE EXCEPTION 'Room/chat visibility mismatch for fixture %',who; END IF;
  END LOOP;
END $$;
RESET ROLE;
SET LOCAL playground.allow_game_session_authority_write = true;
UPDATE public.game_sessions SET player_ids='{}',player_names='{}',connected_observer_ids='{}'
WHERE id=md5('game1')::uuid;
SET LOCAL playground.allow_game_session_authority_write = false;
SET LOCAL ROLE authenticated;
DO $$
DECLARE who integer;
BEGIN
  FOREACH who IN ARRAY ARRAY[1,7] LOOP
    PERFORM set_config('request.jwt.claim.sub',md5(who::text),true);
    IF EXISTS(SELECT FROM public.chat_messages WHERE session_id=md5('game1')::uuid)
    THEN RAISE EXCEPTION 'Removed user % retained chat access',who; END IF;
  END LOOP;
  PERFORM set_config('request.jwt.claim.sub','',true);
  IF public.playground_access_snapshot() IS NOT NULL
     OR has_function_privilege('anon','public.playground_access_snapshot()','EXECUTE')
  THEN RAISE EXCEPTION 'Unexpected anonymous access'; END IF;
END $$;
RESET ROLE;
ROLLBACK TO visibility;
RELEASE SAVEPOINT visibility;
