-- Web-widget: STAGING-розширення схеми (префікс botdev_).
-- Застосовується ПІСЛЯ schema-dev.sql у тому самому Supabase-проєкті.
-- Скрипт ідемпотентний. Не чіпає prod-таблиці bot_*.
--
-- Модель (детально див. schema-widget-prod.sql):
--   • botdev_partners — партнерські сайти.
--   • botdev_users розширюється колонками source ('tg'|'web') і partner_id.
--   • Поліморфний tg_id як PK: для web — "web:<uuid>", для TG — числовий рядок.

-- ========== botdev_partners ==========
create table if not exists botdev_partners (
  partner_id       text primary key,
  name             text        not null,
  nickname_prefix  text        not null,
  api_key_hash     text        not null,
  allowed_origins  text[]      not null default '{}',
  active           boolean     not null default true,
  created_at       timestamptz not null default now()
);
create index if not exists idx_botdev_partners_api_key_hash on botdev_partners(api_key_hash);

alter table botdev_partners enable row level security;

-- ========== botdev_users: web-розширення ==========
alter table botdev_users add column if not exists source     text not null default 'tg';
alter table botdev_users add column if not exists partner_id text;
alter table botdev_users drop constraint if exists botdev_users_source_check;
alter table botdev_users
  add  constraint botdev_users_source_check
  check (source in ('tg','web'));
alter table botdev_users drop constraint if exists botdev_users_partner_fk;
alter table botdev_users
  add  constraint botdev_users_partner_fk
  foreign key (partner_id) references botdev_partners(partner_id) on delete set null;
create index if not exists idx_botdev_users_source_partner on botdev_users(source, partner_id);

-- ========== customization: тема / колір кнопки / текст кнопки ==========
-- jsonb-обʼєкт. Ключі: theme ('light'|'dark'), buttonColor ('purple'|'blue'|...),
-- buttonText (рядок). Дефолти живуть у віджеті — null означає «використати дефолт».
alter table botdev_partners add column if not exists customization jsonb not null default '{}'::jsonb;

-- ========== botdev_link_codes ==========
-- Одноразові коди для прив'язки web-юзера до TG-акаунту через /start link_<code>.
-- Створюється з widget /link/start, споживається в TG-боті обробником /start.
create table if not exists botdev_link_codes (
  code             text primary key,
  web_tg_id        text        not null,
  created_at       timestamptz not null default now(),
  expires_at       timestamptz not null,
  used_at          timestamptz,
  telegram_tg_id   text
);
create index if not exists idx_botdev_link_codes_web on botdev_link_codes(web_tg_id);
alter table botdev_link_codes enable row level security;

-- botdev_merge_users — у кінці schema-dev.sql (переносить і місячні бали, і ШІ-перевірку).

-- ========== Denormalized partner_id у submissions / case_confirmations ==========
-- Атрибуція партнера зберігається навіть після того, як юзер злив свій web-акаунт
-- з TG (merge_users). Кожен запис тримає partner_id юзера на момент дії — не міняється.
alter table botdev_submissions        add column if not exists partner_id text;
alter table botdev_case_confirmations add column if not exists partner_id text;
create index if not exists idx_botdev_submissions_partner        on botdev_submissions(partner_id) where partner_id is not null;
create index if not exists idx_botdev_case_confirmations_partner on botdev_case_confirmations(partner_id) where partner_id is not null;

-- Backfill для існуючих рядків: беремо partner_id з юзера. Для web-юзерів, які ще не
-- злинкувались. Після злинкування backfill вже не дотягне (юзер видалений), тож запускати
-- ОДИН РАЗ ПІСЛЯ застосування міграції.
update botdev_submissions s
   set partner_id = u.partner_id
  from botdev_users u
 where s.tg_id = u.tg_id
   and u.source = 'web'
   and u.partner_id is not null
   and s.partner_id is null;

update botdev_case_confirmations c
   set partner_id = u.partner_id
  from botdev_users u
 where c.tg_id = u.tg_id
   and u.source = 'web'
   and u.partner_id is not null
   and c.partner_id is null;

-- ========== botdev_partner_stats(from, to) ==========
-- Скільки справ юзери кожного партнера обробили за період [p_from, p_to].
-- Рахуємо submissions (parallel) + case_confirmations (collab create/edit/confirm).
-- Один рядок на партнера, навіть якщо нуль активності.
create or replace function botdev_partner_stats(p_from timestamptz, p_to timestamptz)
returns table(partner_id text, submissions bigint, confirmations bigint)
language sql security definer as $$
  with subs as (
    select s.partner_id, count(*)::bigint as c
    from botdev_submissions s
    where s.partner_id is not null
      and s.submitted_at >= p_from and s.submitted_at < p_to
    group by s.partner_id
  ),
  cons as (
    select c.partner_id, count(*)::bigint as c
    from botdev_case_confirmations c
    where c.partner_id is not null
      and c.at >= p_from and c.at < p_to
    group by c.partner_id
  )
  select p.partner_id,
         coalesce(subs.c, 0)::bigint as submissions,
         coalesce(cons.c, 0)::bigint as confirmations
  from botdev_partners p
  left join subs on subs.partner_id = p.partner_id
  left join cons on cons.partner_id = p.partner_id
  order by (coalesce(subs.c, 0) + coalesce(cons.c, 0)) desc;
$$;
revoke all on function botdev_partner_stats(timestamptz, timestamptz) from public, anon, authenticated;
