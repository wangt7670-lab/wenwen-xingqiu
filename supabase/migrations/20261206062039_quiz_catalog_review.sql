begin;

create or replace function public.quiz_v5_thread_view(t public.quiz_v5_threads, actor uuid) returns jsonb
language sql stable set search_path='' as $$
  select (to_jsonb(t)-'catalog_id'-'snapshot') || jsonb_build_object(
    'snapshot',case when t.status='answered' then t.snapshot
      else jsonb_build_object('question',t.snapshot->'question','series_id',t.snapshot->'series_id',
        'sequence',t.snapshot->'sequence') end,
    'favorite',exists(select 1 from public.quiz_v5_favorites f where f.owner=actor and f.thread_id=t.id),
    'unread',exists(select 1 from public.quiz_v5_events e where e.recipient=actor and e.thread_id=t.id and e.read_at is null),
    'messages',coalesce((select jsonb_agg(to_jsonb(m) order by m.created_at,m.id) from public.quiz_v5_messages m
      where m.thread_id=t.id),'[]'));
$$;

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

-- Copy compatible quiz records from the earlier preview prototype. Its tables,
-- including its performance rows and recordings, retain their original names.
do $$
begin
  if not exists (
    select 1 from information_schema.columns where table_schema='public'
      and table_name='v5_catalog' and column_name='dedupe_key'
  ) then return; end if;

  if (select count(*) from public.v5_members)<>2 or
     (select count(*) from public.v5_members where is_admin)<>1 then
    raise exception 'Verify the prototype members before copying quiz records';
  end if;
  insert into public.quiz_v5_members(user_id,slot,display_name)
    select user_id,case when is_admin then 1 else 2 end,display_name
    from public.v5_members on conflict do nothing;

  with source as (
    select id,content,status,version,nullif(public.quiz_v5_key(series_key),'') as series_id,
      sequence_no as sequence,
      count(*) filter (where status='active') over (
        partition by public.quiz_v5_key(series_key) order by sequence_no rows unbounded preceding
      ) as published_so_far
    from public.v5_catalog where kind='quiz'
  )
  insert into public.quiz_v5_catalog(id,question,answer,explanation,fingerprint,series_id,sequence,status,version)
    select id,content->>'prompt',coalesce(content->>'answer',''),coalesce(content->>'explanation',''),
      public.quiz_v5_key(content->>'prompt'),case when sequence>0 then series_id end,
      case when series_id is not null and sequence>0 then sequence end,
      case when status='deleted' then 'archived' when status<>'active' then 'disabled'
        when series_id is null or published_so_far=sequence then 'published' else 'draft' end,version
    from source where public.quiz_v5_key(content->>'prompt')<>'' order by (status='deleted'),id
    on conflict do nothing;

  insert into public.quiz_v5_threads(id,catalog_id,sender,recipient,snapshot,round,status,response,created_at,sent_at,answered_at)
    select t.id,c.id,t.sender,t.recipient,jsonb_build_object('question',t.snapshot->>'prompt',
      'answer',t.snapshot->>'answer','explanation',t.snapshot->>'explanation',
      'series_id',nullif(public.quiz_v5_key(t.series_key),''),'sequence',t.sequence_no),
      case when c.id is not null then 1 end,
      case when s.body is not null then 'answered' else 'sent' end,s.body,t.created_at,t.created_at,s.created_at
    from public.v5_threads t
    join public.quiz_v5_members sender on sender.user_id=t.sender
    join public.quiz_v5_members recipient on recipient.user_id=t.recipient
    left join public.quiz_v5_catalog c on c.id=t.catalog_id
    left join lateral (
      select submission.body,submission.created_at from public.v5_submissions submission
      where submission.thread_id=t.id and submission.mode='answer' and submission.author=t.recipient
        and submission.body is not null order by submission.position limit 1
    ) s on true
    where t.kind='quiz' and t.sender<>t.recipient and public.quiz_v5_key(t.snapshot->>'prompt')<>''
    on conflict do nothing;

  insert into public.quiz_v5_messages(id,thread_id,author,body,created_at)
    select m.id,m.thread_id,m.author,m.body,m.created_at from public.v5_messages m
    join public.quiz_v5_threads t on t.id=m.thread_id
    where m.author in (t.sender,t.recipient) and length(m.body) between 1 and 3000 on conflict do nothing;

  insert into public.quiz_v5_favorites(owner,thread_id)
    select f.user_id,t.id from public.v5_favorites f
    join public.v5_submissions s on s.id=f.submission_id and s.mode='answer'
    join public.quiz_v5_threads t on t.id=s.thread_id and t.status='answered'
    where f.user_id in (t.sender,t.recipient) on conflict do nothing;

  insert into public.quiz_v5_events(thread_id,recipient,kind,created_at)
    select t.id,t.recipient,'question',t.sent_at from public.quiz_v5_threads t
    where t.status='sent' and not exists (select 1 from public.quiz_v5_events e where e.thread_id=t.id);
end $$;

commit;
