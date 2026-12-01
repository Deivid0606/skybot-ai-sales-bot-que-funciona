-- Inbox: last message per conversation for a date range, in one query.
-- Replaces the client-side OFFSET scan of every message with its body,
-- which saturated the database CPU.
create or replace function public.inbox_date_scan(p_workspace_id uuid, p_start timestamptz, p_end timestamptz)
returns table(conversation_id uuid, last_direction text, last_sender text, last_response_origin text, last_customer_text text)
language sql
stable
security invoker
set search_path = public
as $$
  with m as (
    select msg.conversation_id, msg.direction::text as d, msg.sender::text as s, msg.response_origin as ro,
           msg.body, msg.created_at, msg.id
    from public.messages msg
    where msg.workspace_id = p_workspace_id
      and msg.created_at >= p_start and msg.created_at < p_end
      and msg.conversation_id is not null
  ),
  last_any as (
    select distinct on (m.conversation_id) m.conversation_id, m.d, m.s, m.ro
    from m order by m.conversation_id, m.created_at desc, m.id desc
  ),
  last_in as (
    select distinct on (m.conversation_id) m.conversation_id, m.body
    from m where m.d = 'inbound' order by m.conversation_id, m.created_at desc, m.id desc
  )
  select a.conversation_id, a.d, a.s, a.ro,
         case when i.conversation_id is not null then coalesce(i.body, '') end
  from last_any a left join last_in i on i.conversation_id = a.conversation_id;
$$;

grant execute on function public.inbox_date_scan(uuid, timestamptz, timestamptz) to authenticated;
