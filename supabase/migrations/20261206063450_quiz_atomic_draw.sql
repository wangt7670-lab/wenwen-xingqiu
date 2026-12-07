begin;

create or replace function public.quiz_v5_interact(p_action text,p_args jsonb,p_request uuid) returns uuid
language plpgsql security definer set search_path='' as $$
declare
  caller uuid := auth.uid(); partner uuid; thread public.quiz_v5_threads; current_round integer;
  card public.quiz_v5_catalog; previous public.quiz_v5_operations; result uuid; next_id uuid;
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

  if p_action in ('draw','swap') then
    if p_action='swap' then
      update public.quiz_v5_threads t set status='discarded'
        where t.id=(p_args->>'thread_id')::uuid and t.sender=caller and t.status='draft'
          and t.snapshot->>'series_id' is null;
      if not found then
        raise sqlstate 'PT409' using message='只能更換自己尚未送出的一般題目。';
      end if;
    end if;
    select id into result from public.quiz_v5_threads where sender=caller and status='draft';
    if result is null then
      next_id := public.quiz_v5_next_card(current_round);
      select * into card from public.quiz_v5_catalog where id=next_id;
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

commit;
