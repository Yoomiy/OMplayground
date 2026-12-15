#!/usr/bin/env bash
# From the project root, run bash tmp/supabase_research/run.sh as a non-root user.
# No external database or export files needed. Only the private socket is enabled.
set -euo pipefail
cd "$(dirname "$0")/../.."
export PATH="${PG_BIN:-/usr/lib/postgresql/17/bin}:$PATH"
unset PGSERVICE PGSERVICEFILE PGOPTIONS PGHOSTADDR
export PGUSER=postgres PGDATABASE=postgres PGPORT=5432
work=$(mktemp -d)
export PGHOST="$work"
cleanup() {
  if [[ -f "$work/db/postmaster.pid" ]]; then
    pg_ctl -D "$work/db" -m fast stop || return
  fi
  # Only remove the directory allocated by this script.
  python3 -c 'import shutil,sys; shutil.rmtree(sys.argv[1])' "$work"
}
trap cleanup EXIT
initdb -U postgres -D "$work/db" -A trust >/dev/null
pg_ctl -D "$work/db" -o "-k $work -h '' -c wal_level=logical -c jit=off" -l "$work/log" start
# Two catalog inserts use this column before its April 27 migration.
# Supply it early in the disposable schema only.
test -f supabase/migrations/20261215184429_allow_concurrent_game_sessions.sql
for migration in supabase/migrations/*.sql; do
  if [[ "$migration" == */20260423154627_* ]]; then
    echo 'ALTER TABLE public.games ADD COLUMN IF NOT EXISTS is_multiplayer boolean NOT NULL DEFAULT true;'
  fi
  cat "$migration"
  echo
  # Keep later policy changes out of this historical baseline.
  if [[ "$migration" == */20261215184429_allow_concurrent_game_sessions.sql ]]; then
    break
  fi
done > "$work/schema.sql"
psql -Xq -v ON_ERROR_STOP=1 -f tmp/supabase_research/stubs.sql -f "$work/schema.sql" -f tmp/supabase_research/benchmark.sql
