-- Test the worker's privileges and the old and new paths in the same transaction.
\ir ../../supabase/migrations/20261215202848_report_game_completion_sweep_activity.sql
SET LOCAL ROLE service_role;
SET LOCAL request.jwt.claim.role = 'service_role';
DO $$
DECLARE
  session_id uuid := md5('game1')::uuid;
  round_id uuid;
  completion_id uuid := gen_random_uuid();
BEGIN
  IF has_function_privilege('anon', 'public.sweep_game_completions()', 'EXECUTE')
    OR has_function_privilege('authenticated', 'public.sweep_game_completions()', 'EXECUTE')
  THEN RAISE EXCEPTION 'Worker exposed to clients'; END IF;
  IF public.sweep_game_completions() IS DISTINCT FROM false THEN RAISE EXCEPTION 'Expected idle'; END IF;
  SELECT native_round INTO round_id FROM public.game_sessions WHERE id=session_id;
  PERFORM public.queue_game_round_completion(session_id,round_id,completion_id,'{}',NULL,'{}','{}',now());
  IF public.sweep_game_completions() IS DISTINCT FROM true THEN RAISE EXCEPTION 'Job missed'; END IF;
  IF public.sweep_game_completions() IS DISTINCT FROM false THEN RAISE EXCEPTION 'Job left queued'; END IF;
  IF public.flush_game_round_completion(session_id,round_id,completion_id) <> 'applied'
  THEN RAISE EXCEPTION 'Round outcome lost'; END IF;
  IF NOT EXISTS (SELECT FROM public.game_sessions WHERE id=session_id AND status='completed')
  THEN RAISE EXCEPTION 'Session still active'; END IF;
END $$;
RESET ROLE;
