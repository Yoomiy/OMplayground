-- Run in a disposable empty Postgres database, inside a rolled-back transaction.
create role anon;
create role service_role;
create role authenticated;
create schema auth;
create function auth.uid() returns uuid language sql as $$select current_setting('analytics.kid')::uuid$$;
create function public.is_admin() returns boolean language sql as $$select current_setting('analytics.admin')::boolean$$;
create table kid_profiles(id uuid primary key,role text,is_active boolean,full_name text,username text,grade text,gender text);
create table games(id uuid primary key,game_url text,is_multiplayer boolean,name_he text);
create table game_sessions(id uuid primary key,game_id uuid,classroom_id uuid);
create table game_challenges(session_id uuid,from_kid_id uuid,created_at timestamptz);
create table chat_messages(session_id uuid,sender_id uuid,is_system boolean,"timestamp" timestamptz);
set analytics.kid='00000000-0000-4000-8000-000000000001';
set analytics.admin='false';
insert into kid_profiles values (auth.uid(),'kid',true,'Dana','dana','א','girl'),(gen_random_uuid(),'kid',true,'Noam','noam','א','boy');
insert into games values (gen_random_uuid(),'drawing',true,'ציור'),(gen_random_uuid(),'snake',false,'נחש');
insert into game_sessions select gen_random_uuid(),id,g from games cross join (values (null::uuid),(gen_random_uuid())) x(g) where is_multiplayer;
-- MIGRATION
set timezone='Asia/Jerusalem';
do $$
declare
  tab_id uuid:=gen_random_uuid();
  room uuid:=(select id from game_sessions where classroom_id is null);
  classroom uuid:=(select id from game_sessions where classroom_id is not null);
  sample jsonb;
  r jsonb;
  v text;
begin
  begin
    perform admin_playground_report('live',current_date,current_date);
    raise exception 'kid read report';
  exception when insufficient_privilege then null; end;
  begin
    perform record_playground_activity(tab_id,gen_random_uuid(),'[]');
    raise exception 'spoofed identity';
  exception when insufficient_privilege then null; end;
  perform record_playground_activity(tab_id,auth.uid(),jsonb_build_array(jsonb_build_object('seq',1,'age',0,'state','playing','room',classroom)));
  assert not exists(select from playground_analytics.connections);
  sample:=jsonb_build_array('{"seq":1,"age":60000,"state":"home"}'::jsonb,
    jsonb_build_object('seq',2,'age',40000,'state','watching','room',room),
    jsonb_build_object('seq',3,'age',30000,'state','playing','room',room));
  perform record_playground_activity(tab_id,auth.uid(),sample);
  perform record_playground_activity(tab_id,auth.uid(),sample);
  perform record_playground_activity(gen_random_uuid(),auth.uid(),'[{"seq":1,"age":30000,"state":"playing","game":"snake"}]');
  assert (select count(*)=2 from playground_analytics.activity_intervals);
  set analytics.admin='true';
  foreach v in array array['overview','kids','games','kid','health','live'] loop
    r:=admin_playground_report(v,current_date-1,current_date,p_kid=>case when v='kid' then auth.uid() end);
    assert r is not null;
    if v='overview' then
      assert r @> '{"kids":1,"registered":2,"duration":60,"online":1,"visits":1,"peak":1}',r::text;
    elsif v='live' then assert jsonb_array_length(r->'rows')=1;
    elsif v='kid' then assert r->>'count'='4';
    elsif v='kids' then assert r->>'count'='2';
    elsif v='games' then assert jsonb_array_length(r->'games')=2;
    end if;
  end loop;
  update playground_analytics.connections set seen=now()-interval '7 minutes',started=now()-interval '8 minutes';
  assert admin_playground_report('live',current_date,current_date)->>'online'='0';
  perform public.maintain_playground_analytics();
  delete from kid_profiles where id=auth.uid();
  assert not exists(select from playground_analytics.history);
end $$;

-- A simulated recess. Verify row counts, steady-state writes and report shape.
do $$
declare
  k uuid;
  started_at timestamptz:=clock_timestamp();
  calls int:=0;
  r jsonb;
begin
  set analytics.admin='false';
  for i in 1..100 loop
    k:=gen_random_uuid();
    perform set_config('analytics.kid',k::text,true);
    insert into kid_profiles values(k,'kid',true,'Demo',i::text,'ג','boy');
    perform record_playground_activity(k,k,'[{"seq":1,"state":"home","age":120000},{"seq":2,"state":"playing","age":100000,"game":"snake"},{"seq":3,"state":"away","age":80000,"game":"snake"},{"seq":4,"state":"playing","age":70000,"game":"snake"}]');
    for j in 5..7 loop
      perform record_playground_activity(k,k,jsonb_build_array(jsonb_build_object('seq',j,'age',0,'state','playing','game','snake')));
    end loop;
    calls:=calls+4;
  end loop;
  raise notice '% submissions in %',calls,clock_timestamp()-started_at;
  assert (select count(*)=100 from playground_analytics.connections);
  assert (select count(*)=300 from playground_analytics.activity_intervals);
  set analytics.admin='true';
  started_at:=clock_timestamp();
  r:=admin_playground_report('overview',current_date-1,current_date,p_grade=>'ג');
  raise notice 'Overview elapsed %',clock_timestamp()-started_at;
  assert r @> '{"kids":100,"duration":11000,"online":100,"peak":100,"visits":100}',r::text;
  assert r->'games'->0 @> '{"plays":100,"players":100,"repeats":0,"duration":9000}';
  r:=admin_playground_report('kids',current_date-1,current_date,p_grade=>'ג',p_page=>1);
  assert jsonb_array_length(r->'rows')=50;
  r:=admin_playground_report('overview',current_date,current_date,p_start=>'08:00',p_end=>'08:30');
  assert r->'comparison'='false'::jsonb;
  insert into playground_analytics.activity_intervals values(k,'home',null,null,now()-interval '95 days',now()-interval '94 days',false);
  perform public.maintain_playground_analytics();
  assert not exists(select from playground_analytics.activity_intervals where ended<current_date-89);
end $$;

-- The lower and upper bounds of adjacent reports must not share activity.
do $$
declare
  k uuid:=gen_random_uuid();
  d date:=current_date-3;
  r jsonb;
begin
  insert into kid_profiles values(k,'kid',true,'Edges','edges','ד','girl');
  update playground_analytics.installation set since=d-1;
  insert into playground_analytics.activity_intervals values
    (k,'playing','snake',null,d-interval '10 minutes',d,false),
    (k,'playing','snake',null,d+time '08:00',d+time '08:15',false),
    (k,'home',null,null,d+time '09:00',d+time '09:10',true),
    (k,'home',null,null,d+time '09:02',d+time '09:05',false),
    (k,'home',null,null,d+time '09:11',d+time '09:12',false);
  r:=admin_playground_report('overview',d,d,p_kid=>k,p_start=>'08:15',p_end=>'09:00');
  assert r @> '{"kids":0,"visits":0,"games":null,"duration":0}',r::text;
  r:=admin_playground_report('overview',d,d,p_kid=>k,p_start=>'09:00',p_end=>'10:00');
  assert r @> '{"kids":1,"visits":2,"duration":660}',r::text;
  update playground_analytics.activity_intervals set boundary=not boundary where kid=k;
  r:=admin_playground_report('overview',d,d,p_kid=>k,p_start=>'09:00',p_end=>'10:00');
  assert r->>'visits'='1',r::text;
  delete from playground_analytics.activity_intervals where kid=k and started>=d;
  r:=admin_playground_report('overview',d-1,d,p_kid=>k);
  assert r->'days'->1->>'kids'='0',r::text;
  delete from playground_analytics.daily_summaries;
  perform maintain_playground_analytics();
  assert (select kids=0 from playground_analytics.daily_summaries where day=d);
end $$;

do $$
declare
  k uuid:=gen_random_uuid();
  t uuid:=gen_random_uuid();
  report jsonb;
  before_health jsonb:=admin_playground_report('health',current_date,current_date);
  sample jsonb:='[{"seq":1,"state":"home","age":10000}]';
begin
  insert into kid_profiles values(k,'kid',true,'Watcher','watcher','ה','boy');
  perform set_config('analytics.kid',k::text,true);
  set analytics.admin='false';
  perform record_playground_activity(t,k,sample,'{"failures":2,"dropped":1}');
  perform record_playground_activity(t,k,sample,'{"failures":2,"dropped":1}');
  set analytics.admin='true';
  report:=admin_playground_report('health',current_date,current_date);
  assert (report->>'failures')::int=2 and (report->>'dropped')::int=1;
  assert (report->>'batches')::int=(before_health->>'batches')::int+1;
  assert (report->>'samples')::int=(before_health->>'samples')::int+1;
  insert into playground_analytics.activity_intervals values
    (k,'watching','drawing',null,current_date-1,current_date-interval '1 minute',true);
  report:=admin_playground_report('kids',current_date-1,current_date,p_game=>'drawing');
  assert report->>'count'='0',report::text;
  report:=admin_playground_report('kid',current_date-1,current_date,p_kid=>k);
  assert report->'rows'->0->>'visit'='2',report::text;
  assert report->'games'->0 @> '{"players":0,"watchers":1}';
end $$;

-- Exercise permissions separately from read-model assertions.
do $$
declare
  teacher uuid:=gen_random_uuid();
  d date;
  r jsonb;
  k uuid:=gen_random_uuid();
begin
  assert not has_schema_privilege('authenticated','playground_analytics','USAGE');
  assert not has_function_privilege('anon','public.record_playground_activity(uuid,uuid,jsonb,jsonb)','EXECUTE');
  assert not has_function_privilege('authenticated','public.maintain_playground_analytics()','EXECUTE');
  assert has_function_privilege('service_role','public.maintain_playground_analytics()','EXECUTE');
  insert into kid_profiles values(teacher,'teacher',true,'Teacher','teacher','א','girl');
  perform set_config('analytics.kid',teacher::text,true);
  set analytics.admin='false';
  begin
    perform record_playground_activity(gen_random_uuid(),teacher,'[{"seq":1,"state":"home","age":0}]');
    raise exception 'staff wrote a visit';
  exception when insufficient_privilege then null; end;
  begin
    perform admin_playground_report('kids',current_date,current_date);
    raise exception 'teacher read directory';
  exception when insufficient_privilege then null; end;
  set analytics.admin='true';
  insert into kid_profiles values(k,'kid',true,'Calendar','calendar','ו','girl');
  -- Confirm Jerusalem calendar days include both copies of the autumn hour
  -- and omit the missing hour in spring, regardless of the CI machine clock.
  assert playground_analytics.seconds(tstzmultirange(tstzrange('2026-10-25','2026-10-26')))=90000;
  assert playground_analytics.seconds(tstzmultirange(tstzrange('2026-03-27','2026-03-28')))=82800;
  for d in select current_date-i from generate_series(1,89) i
    where extract(epoch from ((current_date-i+1)::timestamptz-(current_date-i)::timestamptz))<>86400
  loop
    insert into playground_analytics.activity_intervals values(k,'home',null,null,d,d+1,false);
    r:=admin_playground_report('overview',d,d,p_kid=>k);
    assert (r->>'duration')::int=extract(epoch from ((d+1)::timestamptz-d::timestamptz)),r::text;
    assert r @> '{"kids":1,"visits":1,"peak":1}';
  end loop;
  insert into playground_analytics.daily_summaries values (current_date-365,1,1),(current_date-364,1,1);
  perform maintain_playground_analytics();
  assert (select min(day)=current_date-364 from playground_analytics.daily_summaries);
end $$;
