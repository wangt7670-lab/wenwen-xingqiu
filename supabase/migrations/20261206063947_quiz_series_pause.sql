begin;

create or replace function public.quiz_v5_next_card(p_round integer) returns uuid
language plpgsql volatile set search_path='' as $$
declare next_card uuid; series_waiting boolean;
begin
  select exists(select 1 from public.quiz_v5_threads t where t.round=p_round and t.status in ('draft','sent')
    and t.snapshot->>'series_id' is not null) into series_waiting;
  select c.id into next_card from public.quiz_v5_catalog c
  join public.quiz_v5_threads prior on prior.snapshot->>'series_id'=c.series_id
    and (prior.snapshot->>'sequence')::integer=c.sequence-1 and prior.round=p_round and prior.status='answered'
  where not series_waiting and c.status='published' and not exists(select 1 from public.quiz_v5_threads t where
    t.round=p_round and t.catalog_id=c.id and t.status<>'discarded')
  order by prior.answered_at,c.sequence limit 1;
  if next_card is not null then return next_card; end if;
  return (
    select c.id from public.quiz_v5_catalog c where c.status='published' and (c.series_id is null or (not series_waiting and c.sequence=1))
      and not exists (select 1 from public.quiz_v5_threads t where t.round=p_round and t.catalog_id=c.id
        and (c.series_id is null or t.status<>'discarded'))
    order by random() limit 1
  );
end $$;

create or replace function public.quiz_v5_board(p_mode text,p_before timestamptz default null,p_search text default '',
  p_thread uuid default null,p_before_id uuid default null)
returns jsonb language plpgsql stable security definer set search_path='' as $$
declare role text := public.quiz_v5_role(); actor uuid := auth.uid(); needle text := left(btrim(coalesce(p_search,'')),100);
begin
  if p_mode is null or p_mode not in ('home','quiz','favorites','archive','thread') then
    raise sqlstate 'PT400' using message='找不到頁面。';
  end if;
  return jsonb_build_object('me',actor,'role',role,
    'members',(select jsonb_object_agg(user_id,display_name) from public.quiz_v5_members),
    'ready',(select count(*)=2 from public.quiz_v5_members),
    'round',(select round from public.quiz_v5_state where id=1),
    'published_count',(select count(*) from public.quiz_v5_catalog where status='published'),
    'remaining_count',case when p_mode='quiz' then (
      select count(*) from public.quiz_v5_catalog c
      where c.status='published' and not exists (
        select 1 from public.quiz_v5_threads t
        where t.round=(select round from public.quiz_v5_state where id=1)
          and t.catalog_id=c.id and (c.series_id is null or t.status<>'discarded')
      )
    ) end,
    'series_waiting',case when p_mode='quiz' then exists (
      select 1 from public.quiz_v5_threads t
      where t.round=(select round from public.quiz_v5_state where id=1)
        and t.status in ('draft','sent') and t.snapshot->>'series_id' is not null
    ) and not exists (
      select 1 from public.quiz_v5_catalog c where c.status='published' and c.series_id is null
        and not exists (select 1 from public.quiz_v5_threads t
          where t.round=(select round from public.quiz_v5_state where id=1) and t.catalog_id=c.id)
    ) end,
    'unread',(select count(*) from public.quiz_v5_events where recipient=actor and read_at is null),
    'draft',case when p_mode='quiz' then
      (select public.quiz_v5_thread_view(t,actor) from public.quiz_v5_threads t where sender=actor and status='draft') end,
    'threads',coalesce((select jsonb_agg(public.quiz_v5_thread_view(page.entry,actor) order by page.sent_at desc,page.id desc)
      from (select t as entry,t.sent_at,t.id from public.quiz_v5_threads t where actor in (t.sender,t.recipient)
        and t.status in ('sent','answered')
        and (p_before is null or (t.sent_at,t.id)<(p_before,p_before_id))
        and case p_mode
          when 'home' then (t.status='sent' and t.recipient=actor)
            or exists(select 1 from public.quiz_v5_events e where e.thread_id=t.id and e.recipient=actor and e.read_at is null)
          when 'favorites' then exists(select 1 from public.quiz_v5_favorites f where f.owner=actor and f.thread_id=t.id)
          when 'quiz' then needle='' or strpos(lower(t.snapshot->>'question'),lower(needle))>0
            or strpos(lower(coalesce(t.response,'')),lower(needle))>0
          when 'thread' then t.id=p_thread
          else false end
        order by t.sent_at desc,t.id desc limit 30) page),'[]'),
    'archive',case when p_mode='archive' then coalesce((select jsonb_agg(item.content order by item.content->'created_at' desc nulls last,item.source_key)
      from public.quiz_v5_legacy_history item where actor in (item.sender,item.recipient)),'[]') end);
end $$;

commit;
