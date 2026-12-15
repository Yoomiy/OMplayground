-- Reuse the caller's profile. Keep the existing function grants and invoker RLS.
CREATE OR REPLACE FUNCTION public.playground_access_snapshot() RETURNS jsonb
LANGUAGE sql STABLE SECURITY INVOKER SET search_path = '' AS $$
  SELECT jsonb_build_object(
    'admin', EXISTS (SELECT 1 FROM public.admin_profiles WHERE id = caller.id),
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
  FROM (SELECT (SELECT auth.uid()) AS id) caller
  LEFT JOIN public.kid_profiles p ON p.id = caller.id
  WHERE caller.id IS NOT NULL;
$$;

-- The caller is constant within a statement. Keep the class checks row-specific.
ALTER POLICY "class_recess_settings_select_own_or_admin"
  ON public.class_recess_schedule_settings
  USING (
    public.is_admin()
    OR EXISTS (
      SELECT 1
      FROM public.kid_profiles AS profile
      WHERE profile.id = (SELECT auth.uid())
        AND profile.grade = class_recess_schedule_settings.grade
        AND profile.gender = class_recess_schedule_settings.gender
    )
  );

ALTER POLICY "class_recess_exceptions_select_own_or_admin"
  ON public.class_recess_schedule_exceptions
  USING (
    public.is_admin()
    OR EXISTS (
      SELECT 1
      FROM public.kid_profiles AS profile
      WHERE profile.id = (SELECT auth.uid())
        AND profile.grade = class_recess_schedule_exceptions.grade
        AND profile.gender = class_recess_schedule_exceptions.gender
    )
  );
