-- Each room owns its own presence lease. Keep all live claims during migration.
ALTER TABLE public.player_game_claims
  DROP CONSTRAINT player_game_claims_pkey,
  ADD PRIMARY KEY (user_id, session_id);

-- This trigger must run before zz_fulfill_entered_challenges.
ALTER TRIGGER guard_single_active_game ON public.game_sessions
  RENAME TO refresh_player_game_claims;
ALTER FUNCTION public.guard_single_active_game() RENAME TO refresh_player_game_claims;

CREATE OR REPLACE FUNCTION public.refresh_player_game_claims() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = '' AS $$
BEGIN
  DELETE FROM public.player_game_claims AS claim
  WHERE claim.session_id = NEW.id
    AND (NEW.status NOT IN ('waiting', 'playing')
         OR NOT coalesce(claim.user_id = ANY(NEW.connected_player_ids), false));

  IF NEW.status IN ('waiting', 'playing') THEN
    INSERT INTO public.player_game_claims (user_id, session_id, expires_at)
    SELECT DISTINCT player, NEW.id, now() + interval '90 seconds'
    FROM unnest(NEW.connected_player_ids) AS players(player)
    ON CONFLICT (user_id, session_id) DO UPDATE SET expires_at = EXCLUDED.expires_at;
  END IF;
  RETURN NEW;
END;
$$;

-- A different tab's presence is advisory. Only leave the explicitly selected
-- source room, with the same classroom, target and active-game consent checks.
CREATE OR REPLACE FUNCTION public.prepare_challenge_entry_internal(p_id uuid,p_leave_session uuid,p_allow_active boolean) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path=public AS $$
DECLARE c game_challenges%ROWTYPE; old game_sessions%ROWTYPE;
  previous_authority text := current_setting('playground.allow_game_session_authority_write',true);
BEGIN
 IF auth.uid() IS NULL THEN RAISE EXCEPTION 'UNAUTHENTICATED'; END IF;
 SELECT * INTO c FROM game_challenges WHERE id=p_id AND auth.uid() IN (from_kid_id,to_kid_id) AND status='accepted';
 IF NOT FOUND THEN RAISE EXCEPTION 'CHALLENGE_UNAVAILABLE'; END IF;
 PERFORM 1 FROM game_sessions WHERE id IN (c.session_id,p_leave_session) ORDER BY id FOR UPDATE;
 PERFORM public.validate_challenge_target(c.session_id);
 IF p_leave_session IS NOT NULL AND p_leave_session<>c.session_id THEN
   SELECT * INTO old FROM game_sessions WHERE id=p_leave_session;
   IF old.classroom_id IS NOT NULL THEN RAISE EXCEPTION 'CLASSROOM_SESSION'; END IF;
   -- A deleted room has no progress or admission left to preserve.
   IF old.status='playing' AND NOT p_allow_active THEN RAISE EXCEPTION 'CURRENT_GAME_STARTED'; END IF;
   IF auth.uid()=ANY(old.player_ids) OR auth.uid()=ANY(old.connected_player_ids) THEN
     IF NOT EXISTS(SELECT 1 FROM voxel_worlds WHERE session_id=old.id) THEN
     PERFORM set_config('playground.allow_game_session_authority_write','true',true);
     UPDATE game_sessions SET connected_player_ids=ARRAY(SELECT id FROM unnest(old.connected_player_ids) WITH ORDINALITY AS p(id,n) WHERE id<>auth.uid() ORDER BY n),
       connected_player_names=ARRAY(SELECT old.connected_player_names[n] FROM unnest(old.connected_player_ids) WITH ORDINALITY AS p(id,n) WHERE id<>auth.uid() ORDER BY n)
     WHERE id=old.id;
     PERFORM set_config('playground.allow_game_session_authority_write',coalesce(previous_authority,''),true);
     END IF;
     DELETE FROM player_game_claims WHERE user_id=auth.uid() AND session_id=old.id;
   END IF;
 END IF;
 RETURN c.session_id;
END; $$;
