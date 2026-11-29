-- Hifz-trainer: één rij per gebruiker met je voortgang (ayat, Mijn woorden, dagtellingen per
-- apparaat en een paar instellingen). Plak dit in de SQL Editor van je Supabase-project en klik Run.

create table if not exists public.hifz_sync (
  user_id uuid primary key default auth.uid() references auth.users (id) on delete cascade,
  data jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

-- Alleen ingelogde gebruikers, en alleen hun eigen rij.
alter table public.hifz_sync enable row level security;

revoke all on table public.hifz_sync from anon, authenticated;
grant select, insert, update on table public.hifz_sync to authenticated;

drop policy if exists "hifz eigen rij lezen" on public.hifz_sync;
create policy "hifz eigen rij lezen" on public.hifz_sync
  for select to authenticated
  using ((select auth.uid()) = user_id);

drop policy if exists "hifz eigen rij toevoegen" on public.hifz_sync;
create policy "hifz eigen rij toevoegen" on public.hifz_sync
  for insert to authenticated
  with check ((select auth.uid()) = user_id);

drop policy if exists "hifz eigen rij bijwerken" on public.hifz_sync;
create policy "hifz eigen rij bijwerken" on public.hifz_sync
  for update to authenticated
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);
