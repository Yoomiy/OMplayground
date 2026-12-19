-- Private storage. Only collection and reporting RPCs can be called by clients.
create schema playground_analytics;
revoke all on schema playground_analytics from public, anon, authenticated;
set search_path = playground_analytics, public;

create table connections (
  kid uuid references public.kid_profiles on delete cascade,
  tab uuid, seq bigint not null, state text not null, game text, room uuid,
  entered timestamptz not null, started timestamptz not null, seen timestamptz not null,
  batches bigint not null, samples bigint not null, failures int not null, dropped int not null,
  primary key(kid,tab)
);
create index on connections(seen);
create table activity_intervals (
  kid uuid not null references public.kid_profiles on delete cascade,
  state text not null, game text, room uuid,
  started timestamptz not null, ended timestamptz not null, boundary boolean not null
);
create index on activity_intervals(kid,ended);
create index on activity_intervals(ended);
create index playground_chat_sender_time on public.chat_messages(sender_id,"timestamp") where not is_system;
create index playground_challenge_sender_time on public.game_challenges(from_kid_id,created_at);
create table daily_summaries(day date primary key, kids int not null, seconds bigint not null);
create table installation as select now() as since;
reset search_path;

create function public.record_playground_activity(p_tab uuid,p_kid uuid,p_batch jsonb,p_delivery jsonb default null)
returns void language plpgsql security definer set search_path = pg_catalog,playground_analytics as $$
declare
  c connections%rowtype;
  e record;
  moment timestamptz;
  stale boolean;
  changed boolean := false;
begin
  if p_kid is null or auth.uid() is distinct from p_kid or public.is_admin() or
     not exists(select from public.kid_profiles where id=p_kid and role='kid' and is_active) then
    raise insufficient_privilege;
  end if;
  if jsonb_array_length(p_batch) not between 1 and 32 or pg_column_size(p_batch)>16384 then
    raise exception 'Invalid activity batch';
  end if;
  perform pg_advisory_xact_lock(hashtextextended(p_tab::text,0));
  select * into c from connections where kid=p_kid and tab=p_tab;
  for e in select * from jsonb_to_recordset(p_batch) as t(seq bigint,age int,state text,game text,room uuid,boundary boolean)
  loop
    if e.seq is null or e.seq<=coalesce(c.seq,0) or e.age not between 0 and 360000 or
       e.age is null or e.state is null or e.state not in
      ('home','inbox','profile','loading','failed','waiting','playing','watching','paused','finished','away','exit')
      then continue; end if;
    -- Avoid catalog lookups on unchanged checkpoints. Ownership is immutable.
    if e.room is not null then
      if e.state not in ('failed','loading','waiting','playing','watching','paused','finished','away') then continue; end if;
      if c.room=e.room then e.game:=c.game; else
        select g.game_url into e.game from public.game_sessions s join public.games g on g.id=s.game_id
         where s.id=e.room and s.classroom_id is null;
        if not found then continue; end if;
      end if;
    elsif e.game is not null then
      if e.state not in ('loading','failed','playing','away') or ((c.room is not null or c.game is distinct from e.game) and not exists (
        select from public.games g where g.game_url=e.game and not g.is_multiplayer
      )) then continue; end if;
    elsif e.state not in ('home','inbox','profile','away','exit') then continue;
    end if;
    moment := greatest(c.seen,now()-e.age*interval '1 millisecond');
    stale := c.seen is null or moment-c.seen>interval '6 minutes';
    if stale or (e.state,e.game,e.room) is distinct from (c.state,c.game,c.room) then
      if c.state is not null and c.state<>'exit' then
        insert into activity_intervals values(c.kid,c.state,c.game,c.room,c.started,
          case when stale then c.seen else moment end,e.state='exit' and coalesce(e.boundary,false) and not stale);
      end if;
      if stale or (c.state='exit' and moment-c.seen>interval '2 minutes') then c.entered:=moment; end if;
      c.started:=moment;
    end if;
    c.kid:=p_kid; c.tab:=p_tab; c.seq:=e.seq; c.state:=e.state;
    c.game:=e.game; c.room:=e.room; c.seen:=moment;
    c.samples:=coalesce(c.samples,0)+1;
    changed:=true;
  end loop;
  if changed then
    -- Cumulative counters piggyback on successful deliveries. Retried
    -- sequences do not increment accepted batch or sample counts twice.
    c.batches:=coalesce(c.batches,0)+1;
    c.failures:=greatest(0,c.failures,(p_delivery->>'failures')::int);
    c.dropped:=greatest(0,c.dropped,(p_delivery->>'dropped')::int);
    insert into connections select c.*
    on conflict(kid,tab) do update set seq=c.seq,state=c.state,game=c.game,room=c.room,
      entered=c.entered,started=c.started,seen=c.seen,
      batches=c.batches,samples=c.samples,failures=c.failures,dropped=c.dropped;
  end if;
end $$;

create view playground_analytics.history as
  select * from playground_analytics.activity_intervals
  union all
  select kid,state,game,room,started,
    case when seen>=now()-interval '6 minutes' then now() else seen end,false
  from playground_analytics.connections where state<>'exit';

-- Union overlapping tab/device ranges before adding time.
create function playground_analytics.seconds(spans tstzmultirange) returns bigint
language sql immutable as $$
  select coalesce(sum(extract(epoch from upper(r)-lower(r))),0)::bigint from unnest(spans) r
$$;

create function public.maintain_playground_analytics() returns void language plpgsql security definer
set search_path=pg_catalog,playground_analytics set timezone='Asia/Jerusalem' as $$
begin
  if not pg_try_advisory_xact_lock(hashtextextended('playground analytics maintenance',0)) then return; end if;
  insert into daily_summaries
  select d::date,count(kid),coalesce(sum(duration),0)
  from generate_series(greatest(current_date-89,(select since::date from installation),
    coalesce((select max(day) from daily_summaries),current_date-89)),current_date-1,interval '1 day') d
  left join lateral (
    select kid,seconds(range_agg(tstzrange(greatest(started,d),least(ended,d+interval '1 day')))) duration
    from history where ended>d and started<d+interval '1 day' and state<>'away' group by kid
  ) totals on true
  group by d on conflict(day) do update set kids=excluded.kids,seconds=excluded.seconds;
  delete from daily_summaries where day<current_date-364;
  delete from activity_intervals where ended<=current_date-89;
  delete from connections where seen<current_date-89;
  update connections set started=greatest(started,current_date-89),entered=current_date-89 where entered<current_date-89;
  update activity_intervals set started=current_date-89 where started<current_date-89;
end $$;

revoke all on function public.maintain_playground_analytics() from public,anon,authenticated;
grant execute on function public.maintain_playground_analytics() to service_role;

create function public.admin_playground_report(
  p_view text, p_from date, p_to date, p_grade text default null, p_gender text default null,
  p_kid uuid default null, p_game text default null, p_query text default '', p_page int default 0,
  p_sort text default 'recent', p_start time default null, p_end time default null
) returns jsonb language plpgsql stable security definer
set search_path=pg_catalog,playground_analytics set timezone='Asia/Jerusalem' as $$
declare
  lo timestamptz:=p_from+coalesce(p_start,time '00:00');
  hi timestamptz:=p_to+coalesce(p_end,time '24:00');
  prev timestamptz:=p_from-(p_to-p_from+1);
  result jsonb;
  meta jsonb;
begin
  if not public.is_admin() then raise insufficient_privilege; end if;
  if (p_start is not null or p_end is not null) and p_from<>p_to then raise exception 'Select one day'; end if;
  if lo is null or hi is null or hi<=lo or p_from<current_date-89 or p_to>current_date
    or p_page is null or p_page not between 0 and 100000 then raise exception 'Invalid period'; end if;
  select jsonb_build_object('since',since,'checked',now(),'comparison',p_start is null and p_end is null and prev>=greatest(since,(current_date-89)::timestamptz))
    into meta from installation;

  if p_view='health' then
    return meta||(select jsonb_build_object(
      'latest',(select max(seen) from connections),'maintenance',(select max(day) from daily_summaries),
      'batches',coalesce(sum(batches),0),'samples',coalesce(sum(samples),0),
      'failures',coalesce(sum(failures),0),'dropped',coalesce(sum(dropped),0)
    ) from connections where seen>=now()-interval '24 hours');
  end if;
  if p_view='live' then
    with active as (
      select distinct on (kid) kid,full_name as name,grade,gender,state,game,room,
        min(entered) over(partition by kid) as entered,seen
      from connections join public.kid_profiles k on kid=k.id
      where seen>=now()-interval '6 minutes' and state<>'exit' and k.role='kid' and k.is_active
        and (p_grade is null or grade=p_grade) and (p_gender is null or gender::text=p_gender)
        and (p_query='' or full_name ilike '%'||p_query||'%' or username ilike '%'||p_query||'%')
      order by kid,state='away',seen desc
    )
    select jsonb_build_object('online',count(*),
      'rows',(select jsonb_agg(t) from (
        select * from active order by
          case when p_sort='grade' then grade end,
          case when p_sort='name' then name end,
          case when p_sort='game' then game end,room,game,name,kid limit 50 offset p_page*50
      ) t)) into result from active;
    return meta||result;
  end if;

  with kids as materialized (
    select id,full_name as name,grade,gender,username,is_active from public.kid_profiles
    where role='kid' and (p_grade is null or grade=p_grade) and (p_gender is null or gender::text=p_gender)
      and (p_kid is null or id=p_kid)
      and (p_query='' or full_name ilike '%'||p_query||'%' or username ilike '%'||p_query||'%')
  ), events as materialized (
    select h.kid,state,game,room,greatest(started,lo) a,least(ended,hi) b,boundary
    from history h join kids k on k.id=h.kid where ended>lo and started<hi and (p_game is null or game=p_game)
  ), ordered as (
    -- A shorter nested tab cannot end the merged visit. A hard exit at
    -- the furthest end wins ties, regardless of the order tabs started.
    select *,max(b) over preceding_events prior,
      max(b) filter(where boundary) over preceding_events hard_end
    from events
    window preceding_events as (partition by kid order by a,b rows between unbounded preceding and 1 preceding)
  ), visits as (
    select *,sum(case when prior is null or a>prior+interval '2 minutes' or (hard_end=prior and a>=prior)
      then 1 else 0 end) over(partition by kid order by a,b) visit
    from ordered
  ), totals as (
    select kid,seconds(range_agg(tstzrange(a,b)) filter(where state<>'away')) duration,
      max(visit) visits,
      bool_or(state<>'away') visible
    from visits group by kid
  ), profiles as materialized (
    select k.*,coalesce(t.duration,0) duration,coalesce(t.visits,0) visits,coalesce(t.visible,false) visible
    from kids k left join totals t on t.kid=k.id
  ), game_kids as (
    select game,kid,(select count(*) from unnest(sessions)) plays,duration,waiting,watching,failures
    from (select game,kid,range_agg(tstzrange(a,b+interval '2 minutes')) filter(where state='playing') sessions,
      seconds(range_agg(tstzrange(a,b)) filter(where state='playing')) duration,
      seconds(range_agg(tstzrange(a,b)) filter(where state='waiting')) waiting,
      bool_or(state='watching') watching,count(*) filter(where state='failed') failures
    from events where game is not null group by game,kid) grouped
  ), directory as (
    select q.* from profiles q
    where case when p_game is null then p_sort<>'active' or visible
      else exists(select from game_kids g where g.kid=q.id and g.plays>0) end
  ), games as (
    select game,(select name_he from public.games g where g.game_url=game limit 1) name,
      count(*) filter(where plays>0) players,sum(plays) plays,sum(duration) duration,sum(waiting) waiting,
      count(*) filter(where watching) watchers,sum(failures) failures,count(*) filter(where plays>1) repeats
    from game_kids group by game
  ), days as (
    select d::date as day,coalesce(cache.kids,count(distinct kid)) kids from generate_series(p_from::timestamptz,p_to::timestamptz,interval '1 day') d
      left join daily_summaries cache on cache.day=d::date and d::date<current_date
        and p_view='overview' and p_grade is null and p_gender is null and p_start is null and p_end is null
        and p_query='' and p_game is null and p_kid is null
      left join events on cache.day is null and a<d+interval '1 day' and b>d and state<>'away' group by d,cache.kids
  ), spans as (
    select unnest(range_agg(tstzrange(a,b))) r from events group by kid
  ), changes as (
    select lower(r) moment,1 delta from spans
    union all select upper(r),-1 from spans
    -- Carry sustained concurrency into quiet quarters without sampling every child.
    union all select tick,0 from generate_series(
      date_bin(interval '15 minutes',(select min(a) from events),lo),
      (select max(b) from events),interval '15 minutes') tick where p_from=p_to
  ), concurrency as (
    select moment,sum(sum(delta)) over(order by moment) n from changes group by moment
  ), past as (
    select distinct kid from history join kids on id=kid where started<lo and ended>prev and state<>'away'
  )
  select case p_view
    when 'overview' then jsonb_build_object(
      'registered',count(*),'kids',count(*) filter(where visible),'visits',coalesce(sum(visits),0),
      'duration',coalesce(sum(duration),0),'previous',(select count(*) from past),
      'returning',count(*) filter(where visible and exists(select from history h where h.kid=p.id and started<lo and ended>current_date-89 and state<>'away')),
      'online',(select count(distinct kid) from connections join kids on kids.id=kid where kids.is_active and state<>'exit' and seen>=now()-interval '6 minutes'),
      'peak',coalesce((select max(n) from concurrency),0),
      'curve',case when p_from=p_to then (select jsonb_agg(t order by t.bucket) from (
        select date_bin(case when p_from=p_to then interval '15 minutes' else interval '24 hours' end,moment,lo) bucket,max(n) n
        from concurrency where moment<hi group by 1) t) end,
      'days',(select jsonb_agg(days order by day) from days),
      'grades',(select jsonb_agg(t) from (select grade,count(*) kids from profiles where visible group by grade order by grade) t),
      'games',(select jsonb_agg(t) from (select * from games order by players desc,duration desc limit 6) t),
      'rows',(select jsonb_agg(t) from (select e.*,k.name from events e join kids k on e.kid=k.id order by a desc limit 12) t))
    when 'games' then jsonb_build_object('games',(select jsonb_agg(games order by players desc,duration desc) from games))
    when 'kids' then jsonb_build_object('count',(select count(*) from directory),
      'rows',(select jsonb_agg(t) from (
        select q.*,(select max(confirmation) from (select max(ended) confirmation from activity_intervals where kid=q.id union all select max(seen) from connections where kid=q.id and state<>'exit') evidence) as seen,
          (select game from game_kids where kid=q.id and plays>0 order by duration desc limit 1) game
        from directory q
        order by case when p_sort='time' then duration end desc,
          case when p_sort='visits' then visits end desc,
          case when p_sort='name' then name end, seen desc nulls last,id limit 50 offset p_page*50
      ) t))
    when 'kid' then jsonb_build_object('profile',(select to_jsonb(q) from profiles q where id=p_kid),
      'count',(select count(*) from events),'games',(select jsonb_agg(games order by duration desc) from games),
      'days',(select jsonb_agg(days order by day) from days),
      'challenges',(select count(*) from public.game_challenges c join public.game_sessions s on s.id=c.session_id
        where c.from_kid_id=p_kid and c.created_at>=lo and c.created_at<hi and s.classroom_id is null),
      'messages',(select count(*) from public.chat_messages c join public.game_sessions s on s.id=c.session_id
        where c.sender_id=p_kid and not c.is_system and c."timestamp">=lo and c."timestamp"<hi and s.classroom_id is null),
      'rows',(select jsonb_agg(t) from (select kid,state,game,room,a,b,visit from visits order by a desc,b desc,state,game,room limit 50 offset p_page*50) t))
    end into result from profiles p;
  return meta||result;
end $$;

revoke all on function public.record_playground_activity(uuid,uuid,jsonb,jsonb),
  public.admin_playground_report(text,date,date,text,text,uuid,text,text,int,text,time,time) from public,anon;
grant execute on function public.record_playground_activity(uuid,uuid,jsonb,jsonb),
  public.admin_playground_report(text,date,date,text,text,uuid,text,text,int,text,time,time) to authenticated;
