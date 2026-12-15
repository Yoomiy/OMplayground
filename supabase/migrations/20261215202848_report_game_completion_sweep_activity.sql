-- Preserve the existing void RPC for older workers and round-specific callers.
-- Report whether the sweep saw work, including jobs superseded by a new round.
CREATE FUNCTION public.sweep_game_completions() RETURNS boolean
LANGUAGE plpgsql SECURITY INVOKER SET search_path = '' AS $$
BEGIN
  IF NOT EXISTS (SELECT FROM public.game_pending_completions) THEN
    RETURN false;
  END IF;
  PERFORM public.flush_game_completions();
  RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION public.sweep_game_completions() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.sweep_game_completions() TO service_role;
