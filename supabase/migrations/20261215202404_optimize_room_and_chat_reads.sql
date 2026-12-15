-- Resolve the caller once per uncorrelated subquery. Membership, gender and
-- staff checks still apply to each row. ALTER POLICY preserves roles and commands.
ALTER POLICY "game_sessions_select_participant_or_gender"
  ON public.game_sessions
  USING (
    (SELECT auth.uid()) = ANY (player_ids)
    OR (
      (SELECT auth.uid()) IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM public.kid_profiles kp
        WHERE kp.id = (SELECT auth.uid())
          AND kp.gender = public.game_sessions.gender
      )
    )
  );

ALTER POLICY "game_sessions_select_teacher"
  ON public.game_sessions
  USING (
    EXISTS (
      SELECT 1 FROM public.kid_profiles kp
      WHERE kp.id = (SELECT auth.uid())
        AND kp.role = 'teacher'
        AND kp.gender = public.game_sessions.gender
    )
  );

ALTER POLICY "chat_messages_select_staff"
  ON public.chat_messages
  USING (
    public.is_admin()
    OR EXISTS (
      SELECT 1
      FROM public.game_sessions gs
      INNER JOIN public.kid_profiles kp ON kp.id = (SELECT auth.uid())
      WHERE gs.id = public.chat_messages.session_id
        AND kp.role = 'teacher'
        AND kp.gender = gs.gender
    )
  );
