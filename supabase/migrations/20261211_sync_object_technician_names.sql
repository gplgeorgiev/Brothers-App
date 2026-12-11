-- Синхронизира имената на обекти и техници в записите, които ги пазят като текст.
-- Справките, Отчитане и касата по техник групират по тези текстове, затова при
-- преименуване старите записи трябва да получат новото име в същата транзакция.
-- Пуска се веднъж (DEV, после PROD); след това работи сам при всяко преименуване.

-- ── ОБЕКТИ ───────────────────────────────────────────────────────────────
create or replace function sync_object_name() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.name is distinct from old.name then
    -- хедъри и отчитания: по object_id (+ стари записи без object_id, по старото име)
    update operation_headers set object_name = new.name
      where (object_id = new.id or (object_id is null and object_name = old.name))
        and object_name is distinct from new.name;
    update cashflow set object_name = new.name
      where (object_id = new.id or (object_id is null and object_name = old.name))
        and object_name is distinct from new.name;
    -- редове: само тези със старото име, към хедър на обекта (или хедър без обект)
    update operations o set object_name = new.name
      from operation_headers h
      where h.id = o.header_id
        and (h.object_id = new.id or h.object_id is null)
        and o.object_name = old.name;
  end if;
  return new;
end $$;

drop trigger if exists trg_sync_object_name on objects;
create trigger trg_sync_object_name
  after update of name on objects
  for each row execute function sync_object_name();

-- ── ТЕХНИЦИ ──────────────────────────────────────────────────────────────
-- Началното салдо е един хедър без техник с по един ред каса за всеки техник,
-- затова редовете се търсят по старото име, а не през хедъра.
create or replace function sync_technician_name() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.name is distinct from old.name then
    update operation_headers set technician_name = new.name
      where (technician_id = new.id or (technician_id is null and technician_name = old.name))
        and technician_name is distinct from new.name;
    update cashflow set technician_name = new.name
      where (technician_id = new.id or (technician_id is null and technician_name = old.name))
        and technician_name is distinct from new.name;
    update operations set technician_name = new.name
      where technician_name = old.name;
    -- етикетът на реда за начално салдо: "Каса (Име)"
    update operations set product_name = 'Каса (' || new.name || ')'
      where product_name = 'Каса (' || old.name || ')';
  end if;
  return new;
end $$;

drop trigger if exists trg_sync_technician_name on technicians;
create trigger trg_sync_technician_name
  after update of name on technicians
  for each row execute function sync_technician_name();
