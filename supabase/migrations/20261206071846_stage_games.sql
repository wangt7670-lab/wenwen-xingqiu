begin;

create table public.quiz_v5_stage_items (
  id uuid primary key,
  owner uuid not null references public.quiz_v5_members(user_id),
  partner uuid not null references public.quiz_v5_members(user_id),
  kind text not null check(kind in ('duet','share')),
  revision integer not null default 0 check(revision between 0 and 3),
  value jsonb not null check(octet_length(value::text) <= 2000000),
  updated_at timestamptz not null default now(),
  check(owner<>partner)
);

create table public.quiz_v5_stage_library (
  game text not null,
  type text not null,
  text text not null check(length(btrim(text)) between 1 and 500),
  primary key(game,type,text),
  check(case game
    when 'story' then type in ('opening','event','rescue')
    when 'court' then type in ('case','side','rebuttal','evidence','rescue')
    when 'sales' then type in ('product','customer','feature','question','rescue')
    when 'persona' then type in ('role','scene','limit','event','rescue')
    else false end)
);

alter table public.quiz_v5_stage_items enable row level security;
alter table public.quiz_v5_stage_library enable row level security;
revoke all on public.quiz_v5_stage_items,public.quiz_v5_stage_library from public,anon,authenticated;

create function public.quiz_v5_stage(p_action text, p_id uuid default null, p_revision integer default null,
  p_value jsonb default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare actor uuid := auth.uid(); other uuid; play public.quiz_v5_stage_items; expected uuid;
begin
  perform public.quiz_v5_role();
  if p_action='list' then
    return coalesce((
      select jsonb_agg(row_data order by updated_at desc)
      from (
        select updated_at, (to_jsonb(i)-'value') || jsonb_build_object('game',i.value->>'game') row_data
        from public.quiz_v5_stage_items i where actor in (owner,partner)
        order by updated_at desc limit 50
      ) latest
    ),'[]'::jsonb);
  end if;
  if p_id is null then raise sqlstate 'PT400' using message='表演编号无效。'; end if;
  if p_action in ('start','share') then
    select user_id into other from public.quiz_v5_members where user_id<>actor;
    if other is null then raise sqlstate 'PT409' using message='请先设置另一位固定成员。'; end if;
    if jsonb_typeof(p_value) is distinct from 'object' or not coalesce(p_value->>'game' in ('story','court','sales','persona'),false)
      or jsonb_typeof(p_value->'plan') is distinct from 'array' or jsonb_typeof(p_value->'turns') is distinct from 'array' then
      raise sqlstate 'PT400' using message='表演计划格式有误。';
    end if;
    if jsonb_array_length(p_value->'plan')<>3 or
       jsonb_array_length(p_value->'turns')<>(case when p_action='share' then 3 else 0 end) then
      raise sqlstate 'PT400' using message='回合数量不正确。';
    end if;
    insert into public.quiz_v5_stage_items(id,owner,partner,kind,revision,value)
      values(p_id,actor,other,case when p_action='start' then 'duet' else 'share' end,
        case when p_action='start' then 0 else 3 end,p_value)
      on conflict (id) do nothing;
  end if;
  select * into play from public.quiz_v5_stage_items where id=p_id and actor in (owner,partner) for update;
  if not found then raise sqlstate 'PT404' using message='找不到这局表演。'; end if;
  if p_action='turn' then
    expected := case when mod(play.revision,2)=0 then play.owner else play.partner end;
    if play.kind<>'duet' or play.revision>=3 or play.revision is distinct from p_revision or actor<>expected then
      raise sqlstate 'PT409' using message='回合已更新，或还没轮到你。';
    end if;
    if jsonb_typeof(p_value) is distinct from 'object' or octet_length(p_value::text)>590000
      or length(coalesce(p_value->>'text',''))>4000
      or (btrim(coalesce(p_value->>'text',''))='' and nullif(p_value->'audio','null'::jsonb) is null) then
      raise sqlstate 'PT400' using message='请提交文字或有效录音。';
    end if;
    update public.quiz_v5_stage_items set value=jsonb_set(value,'{turns}',(value->'turns')||jsonb_build_array(p_value)),
      revision=revision+1,updated_at=now() where id=p_id returning * into play;
  elsif p_action not in ('start','share','get') then
    raise sqlstate 'PT400' using message='表演操作无效。';
  end if;
  return to_jsonb(play);
end $$;

create function public.quiz_v5_stage_cards(p_rows jsonb default null)
returns jsonb language plpgsql security definer set search_path='' as $$
declare added integer;
begin
  perform public.quiz_v5_role(p_rows is not null);
  if p_rows is null then
    return coalesce((select jsonb_agg(to_jsonb(card) order by game,type,text) from public.quiz_v5_stage_library card),'[]');
  end if;
  if jsonb_typeof(p_rows) is distinct from 'array' or jsonb_array_length(p_rows)>500 then
    raise sqlstate 'PT400' using message='每次最多导入 500 张卡片。';
  end if;
  insert into public.quiz_v5_stage_library(game,type,text)
    select game,type,btrim(text) from jsonb_to_recordset(p_rows) as x(game text,type text,text text)
    on conflict do nothing;
  get diagnostics added = row_count;
  return jsonb_build_object('added',added);
end $$;

revoke all on function public.quiz_v5_stage(text,uuid,integer,jsonb) from public,anon,authenticated;
revoke all on function public.quiz_v5_stage_cards(jsonb) from public,anon,authenticated;
grant execute on function public.quiz_v5_stage(text,uuid,integer,jsonb) to authenticated;
grant execute on function public.quiz_v5_stage_cards(jsonb) to authenticated;

commit;
