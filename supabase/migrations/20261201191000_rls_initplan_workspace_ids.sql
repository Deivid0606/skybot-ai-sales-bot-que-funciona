-- RLS rápido: las políticas llamaban a funciones plpgsql por CADA fila
-- (is_workspace_member, has_workspace_access, has_role). Con miles de
-- mensajes eso saturó la CPU de la base. Ahora la lista de workspaces del
-- usuario se calcula UNA vez por consulta. Los permisos son los mismos.
create or replace function public.my_member_workspace_ids()
returns setof uuid language sql stable security definer set search_path = public as $$
  select wm.workspace_id from public.workspace_members wm where wm.user_id = auth.uid()
$$;

create or replace function public.my_access_workspace_ids()
returns setof uuid language sql stable security definer set search_path = public as $$
  select w.id from public.workspaces w where w.owner_id = auth.uid()
  union
  select wm.workspace_id from public.workspace_members wm where wm.user_id = auth.uid()
$$;

grant execute on function public.my_member_workspace_ids() to authenticated, anon;
grant execute on function public.my_access_workspace_ids() to authenticated, anon;

do $$
declare
  t text;
  member_or_admin text := '(workspace_id in (select public.my_member_workspace_ids())) or (select public.has_role((select auth.uid()), ''admin''::app_role))';
  access text := 'workspace_id in (select public.my_access_workspace_ids())';
begin
  set local lock_timeout = '5s';
  foreach t in array array['messages','conversations','contacts','conversation_labels','order_items','orders'] loop
    execute format('alter policy %I on public.%I using (%s) with check (%s)', t || '_ws_access', t, member_or_admin, member_or_admin);
    execute format('alter policy workspace_access_select on public.%I using (%s)', t, access);
    execute format('alter policy workspace_access_update on public.%I using (%s) with check (%s)', t, access, access);
    execute format('alter policy workspace_access_delete on public.%I using (%s)', t, access);
    execute format('alter policy workspace_access_insert on public.%I with check (%s)', t, access);
  end loop;

  execute format('alter policy workspace_access_select on public.notifications using (%s)', access);
  execute format('alter policy workspace_access_update on public.notifications using (%s) with check (%s)', access, access);
  execute format('alter policy workspace_access_delete on public.notifications using (%s)', access);
  execute format('alter policy workspace_access_insert on public.notifications with check (%s)', access);
  alter policy notifications_admin on public.notifications
    using ((select public.has_role((select auth.uid()), 'admin'::app_role)))
    with check ((select public.has_role((select auth.uid()), 'admin'::app_role)));
  alter policy notifications_read on public.notifications
    using (((audience = 'seller') and workspace_id in (select public.my_member_workspace_ids()))
           or (select public.has_role((select auth.uid()), 'admin'::app_role)));
  alter policy notifications_update on public.notifications
    using (((audience = 'seller') and workspace_id in (select public.my_member_workspace_ids()))
           or (select public.has_role((select auth.uid()), 'admin'::app_role)))
    with check (((audience = 'seller') and workspace_id in (select public.my_member_workspace_ids()))
           or (select public.has_role((select auth.uid()), 'admin'::app_role)));
end $$;
