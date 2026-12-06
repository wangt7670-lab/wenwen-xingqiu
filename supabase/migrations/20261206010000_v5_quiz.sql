begin;

-- The two slots and their roles are provisioned by the database operator.
create table public.quiz_v5_members (
  user_id uuid primary key references auth.users(id) on delete restrict,
  slot smallint not null unique check (slot in (1, 2)),
  display_name text not null check (length(btrim(display_name)) between 1 and 40)
);
create table public.quiz_v5_state (
  id smallint primary key check (id=1),
  round integer not null default 1,
  catalog_revision bigint not null default 0
);
insert into public.quiz_v5_state(id) values (1);

create table public.quiz_v5_catalog (
  id uuid primary key default gen_random_uuid(),
  question text not null,
  answer text not null,
  explanation text not null,
  fingerprint text not null unique,
  series_id text,
  sequence integer,
  external_id text unique,
  status text not null check (status in ('draft','published','disabled','archived')),
  version integer not null default 1,
  created_at timestamptz not null default now(),
  published_at timestamptz,
  check ((series_id is null and sequence is null) or (series_id is not null and sequence > 0))
);
create unique index quiz_v5_catalog_series_position on public.quiz_v5_catalog(series_id,sequence) where status<>'archived';
create table public.quiz_v5_import_batches (
  id uuid primary key default gen_random_uuid(),
  actor uuid not null references public.quiz_v5_members(user_id),
  file_digest text not null,
  resolution text not null,
  results jsonb not null,
  created_at timestamptz not null default now()
);
create table public.quiz_v5_threads (
  id uuid primary key default gen_random_uuid(),
  catalog_id uuid references public.quiz_v5_catalog(id) on delete restrict,
  sender uuid not null references public.quiz_v5_members(user_id),
  recipient uuid not null references public.quiz_v5_members(user_id),
  snapshot jsonb not null,
  round integer,
  status text not null check (status in ('draft','sent','answered','discarded')),
  response text,
  parent_id uuid references public.quiz_v5_threads(id),
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  answered_at timestamptz,
  check (sender<>recipient),
  check ((status='answered')=(response is not null))
);
create unique index quiz_v5_one_draft_per_sender on public.quiz_v5_threads(sender) where status='draft';
create index quiz_v5_threads_round on public.quiz_v5_threads(round,catalog_id);
create table public.quiz_v5_messages (
  id uuid primary key default gen_random_uuid(),
  thread_id uuid not null references public.quiz_v5_threads(id),
  author uuid not null references public.quiz_v5_members(user_id),
  body text not null check (length(body) between 1 and 3000),
  created_at timestamptz not null default now()
);
create table public.quiz_v5_events (
  id uuid primary key default gen_random_uuid(),
  thread_id uuid not null references public.quiz_v5_threads(id),
  recipient uuid not null references public.quiz_v5_members(user_id),
  kind text not null check (kind in ('question','answer','followup','comment')),
  created_at timestamptz not null default now(),
  read_at timestamptz
);
create index quiz_v5_events_recipient on public.quiz_v5_events(recipient,created_at desc);
create table public.quiz_v5_favorites (
  owner uuid not null references public.quiz_v5_members(user_id),
  thread_id uuid not null references public.quiz_v5_threads(id),
  primary key(owner,thread_id)
);
create table public.quiz_v5_operations (
  actor uuid not null references public.quiz_v5_members(user_id),
  id uuid not null,
  action text not null,
  args jsonb not null,
  result uuid,
  primary key(actor,id)
);

create table public.quiz_v5_legacy_members (
  room_code text not null references public.quiz_rooms(code) on delete restrict,
  legacy_player uuid not null,
  member_id uuid not null references public.quiz_v5_members(user_id),
  primary key(room_code,legacy_player),
  unique(room_code,member_id)
);
create table public.quiz_v5_legacy_history (
  room_code text not null references public.quiz_rooms(code) on delete restrict,
  source_key text not null,
  sender uuid not null references public.quiz_v5_members(user_id),
  recipient uuid not null references public.quiz_v5_members(user_id),
  content jsonb not null,
  primary key(room_code,source_key)
);

do $$
declare t regclass;
begin
  foreach t in array array[
    'public.quiz_v5_members', 'public.quiz_v5_state', 'public.quiz_v5_catalog', 'public.quiz_v5_import_batches',
    'public.quiz_v5_threads', 'public.quiz_v5_messages', 'public.quiz_v5_events', 'public.quiz_v5_favorites',
    'public.quiz_v5_operations', 'public.quiz_v5_legacy_members', 'public.quiz_v5_legacy_history'
  ]::regclass[] loop
    execute format('alter table %s enable row level security', t);
    execute format('revoke all on table %s from public, anon, authenticated', t);
  end loop;
end $$;

create function public.quiz_v5_role(require_admin boolean default false) returns text
language plpgsql stable security definer set search_path='' as $$
declare member_slot smallint;
begin
  if not exists (
    select 1 from auth.sessions s where s.user_id=auth.uid() and s.id::text=auth.jwt()->>'session_id'
  ) then
    raise sqlstate 'PT401' using message='登入已過期，請重新登入。';
  end if;
  select slot into member_slot from public.quiz_v5_members where user_id=auth.uid();
  if member_slot is null or (require_admin and member_slot<>1) then
    raise sqlstate 'PT403' using message='此操作需要私人空間或管理員權限。';
  end if;
  return case member_slot when 1 then 'admin' else 'member' end;
end $$;

create function public.quiz_v5_key(value text) returns text language sql immutable set search_path='' as $$
  select regexp_replace(lower(normalize(coalesce(value,''),NFKC)), '[[:space:]]+', '', 'g');
$$;

create function public.quiz_v5_clean(row_data jsonb) returns jsonb language plpgsql immutable set search_path='' as $$
declare
  question text := btrim(coalesce(row_data->>'question',''));
  answer text := btrim(coalesce(row_data->>'answer',''));
  explanation text := btrim(coalesce(row_data->>'explanation',''));
  series text := nullif(public.quiz_v5_key(row_data->>'series_id'),'');
  ordering text := nullif(btrim(row_data->>'sequence'),'');
  external_id text := nullif(btrim(row_data->>'external_id'),'');
  status text := coalesce(nullif(btrim(row_data->>'status'),''),'draft');
begin
  if jsonb_typeof(row_data) is distinct from 'object'
     or public.quiz_v5_key(question)='' or public.quiz_v5_key(answer)=''
     or length(question)>500 or length(answer)>3000 or length(explanation)>3000 then
    raise sqlstate 'PT400' using message='請填寫題目及參考答案，並檢查文字長度。';
  end if;
  if length(series)>100 or length(external_id)>100
     or (series is null)<>(ordering is null)
     or (ordering is not null and ordering !~ '^[1-9][0-9]{0,5}$')
     or status not in ('draft','published','disabled') then
    raise sqlstate 'PT400' using message='請檢查題組順序、外部編號及發佈狀態。';
  end if;
  return jsonb_build_object('question',question,'answer',answer,'explanation',explanation,
    'series_id',series,'sequence',ordering::integer,'external_id',external_id,'status',status);
end $$;

-- Published rows must form a complete prefix starting at one.
create function public.quiz_v5_series_gap(changes jsonb) returns text
language sql stable set search_path='' as $$
  with proposed as (
    select (value->>'id')::uuid as id,value->'content' as content from jsonb_array_elements(changes)
  ), effective as (
    select c.series_id,c.sequence from public.quiz_v5_catalog c
      where c.status='published' and c.series_id is not null
        and not exists(select 1 from proposed p where p.id=c.id)
    union all
    select p.content->>'series_id',(p.content->>'sequence')::integer from proposed p
      where p.content->>'status'='published' and p.content->>'series_id' is not null
  )
  select series_id from effective group by series_id
    having min(sequence)<>1 or max(sequence)<>count(distinct sequence) order by series_id limit 1;
$$;

create function public.quiz_v5_write_catalog(p_id uuid, c jsonb) returns void
language sql set search_path='' as $$
  insert into public.quiz_v5_catalog (id,question,answer,explanation,fingerprint,series_id,sequence,external_id,status,published_at)
  values (p_id,c->>'question',c->>'answer',c->>'explanation',public.quiz_v5_key(c->>'question'),
    c->>'series_id',(c->>'sequence')::integer,c->>'external_id',c->>'status',
    case when c->>'status'='published' then now() end)
  on conflict (id) do update set question=excluded.question,answer=excluded.answer,explanation=excluded.explanation,
    fingerprint=excluded.fingerprint, series_id=excluded.series_id, sequence=excluded.sequence, external_id=excluded.external_id,
    status=excluded.status, version=quiz_v5_catalog.version+1,
    published_at=coalesce(quiz_v5_catalog.published_at,excluded.published_at);
$$;

create function public.quiz_v5_import(p_rows jsonb,p_publish boolean,p_resolution text,p_revision bigint,p_digest text) returns jsonb
language plpgsql security definer set search_path='' as $$
declare
  item jsonb; cleaned jsonb; changes jsonb := '[]'; results jsonb := '[]';
  seen_keys text[] := '{}'; seen_external text[] := '{}'; seen_slots text[] := '{}';
  key text; ext text; slot text; label text; note text; gap text;
  existing public.quiz_v5_catalog; target uuid; revision bigint;
  added integer := 0; changed integer := 0; duplicates integer := 0; errors integer := 0; drafts integer := 0;
begin
  perform public.quiz_v5_role(true);
  if jsonb_typeof(p_rows) is distinct from 'array' or p_resolution not in ('skip','overwrite')
     or p_resolution is null or p_digest is null or p_digest !~ '^[a-f0-9]{64}$'
     or jsonb_array_length(p_rows)>500 then
    raise sqlstate 'PT400' using message='請提供有效的 Excel 匯入資料，每次最多 500 筆。';
  end if;
  perform pg_advisory_xact_lock(31071,5);
  select catalog_revision into revision from public.quiz_v5_state where id=1;
  if p_publish and p_revision is distinct from revision then
    raise sqlstate 'PT409' using message='題庫已更新，請重新預覽。';
  end if;
  for item in select value from jsonb_array_elements(p_rows) loop
    label := 'new'; note := ''; cleaned := null;
    begin
      if item ? 'error' then raise sqlstate 'PT400' using message=left(item->>'error',200); end if;
      cleaned := public.quiz_v5_clean(item->'content');
      key := public.quiz_v5_key(cleaned->>'question');
      ext := cleaned->>'external_id';
      slot := (cleaned->>'series_id') || ':' || (cleaned->>'sequence');
      if key=any(seen_keys) or ext=any(seen_external) then
        raise sqlstate 'PT422' using message='匯入批次內有相同題目或外部編號，略過。';
      end if;
      if slot=any(seen_slots) then
        raise sqlstate 'PT400' using message='匯入批次內的題組順序重複。';
      end if;
      seen_keys := array_append(seen_keys,key);
      if ext is not null then seen_external := array_append(seen_external,ext); end if;
      if slot is not null then seen_slots := array_append(seen_slots,slot); end if;
      select * into existing from public.quiz_v5_catalog where external_id=ext;
      target := coalesce(existing.id,gen_random_uuid());
      if existing.id is not null and (p_resolution='skip' or existing.status='archived') then
        label := 'duplicate'; note := '外部編號已存在，略過。';
      elsif exists(select 1 from public.quiz_v5_catalog where fingerprint=key and id<>target) then
        label := 'duplicate'; note := '相同題目已存在，略過。';
      else
        if exists(select 1 from public.quiz_v5_catalog where series_id=cleaned->>'series_id'
          and sequence=(cleaned->>'sequence')::integer and status<>'archived' and id<>target) then
          raise sqlstate 'PT400' using message='題組順序已被使用。';
        end if;
        if existing.id is not null then
          if (existing.series_id,existing.sequence) is distinct from (cleaned->>'series_id',(cleaned->>'sequence')::integer)
              and exists(select 1 from public.quiz_v5_threads where catalog_id=target) then
            raise sqlstate 'PT400' using message='已抽出的題目須保留原題組順序。';
          end if;
          if (to_jsonb(existing) - 'id' - 'fingerprint' - 'version' - 'created_at' - 'published_at')=cleaned then
            label := 'duplicate'; note := '外部編號及內容相同，略過。';
          else label := 'updated'; end if;
        end if;
        if label in ('new','updated') then
          changes := changes||jsonb_build_array(jsonb_build_object('id',target,'content',cleaned));
          drafts := drafts + (cleaned->>'status'='draft')::integer;
        end if;
      end if;
    exception
      when sqlstate 'PT400' then label := 'error'; note := SQLERRM;
      when sqlstate 'PT422' then label := 'duplicate'; note := SQLERRM;
    end;
    added := added+(label='new')::integer;
    changed := changed+(label='updated')::integer;
    duplicates := duplicates+(label='duplicate')::integer;
    errors := errors+(label='error')::integer;
    results := results||jsonb_build_array(jsonb_build_object('row',item->'row','status',label,'note',note,
      'content',coalesce(cleaned,item->'content')));
  end loop;
  gap := public.quiz_v5_series_gap(changes);
  if p_publish and gap is not null then
    raise sqlstate 'PT400' using message='已發佈的系列題必須從第 1 題連續排列。題組：'||gap;
  end if;
  if p_publish and added+changed>0 then
    for item in select value from jsonb_array_elements(changes) loop
      perform public.quiz_v5_write_catalog((item->>'id')::uuid,item->'content');
    end loop;
    update public.quiz_v5_state set catalog_revision=catalog_revision+1 where id=1;
    insert into public.quiz_v5_import_batches(actor,file_digest,resolution,results)
      values(auth.uid(),p_digest,p_resolution,jsonb_build_object('added',added,'updated',changed,'errors',errors,'drafts',drafts));
  end if;
  return jsonb_build_object('rows',results,'added',added,'updated',changed,'duplicates',duplicates,
    'errors',errors,'drafts',drafts,'series_gap',gap,'revision',revision);
end $$;

create function public.quiz_v5_admin_catalog() returns jsonb
language plpgsql stable security definer set search_path='' as $$
begin
  perform public.quiz_v5_role(true);
  return coalesce((select jsonb_agg(to_jsonb(c)-'fingerprint' order by c.created_at,c.id)
    from public.quiz_v5_catalog c where c.status<>'archived'),'[]');
end $$;

create function public.quiz_v5_edit(p_id uuid,p_version integer,p_action text,p_content jsonb default null) returns void
language plpgsql security definer set search_path='' as $$
declare existing public.quiz_v5_catalog; cleaned jsonb; target uuid := coalesce(p_id,gen_random_uuid());
begin
  perform public.quiz_v5_role(true);
  perform pg_advisory_xact_lock(31071,5);
  if p_action='create' and p_id is null then
    cleaned := public.quiz_v5_clean(p_content);
  else
    select * into existing from public.quiz_v5_catalog where id=p_id and status<>'archived';
    if not found or existing.version is distinct from p_version then
      raise sqlstate 'PT409' using message='題目已更新，請重新載入。';
    end if;
    if p_action='edit' then
      cleaned := public.quiz_v5_clean(p_content);
      if (existing.series_id,existing.sequence) is distinct from (cleaned->>'series_id',(cleaned->>'sequence')::integer)
         and exists(select 1 from public.quiz_v5_threads where catalog_id=target) then
        raise sqlstate 'PT409' using message='已抽出的題目須保留原題組順序。';
      end if;
    elsif p_action in ('draft','published','disabled','archived') then
      cleaned := to_jsonb(existing)||jsonb_build_object('status',p_action);
    else raise sqlstate 'PT400' using message='不支援此操作。'; end if;
  end if;
  if public.quiz_v5_series_gap(jsonb_build_array(jsonb_build_object('id',target,'content',cleaned))) is not null then
    raise sqlstate 'PT400' using message='已發佈的系列題必須從第 1 題連續排列。';
  end if;
  perform public.quiz_v5_write_catalog(target,cleaned);
  update public.quiz_v5_state set catalog_revision=catalog_revision+1 where id=1;
exception when unique_violation then
  raise sqlstate 'PT409' using message='題目、外部編號或題組順序已存在。';
end $$;

create function public.quiz_v5_catalog_status(p_items jsonb,p_status text) returns void
language plpgsql security definer set search_path='' as $$
declare item jsonb; existing public.quiz_v5_catalog; changes jsonb := '[]';
begin
  perform public.quiz_v5_role(true);
  if jsonb_typeof(p_items) is distinct from 'array' or p_status is distinct from 'disabled'
     or jsonb_array_length(p_items) not between 1 and 500 then
    raise sqlstate 'PT400' using message='每次可停用 1 至 500 題。';
  end if;
  perform pg_advisory_xact_lock(31071,5);
  for item in select value from jsonb_array_elements(p_items) loop
    select * into existing from public.quiz_v5_catalog where id=(item->>'id')::uuid and status<>'archived';
    if not found or existing.version is distinct from (item->>'version')::integer then
      raise sqlstate 'PT409' using message='題庫已更新，請重新載入。';
    end if;
    changes := changes||jsonb_build_array(jsonb_build_object('id',existing.id,
      'content',to_jsonb(existing)||jsonb_build_object('status',p_status)));
  end loop;
  if public.quiz_v5_series_gap(changes) is not null then
    raise sqlstate 'PT400' using message='請一併停用後續題目，讓已發佈的題組保持連續。';
  end if;
  for item in select distinct value from jsonb_array_elements(changes) loop
    perform public.quiz_v5_write_catalog((item->>'id')::uuid,item->'content');
  end loop;
  update public.quiz_v5_state set catalog_revision=catalog_revision+1 where id=1;
exception when invalid_text_representation then raise sqlstate 'PT400' using message='請檢查選取的題目。';
end $$;

create function public.quiz_v5_next_card(p_round integer) returns uuid
language plpgsql volatile set search_path='' as $$
declare next_card uuid;
begin
  if exists(select 1 from public.quiz_v5_threads t where t.round=p_round and t.status in ('draft','sent')
    and t.snapshot->>'series_id' is not null) then return null; end if;
  select c.id into next_card from public.quiz_v5_catalog c
  join public.quiz_v5_threads prior on prior.snapshot->>'series_id'=c.series_id
    and (prior.snapshot->>'sequence')::integer=c.sequence-1 and prior.round=p_round and prior.status='answered'
  where c.status='published' and not exists(select 1 from public.quiz_v5_threads t where
    t.round=p_round and t.catalog_id=c.id and t.status<>'discarded')
  order by prior.answered_at,c.sequence limit 1;
  if next_card is not null then return next_card; end if;
  return (
    select c.id from public.quiz_v5_catalog c where c.status='published' and (c.series_id is null or c.sequence=1)
      and not exists (select 1 from public.quiz_v5_threads t where t.round=p_round and t.catalog_id=c.id
        and (c.series_id is null or t.status<>'discarded'))
    order by random() limit 1
  );
end $$;

create function public.quiz_v5_interact(p_action text,p_args jsonb,p_request uuid) returns uuid
language plpgsql security definer set search_path='' as $$
declare
  caller uuid := auth.uid(); partner uuid; thread public.quiz_v5_threads; current_round integer;
  card public.quiz_v5_catalog; previous public.quiz_v5_operations; result uuid;
  question text := btrim(coalesce(p_args->>'question',''));
  answer text := btrim(coalesce(p_args->>'answer',''));
  explanation text := btrim(coalesce(p_args->>'explanation',''));
  body text := btrim(coalesce(p_args->>'text',''));
begin
  perform public.quiz_v5_role();
  if p_request is null or jsonb_typeof(p_args) is distinct from 'object' then
    raise sqlstate 'PT400' using message='操作識別或格式不正確。';
  end if;
  perform pg_advisory_xact_lock(31071,5);
  select * into previous from public.quiz_v5_operations where quiz_v5_operations.actor=caller and id=p_request;
  if found then
    if previous.action is distinct from p_action or previous.args is distinct from p_args then
      raise sqlstate 'PT409' using message='操作內容已變更，請重試。';
    end if;
    return previous.result;
  end if;
  select user_id into partner from public.quiz_v5_members where user_id<>caller;
  if partner is null then raise sqlstate 'PT409' using message='請先設定另一位固定帳戶。'; end if;
  select round into current_round from public.quiz_v5_state where id=1;

  if p_action='draw' then
    select id into result from public.quiz_v5_threads where sender=caller and status='draft';
    if result is null then
      select * into card from public.quiz_v5_catalog where id=public.quiz_v5_next_card(current_round);
      if not found then
        if exists(select 1 from public.quiz_v5_threads t where t.round=current_round and t.status in ('draft','sent')
          and t.snapshot->>'series_id' is not null) then
          raise sqlstate 'PT409' using message='請先完成這組連環題的當前問題。';
        end if;
        raise sqlstate 'PT409' using message='題庫尚無未抽過的已發佈題目，可請管理員匯入或重開一輪。';
      end if;
      insert into public.quiz_v5_threads(catalog_id,sender,recipient,snapshot,round,status)
        values(card.id,caller,partner,jsonb_build_object('question',card.question,'answer',card.answer,
          'explanation',card.explanation,'series_id',card.series_id,'sequence',card.sequence),current_round,'draft')
        returning id into result;
    end if;
  elsif p_action='reset' then
    if not exists(select 1 from public.quiz_v5_threads t where t.round=current_round)
      or exists(select 1 from public.quiz_v5_threads t where t.round=current_round and t.status in ('draft','sent'))
      or public.quiz_v5_next_card(current_round) is not null then
      raise sqlstate 'PT409' using message='請先送出或放棄預覽、完成待答題並抽完這一輪。';
    end if;
    update public.quiz_v5_state set round=round+1 where id=1;
  elsif p_action='custom' then
    if public.quiz_v5_key(question)='' or length(question)>500 or length(answer)>3000 or length(explanation)>3000 then
      raise sqlstate 'PT400' using message='請填寫題目，並檢查題目及答案的文字長度。';
    end if;
    if p_args->>'parent_id' is not null and not exists(select 1 from public.quiz_v5_threads t where
      t.id=(p_args->>'parent_id')::uuid and caller in (t.sender,t.recipient) and t.status='answered') then
      raise sqlstate 'PT404' using message='找不到可反問的問答。';
    end if;
    insert into public.quiz_v5_threads(sender,recipient,snapshot,status,sent_at,parent_id)
      values(caller,partner,jsonb_build_object('question',question,'answer',answer,'explanation',explanation),
        'sent',now(),(p_args->>'parent_id')::uuid) returning id into result;
    insert into public.quiz_v5_events(thread_id,recipient,kind)
      values(result,partner,case when p_args->>'parent_id' is null then 'question' else 'followup' end);
  else
    select * into thread from public.quiz_v5_threads t where t.id=(p_args->>'thread_id')::uuid
      and ((t.sender=caller and t.status<>'discarded') or (t.recipient=caller and t.status in ('sent','answered')));
    if not found then raise sqlstate 'PT404' using message='找不到這則問答。'; end if;
    result := thread.id;
    if p_action in ('send','discard') and thread.sender=caller and thread.status='draft' then
      if p_action='send' and not exists(select 1 from public.quiz_v5_catalog where id=thread.catalog_id and status='published') then
        raise sqlstate 'PT409' using message='題目已停用，請放棄預覽再抽題。';
      end if;
      update public.quiz_v5_threads set status=case p_action when 'send' then 'sent' else 'discarded' end,
        sent_at=case when p_action='send' then now() end where id=result;
      if p_action='send' then insert into public.quiz_v5_events(thread_id,recipient,kind) values(result,partner,'question'); end if;
    elsif p_action='answer' and thread.recipient=caller and thread.status='sent' then
      if public.quiz_v5_key(body)='' or length(body)>6000 then
        raise sqlstate 'PT400' using message='請填寫答案，最多 6000 字。';
      end if;
      update public.quiz_v5_threads set response=body,status='answered',answered_at=now() where id=result;
      update public.quiz_v5_events set read_at=now() where thread_id=result and recipient=caller and read_at is null;
      insert into public.quiz_v5_events(thread_id,recipient,kind) values(result,partner,'answer');
    elsif p_action='comment' and thread.status='answered' then
      if public.quiz_v5_key(body)='' or length(body)>3000 then
        raise sqlstate 'PT400' using message='請填寫留言，最多 3000 字。';
      end if;
      insert into public.quiz_v5_messages(thread_id,author,body) values(result,caller,body);
      insert into public.quiz_v5_events(thread_id,recipient,kind) values(result,partner,'comment');
    elsif p_action='favorite' and thread.status='answered' then
      if p_args->'saved'='true'::jsonb then
        insert into public.quiz_v5_favorites(owner,thread_id) values(caller,result) on conflict do nothing;
      else
        delete from public.quiz_v5_favorites where owner=caller and thread_id=result;
      end if;
    elsif p_action='read' then
      update public.quiz_v5_events set read_at=now() where thread_id=result and recipient=caller and read_at is null;
    else raise sqlstate 'PT409' using message='這則問答現時無法執行此操作。'; end if;
  end if;
  insert into public.quiz_v5_operations(actor,id,action,args,result) values(caller,p_request,p_action,p_args,result);
  return result;
exception when invalid_text_representation then raise sqlstate 'PT400' using message='請檢查輸入格式。';
end $$;

create function public.quiz_v5_thread_view(t public.quiz_v5_threads, actor uuid) returns jsonb
language sql stable set search_path='' as $$
  select (to_jsonb(t)-'catalog_id'-'snapshot') || jsonb_build_object(
    'snapshot',case when t.status='answered' or t.sender=actor then t.snapshot
      else jsonb_build_object('question',t.snapshot->'question','series_id',t.snapshot->'series_id',
        'sequence',t.snapshot->'sequence') end,
    'favorite',exists(select 1 from public.quiz_v5_favorites f where f.owner=actor and f.thread_id=t.id),
    'unread',exists(select 1 from public.quiz_v5_events e where e.recipient=actor and e.thread_id=t.id and e.read_at is null),
    'messages',coalesce((select jsonb_agg(to_jsonb(m) order by m.created_at,m.id) from public.quiz_v5_messages m
      where m.thread_id=t.id),'[]'));
$$;

create function public.quiz_v5_board(p_mode text,p_before timestamptz default null,p_search text default '',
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

-- The operator maps and migrates a verified room from the SQL console. No client grant.
create function public.quiz_v5_copy_room(p_code text) returns integer
language plpgsql set search_path='' as $$
declare room jsonb; copied integer;
begin
  select payload into room from public.quiz_rooms where code=p_code;
  if room is null or jsonb_array_length(room->'players') is distinct from 2 or
    (select count(*) from public.quiz_v5_legacy_members m where m.room_code=p_code
      and exists(select 1 from jsonb_array_elements(room->'players') p where p->>'id'=m.legacy_player::text))<>2 then
    raise sqlstate 'PT400' using message='必要的兩位舊玩家對應尚未核對。';
  end if;
  with entries as (
    select value as item from jsonb_array_elements(coalesce(room->'history','[]'))
    union all select room->'current' where room->'current'->'answered' = 'true'::jsonb
  ), copied_content as (
    select a.member_id as sender,b.member_id as recipient,jsonb_build_object(
      'question',e.item->>'question','response',case when e.item->>'type'='open' then e.item->>'answerText'
        else e.item->'options'->>((e.item->>'selectedIndex')::integer) end,
      'answer',case when e.item->>'type'='open' then e.item->>'referenceAnswer'
        else e.item->'options'->>((e.item->>'answerIndex')::integer) end,
      'explanation',e.item->>'explanation','created_at',e.item->'createdAt') as content
    from entries e join public.quiz_v5_legacy_members a on a.room_code=p_code and a.legacy_player::text=e.item->>'createdBy'
    join public.quiz_v5_legacy_members b on b.room_code=p_code and b.legacy_player::text=e.item->>'answerBy'
    where e.item->'answered'='true'::jsonb and a.member_id<>b.member_id
  )
  insert into public.quiz_v5_legacy_history(room_code,source_key,sender,recipient,content)
    select p_code,md5(content::text||sender::text||recipient::text)||':'||
      row_number() over(partition by content,sender,recipient),sender,recipient,content from copied_content
      on conflict do nothing;
  get diagnostics copied = row_count;
  return copied;
end $$;

revoke all on function public.quiz_v5_role(boolean),public.quiz_v5_key(text),public.quiz_v5_clean(jsonb),
 public.quiz_v5_series_gap(jsonb),public.quiz_v5_write_catalog(uuid,jsonb),public.quiz_v5_import(jsonb,boolean,text,bigint,text),
 public.quiz_v5_admin_catalog(),public.quiz_v5_edit(uuid,integer,text,jsonb),public.quiz_v5_catalog_status(jsonb,text),public.quiz_v5_next_card(integer),
 public.quiz_v5_interact(text,jsonb,uuid),public.quiz_v5_thread_view(public.quiz_v5_threads,uuid),
 public.quiz_v5_board(text,timestamptz,text,uuid,uuid),public.quiz_v5_copy_room(text) from public,anon,authenticated;
grant execute on function public.quiz_v5_role(boolean),public.quiz_v5_import(jsonb,boolean,text,bigint,text),
  public.quiz_v5_admin_catalog(),public.quiz_v5_edit(uuid,integer,text,jsonb),public.quiz_v5_catalog_status(jsonb,text),public.quiz_v5_interact(text,jsonb,uuid),
  public.quiz_v5_board(text,timestamptz,text,uuid,uuid) to authenticated;

commit;
