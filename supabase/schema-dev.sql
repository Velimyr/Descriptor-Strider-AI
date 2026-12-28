-- Telegram-бот: STAGING-схема (префікс botdev_) для Supabase.
-- Запускається в тому ж проєкті, що й prod schema.sql. Не чіпає таблиці bot_*.
-- Скрипт ідемпотентний.

create table if not exists botdev_users (
  tg_id                    text primary key,
  display_name             text        not null default '',
  total_points             numeric     not null default 0,
  last_dispatched_case_id  text        not null default '',
  last_dispatched_at       timestamptz,
  consecutive_misses       int         not null default 0,
  status                   text        not null default 'active' check (status in ('active','paused')),
  pending_action           text        not null default '',
  created_at               timestamptz not null default now()
);
alter table botdev_users add column if not exists pending_action text not null default '';
-- Час показу онбординг-підказки «З чого складається опис».
alter table botdev_users add column if not exists intro_shown_at timestamptz;
-- Час "засіву" бейджів (див. коментар у schema.sql). NULL = тиха видача на першій перевірці.
alter table botdev_users add column if not exists badges_seeded_at timestamptz;
-- Бан користувача ("Перевірка доброчесності") — див. коментар у schema.sql.
alter table botdev_users add column if not exists banned     boolean     not null default false;
alter table botdev_users add column if not exists ban_reason text;
alter table botdev_users add column if not exists banned_at  timestamptz;
alter table botdev_users add column if not exists banned_by  text;

-- BYOK: зашифрований JSON-масив Gemini API ключів користувача — див. коментар у schema.sql.
alter table botdev_users add column if not exists gemini_keys_enc text;

-- Які справи надсилати: all | recognition | verification — див. коментар у schema.sql.
alter table botdev_users add column if not exists case_filter text not null default 'all';

-- Модель Gemini для AI-розпізнавання: 'flash-lite' (дефолт) | 'flash' — див. schema.sql.
alter table botdev_users add column if not exists gemini_model text not null default 'flash-lite';

-- Складні справи — див. schema.sql.
alter table botdev_users add column if not exists send_hard_cases        boolean not null default false;
alter table botdev_users add column if not exists cases_since_hard_offer integer not null default 0;

-- Картки ШІ-перевірки без таблиці: для старих версій Telegram, що не показують rich-повідомлень.
alter table botdev_users add column if not exists plain_cards boolean not null default false;

-- Де людина перевіряє справи: 'bot' — картки в чаті, 'site' — міні-сайт у Telegram.
-- '' — ще не вибирала, 'asked' — розсилка вже пропонувала вибрати (картки поки в чаті).
alter table botdev_users add column if not exists check_place text not null default '';

create table if not exists botdev_integrity_reviews (
  case_id          text        not null,
  first_tg_id      text        not null,
  second_tg_id     text        not null,
  action           text        not null check (action in ('penalized','dismissed')),
  penalized_tg_id  text,
  at               timestamptz not null default now(),
  primary key (case_id, first_tg_id, second_tg_id)
);
create index if not exists idx_botdev_integrity_reviews_case on botdev_integrity_reviews(case_id);

create table if not exists botdev_cases (
  case_id            text primary key,
  tg_file_id         text        not null,
  tg_chat_id         text        not null,
  tg_message_id      text        not null,
  source_pdf         text        not null default '',
  page               text        not null default '',
  bbox               text        not null default '',
  archive            text        not null default '',
  fund               text        not null default '',
  opys               text        not null default '',
  sprava             text        not null default '',
  submissions_count  int         not null default 0,
  status             text        not null default 'open' check (status in ('open','done')),
  created_at         timestamptz not null default now()
);
alter table botdev_cases add column if not exists archive text not null default '';
alter table botdev_cases add column if not exists fund    text not null default '';
alter table botdev_cases add column if not exists opys    text not null default '';
alter table botdev_cases add column if not exists sprava  text not null default '';
create index if not exists idx_botdev_cases_status on botdev_cases(status);
create index if not exists idx_botdev_cases_count  on botdev_cases(submissions_count);

-- Collaborative-режим: нові поля для справи.
-- mode = 'parallel' (як зараз, кожен юзер пише власний варіант) | 'collaborative' (один спільний варіант)
alter table botdev_cases add column if not exists mode                 text        not null default 'parallel';
alter table botdev_cases add column if not exists current_answers      jsonb       not null default '[]'::jsonb;
alter table botdev_cases add column if not exists current_author_tg_id text        not null default '';
alter table botdev_cases add column if not exists confirmations_count  int         not null default 0;
-- Блокування при видачі справи юзеру (collab-режим). locked_until null = вільна.
alter table botdev_cases add column if not exists locked_by_tg_id      text        not null default '';
alter table botdev_cases add column if not exists locked_until         timestamptz;
-- updated_at: фіксується при collab-подіях (create/edit/confirm), щоб коректно сортувати експорт.
alter table botdev_cases add column if not exists updated_at           timestamptz not null default now();

-- Per-опис оверрайди (NULL = глобальний дефолт) — дзеркало bot_cases у schema.sql.
alter table botdev_cases add column if not exists target_submissions  integer;
alter table botdev_cases add column if not exists points_recognition  numeric;
alter table botdev_cases add column if not exists points_verification numeric;
-- Складність опису: 'normal' (деф.) | 'hard' — див. schema.sql.
alter table botdev_cases add column if not exists difficulty text not null default 'normal';
alter table botdev_cases drop constraint if exists botdev_cases_mode_check;
alter table botdev_cases
  add  constraint botdev_cases_mode_check
  check (mode in ('parallel','collaborative'));
create index if not exists idx_botdev_cases_mode on botdev_cases(mode);
create index if not exists idx_botdev_cases_lock on botdev_cases(locked_until);

-- Аудит-таблиця для collab-режиму. UNIQUE (case_id, tg_id) гарантує:
-- один юзер = одна дія на справу (create XOR edit XOR confirm).
create table if not exists botdev_case_confirmations (
  case_id text        not null,
  tg_id   text        not null,
  kind    text        not null check (kind in ('create','edit','confirm')),
  at      timestamptz not null default now(),
  primary key (case_id, tg_id)
);
create index if not exists idx_botdev_confirms_case on botdev_case_confirmations(case_id);
create index if not exists idx_botdev_confirms_user_at on botdev_case_confirmations(tg_id, at desc);

-- Снапшот відповідей користувача в момент події (create/edit/confirm).
-- Потрібен для перевірки доброчесності у collab-режимі: без нього старі
-- відповіді губляться, бо botdev_cases.current_answers перезаписується при edit.
alter table botdev_case_confirmations add column if not exists answers jsonb not null default '[]'::jsonb;

-- Непідтверджені бали (крок 3) — див. коментар у schema.sql.
alter table botdev_case_confirmations add column if not exists points        numeric;
alter table botdev_case_confirmations add column if not exists points_status text;
alter table botdev_case_confirmations add column if not exists settled_at    timestamptz;
alter table botdev_case_confirmations add column if not exists final_answers jsonb;
create index if not exists idx_botdev_confirms_pending on botdev_case_confirmations(tg_id, points_status, settled_at desc);

create table if not exists botdev_sessions (
  tg_id         text primary key references botdev_users(tg_id) on delete cascade,
  case_id       text        not null,
  answers_json  text        not null default '[]',
  current_q     int         not null default 0,
  started_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  state         text        not null default 'asking' check (state in ('asking','confirming','editing'))
);

alter table botdev_sessions drop constraint if exists botdev_sessions_state_check;
alter table botdev_sessions
  add  constraint botdev_sessions_state_check
  check (state in ('asking','confirming','editing','previewing','submitting'));

-- Дзеркало bot_sessions.mode у schema.sql.
alter table botdev_sessions add column if not exists mode text not null default 'parallel';

create table if not exists botdev_submissions (
  id            bigserial primary key,
  case_id       text        not null,
  tg_id         text        not null,
  display_name  text        not null default '',
  submitted_at  timestamptz not null default now(),
  answers       jsonb       not null default '[]'::jsonb,
  source_link   text        not null default '',
  archive       text        not null default '',
  fund          text        not null default '',
  opys          text        not null default '',
  sprava        text        not null default '',
  source_pdf    text        not null default '',
  page          text        not null default ''
);
create index if not exists idx_botdev_subs_case on botdev_submissions(case_id);
create index if not exists idx_botdev_subs_user on botdev_submissions(tg_id);
alter table botdev_submissions add column if not exists archive    text not null default '';
alter table botdev_submissions add column if not exists fund       text not null default '';
alter table botdev_submissions add column if not exists opys       text not null default '';
alter table botdev_submissions add column if not exists sprava     text not null default '';
alter table botdev_submissions add column if not exists source_pdf text not null default '';
alter table botdev_submissions add column if not exists page       text not null default '';

create table if not exists botdev_daily_scores (
  tg_id      text not null,
  date_kyiv  date not null,
  count      int  not null default 0,
  primary key (tg_id, date_kyiv)
);

-- Місячний рейтинг (staging).
create table if not exists botdev_monthly_points (
  month        text    not null,
  tg_id        text    not null,
  points       numeric not null default 0,
  display_name text    not null default '',
  primary key (month, tg_id)
);
create index if not exists idx_botdev_monthly_points on botdev_monthly_points(month, points desc);

create table if not exists botdev_dispatch_log (
  id       bigserial primary key,
  tg_id    text        not null,
  case_id  text        not null,
  sent_at  timestamptz not null default now()
);
create index if not exists idx_botdev_dispatch_user on botdev_dispatch_log(tg_id);

-- Отримані бейджі (досягнення). PK (tg_id, badge_id) → «один раз і назавжди».
create table if not exists botdev_user_badges (
  tg_id      text        not null,
  badge_id   text        not null,
  earned_at  timestamptz not null default now(),
  primary key (tg_id, badge_id)
);
create index if not exists idx_botdev_user_badges_user on botdev_user_badges(tg_id);

-- ===== Описовий пазл (гра «слово дня») — staging =====
create table if not exists botdev_puzzles (
  date_kyiv   date primary key,
  sentence    text        not null default '',
  given_words jsonb       not null default '[]'::jsonb,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
alter table botdev_puzzles add column if not exists given_words jsonb not null default '[]'::jsonb;

create table if not exists botdev_puzzle_progress (
  date_kyiv    date        not null,
  tg_id        text        not null,
  word         text        not null,
  status       text        not null default 'unconfirmed' check (status in ('unconfirmed','confirmed')),
  case_id      text        not null default '',
  collected_at timestamptz not null default now(),
  confirmed_at timestamptz,
  primary key (date_kyiv, tg_id, word)
);
create index if not exists idx_botdev_puzzle_progress_day  on botdev_puzzle_progress(date_kyiv);
create index if not exists idx_botdev_puzzle_progress_case on botdev_puzzle_progress(case_id);

create table if not exists botdev_puzzle_winners (
  date_kyiv  date        not null,
  place      int         not null check (place between 1 and 3),
  tg_id      text        not null,
  points     int         not null default 0,
  awarded_at timestamptz not null default now(),
  primary key (date_kyiv, place),
  unique (date_kyiv, tg_id)
);

alter table botdev_puzzles         enable row level security;
alter table botdev_puzzle_progress enable row level security;
alter table botdev_puzzle_winners  enable row level security;

create or replace function botdev_award_puzzle_winner(p_date date, p_tg_id text)
returns table(place int, points int) language plpgsql security definer as $$
declare
  v_count  int;
  v_place  int;
  v_points int;
begin
  perform pg_advisory_xact_lock(hashtext('botdev_puzzle:' || p_date::text));
  if exists (select 1 from botdev_puzzle_winners w where w.date_kyiv = p_date and w.tg_id = p_tg_id) then
    return;
  end if;
  select count(*) into v_count from botdev_puzzle_winners w where w.date_kyiv = p_date;
  if v_count >= 3 then
    return;
  end if;
  v_place  := v_count + 1;
  v_points := case v_place when 1 then 1000 when 2 then 500 when 3 then 300 else 0 end;
  insert into botdev_puzzle_winners(date_kyiv, place, tg_id, points)
    values (p_date, v_place, p_tg_id, v_points);
  return query select v_place, v_points;
end $$;
revoke all on function botdev_award_puzzle_winner(date, text) from public, anon, authenticated;

create table if not exists botdev_skipped (
  tg_id      text        not null,
  case_id    text        not null,
  skipped_at timestamptz not null default now(),
  primary key (tg_id, case_id)
);
create index if not exists idx_botdev_skipped_user on botdev_skipped(tg_id);

create table if not exists botdev_meta (
  key   text primary key,
  value text not null default ''
);

create or replace function botdev_inc_daily(p_tg_id text, p_date date)
returns int language plpgsql security definer as $$
declare new_count int;
begin
  insert into botdev_daily_scores (tg_id, date_kyiv, count)
  values (p_tg_id, p_date, 1)
  on conflict (tg_id, date_kyiv) do update set count = botdev_daily_scores.count + 1
  returning count into new_count;
  return new_count;
end $$;

-- RLS: ті самі правила, що  й на  проді — service_role обходить, інші ролі не мають доступу.
alter table botdev_users        enable row level security;
alter table botdev_cases        enable row level security;
alter table botdev_sessions     enable row level security;
alter table botdev_submissions  enable row level security;
alter table botdev_daily_scores enable row level security;
alter table botdev_dispatch_log enable row level security;
alter table botdev_skipped      enable row level security;
alter table botdev_meta         enable row level security;
alter table botdev_case_confirmations enable row level security;
alter table botdev_integrity_reviews  enable row level security;
alter table botdev_user_badges        enable row level security;
alter table botdev_monthly_points     enable row level security;

revoke all on function botdev_inc_daily(text, date) from public, anon, authenticated;

create or replace function botdev_inc_monthly(p_month text, p_tg_id text, p_delta numeric, p_name text)
returns numeric language plpgsql security definer as $$
declare v numeric;
begin
  insert into botdev_monthly_points (month, tg_id, points, display_name)
  values (p_month, p_tg_id, p_delta, coalesce(p_name, ''))
  on conflict (month, tg_id) do update
    set points = botdev_monthly_points.points + p_delta,
        display_name = excluded.display_name
  returning points into v;
  return v;
end $$;
revoke all on function botdev_inc_monthly(text, text, numeric, text) from public, anon, authenticated;

create or replace function botdev_monthly_months()
returns table (month text) language sql security definer as $$
  select distinct month from botdev_monthly_points order by month desc;
$$;
revoke all on function botdev_monthly_months() from public, anon, authenticated;

-- botdev_description_progress — у розділі «ШІ-ПЕРЕВІРКА» в кінці файлу (рахує і видалені описи).

-- botdev_fund_eta_stats_v2 — у розділі «ШІ-ПЕРЕВІРКА» в кінці файлу (рахує і видалені описи).

-- botdev_candidate_cases — у розділі «ШІ-ПЕРЕВІРКА» в кінці файлу (зважає на ввімкнення опису).

-- botdev_candidate_cases_v2 — у розділі «ШІ-ПЕРЕВІРКА» в кінці файлу (зважає на ввімкнення опису).

-- =====================================================================
-- ВЕБ-ПЕРЕВІРКА справ (staging, префікс botdev_). Дзеркало verif-секції з schema.sql.
-- =====================================================================

create table if not exists botdev_verif_cases (
  case_id              text primary key,
  tg_file_id           text        not null default '',
  tg_chat_id           text        not null default '',
  tg_message_id        text        not null default '',
  source_pdf           text        not null default '',
  page                 text        not null default '',
  bbox                 text        not null default '',
  archive              text        not null default '',
  fund                 text        not null default '',
  opys                 text        not null default '',
  sprava               text        not null default '',
  questions            jsonb       not null default '[]'::jsonb,
  ai_answers           jsonb       not null default '[]'::jsonb,
  current_answers      jsonb       not null default '[]'::jsonb,
  confirmations_count  int         not null default 0,
  status               text        not null default 'open' check (status in ('open','done')),
  locked_by            text        not null default '',
  locked_until         timestamptz,
  created_at           timestamptz not null default now(),
  updated_at           timestamptz not null default now()
);
create index if not exists idx_dev_verif_cases_status on botdev_verif_cases(status);
create index if not exists idx_dev_verif_cases_lock   on botdev_verif_cases(locked_until);
create index if not exists idx_dev_verif_cases_desc   on botdev_verif_cases(archive, fund, opys);

-- Per-опис оверрайди (NULL = глобальний дефолт) — дзеркало bot_verif_cases у schema.sql.
alter table botdev_verif_cases add column if not exists verif_threshold integer;
alter table botdev_verif_cases add column if not exists points_base numeric;

create table if not exists botdev_verif_confirmations (
  case_id         text        not null,
  verifier_id     text        not null,
  kind            text        not null check (kind in ('confirm','edit')),
  answers         jsonb       not null default '[]'::jsonb,
  corrected_words int         not null default 0,
  at              timestamptz not null default now(),
  primary key (case_id, verifier_id)
);
create index if not exists idx_dev_verif_confirms_case on botdev_verif_confirmations(case_id);
create index if not exists idx_dev_verif_confirms_user on botdev_verif_confirmations(verifier_id);

create table if not exists botdev_verif_skips (
  case_id     text        not null,
  verifier_id text        not null,
  at          timestamptz not null default now(),
  primary key (case_id, verifier_id)
);
create index if not exists idx_dev_verif_skips_user on botdev_verif_skips(verifier_id);

alter table botdev_submissions add column if not exists source text not null default 'telegram';
create index if not exists idx_dev_subs_source on botdev_submissions(source);

alter table botdev_verif_cases         enable row level security;
alter table botdev_verif_confirmations enable row level security;
alter table botdev_verif_skips         enable row level security;

create or replace function botdev_inc_total_points(p_tg_id text, p_delta numeric)
returns numeric language plpgsql security definer as $$
declare v numeric;
begin
  update botdev_users set total_points = total_points + p_delta
   where tg_id = p_tg_id
   returning total_points into v;
  return v;
end $$;
revoke all on function botdev_inc_total_points(text, numeric) from public, anon, authenticated;

create or replace function botdev_verif_candidate_cases(p_verifier_id text)
returns setof botdev_verif_cases language sql security definer as $$
  select c.* from botdev_verif_cases c
  where c.status = 'open'
    and not exists (select 1 from botdev_verif_confirmations cc where cc.case_id = c.case_id and cc.verifier_id = p_verifier_id)
    and not exists (select 1 from botdev_verif_skips sk where sk.case_id = c.case_id and sk.verifier_id = p_verifier_id)
    and (c.locked_until is null or c.locked_until < now() or c.locked_by = p_verifier_id)
  order by c.created_at, c.case_id;
$$;
revoke all on function botdev_verif_candidate_cases(text) from public, anon, authenticated;

create or replace function botdev_verif_lock(p_case_id text, p_verifier_id text, p_minutes int)
returns boolean language plpgsql security definer as $$
declare ok boolean;
begin
  update botdev_verif_cases
     set locked_by = p_verifier_id,
         locked_until = now() + (p_minutes || ' minutes')::interval,
         updated_at = now()
   where case_id = p_case_id
     and status = 'open'
     and (locked_until is null or locked_until < now() or locked_by = p_verifier_id)
   returning true into ok;
  return coalesce(ok, false);
end $$;
revoke all on function botdev_verif_lock(text, text, int) from public, anon, authenticated;

create or replace function botdev_verif_record(
  p_case_id       text,
  p_verifier_id   text,
  p_kind          text,
  p_answers       jsonb,
  p_corrected     int,
  p_threshold     int
) returns table (new_count int, new_status text) language plpgsql security definer as $$
declare v_count int; v_status text;
begin
  perform pg_advisory_xact_lock(hashtext('verifdev:' || p_case_id));
  insert into botdev_verif_confirmations(case_id, verifier_id, kind, answers, corrected_words)
    values (p_case_id, p_verifier_id, p_kind, coalesce(p_answers, '[]'::jsonb), greatest(coalesce(p_corrected, 0), 0))
    on conflict (case_id, verifier_id) do nothing;
  if p_kind = 'edit' then
    update botdev_verif_cases
       set current_answers = coalesce(p_answers, '[]'::jsonb), updated_at = now()
     where case_id = p_case_id;
  end if;
  select count(distinct verifier_id) into v_count from botdev_verif_confirmations where case_id = p_case_id;
  update botdev_verif_cases
     set confirmations_count = v_count,
         status = case when v_count >= p_threshold then 'done' else status end,
         locked_by = '', locked_until = null,
         updated_at = now()
   where case_id = p_case_id
   returning status into v_status;
  return query select v_count, v_status;
end $$;
revoke all on function botdev_verif_record(text, text, text, jsonb, int, int) from public, anon, authenticated;

create table if not exists botdev_verif_login_codes (
  code        text primary key,
  tg_id       text        not null default '',
  created_at  timestamptz not null default now(),
  expires_at  timestamptz not null,
  used_at     timestamptz
);
create index if not exists idx_dev_verif_login_codes_exp on botdev_verif_login_codes(expires_at);
alter table botdev_verif_login_codes enable row level security;

-- =====================================================================
-- LEADERBOARD RPC — STAGING (префікс botdev_). Дзеркало секції зі schema.sql.
-- =====================================================================
create index if not exists idx_botdev_users_total_points_desc
  on botdev_users (total_points desc, tg_id);

create or replace function botdev_leaderboard_top(p_limit int)
returns table (tg_id text, display_name text, total_points numeric)
language sql security definer as $$
  select tg_id, display_name, total_points
  from botdev_users
  order by total_points desc, tg_id
  limit greatest(p_limit, 0);
$$;
revoke all on function botdev_leaderboard_top(int) from public, anon, authenticated;

create or replace function botdev_user_rank(p_tg_id text)
returns table (rank int, total_users int, total_points numeric)
language sql security definer as $$
  with ranked as (
    select tg_id, total_points,
           rank() over (order by total_points desc, tg_id) as r
    from botdev_users
  ),
  agg as (
    select count(*)::int as cnt from botdev_users
  )
  select
    coalesce((select r::int from ranked where tg_id = p_tg_id),
             (select cnt from agg)) as rank,
    (select cnt from agg) as total_users,
    coalesce((select total_points from ranked where tg_id = p_tg_id), 0) as total_points;
$$;
revoke all on function botdev_user_rank(text) from public, anon, authenticated;

create or replace function botdev_user_status_counts()
returns table (total int, active int, paused int) language sql security definer as $$
  select
    count(*)::int as total,
    count(*) filter (where status = 'active')::int as active,
    count(*) filter (where status <> 'active')::int as paused
  from botdev_users;
$$;
revoke all on function botdev_user_status_counts() from public, anon, authenticated;

-- ============================================================================
-- Адмін-розсилки (broadcast) — STAGING (префікс botdev_). Дзеркало секції зі
-- schema.sql. Деталі — у коментарях прод-версії.
-- ============================================================================

create table if not exists botdev_broadcasts (
  id            bigserial primary key,
  title         text        not null default '',
  body          text        not null,
  buttons       jsonb       not null default '[]'::jsonb,
  crit_from     timestamptz,
  crit_to       timestamptz,
  crit_max      int,
  status        text        not null default 'queued' check (status in ('queued','sending','done','canceled')),
  total_count   int         not null default 0,
  sent_count    int         not null default 0,
  failed_count  int         not null default 0,
  clicked_count int         not null default 0,
  created_by    text        not null default '',
  created_at    timestamptz not null default now(),
  started_at    timestamptz,
  finished_at   timestamptz
);
create index if not exists idx_botdev_broadcasts_status on botdev_broadcasts(status);

create table if not exists botdev_broadcast_recipients (
  broadcast_id   bigint      not null references botdev_broadcasts(id) on delete cascade,
  tg_id          text        not null,
  display_name   text        not null default '',
  status         text        not null default 'pending' check (status in ('pending','sending','sent','failed')),
  error          text,
  claimed_at     timestamptz,
  sent_at        timestamptz,
  clicked_action text,
  clicked_at     timestamptz,
  primary key (broadcast_id, tg_id)
);
create index if not exists idx_botdev_broadcast_recip_pending on botdev_broadcast_recipients(broadcast_id, status);

-- RLS без політик: anon/authenticated не мають доступу, бот ходить service_role.
alter table botdev_broadcasts           enable row level security;
alter table botdev_broadcast_recipients enable row level security;

create or replace function botdev_broadcast_recipients_select(
  p_from timestamptz, p_to timestamptz, p_max int
)
returns table (tg_id text, display_name text)
language sql security definer as $$
  with subs as (
    select tg_id, count(*) as c
    from botdev_submissions
    where submitted_at >= p_from and submitted_at < p_to
    group by tg_id
  ),
  confs as (
    select tg_id, count(*) as c
    from botdev_case_confirmations
    where at >= p_from and at < p_to
    group by tg_id
  ),
  totals as (
    select u.tg_id, u.display_name,
           -- Денний лічильник переживає видалення описів, тож беремо більше з двох.
           greatest(
             coalesce(s.c, 0) + coalesce(cf.c, 0),
             (select coalesce(sum(ds.count), 0) from botdev_daily_scores ds
               where ds.tg_id = u.tg_id
                 and ds.date_kyiv >= (p_from at time zone 'Europe/Kyiv')::date
                 and ds.date_kyiv <  (p_to   at time zone 'Europe/Kyiv')::date)
           ) as recognized
    from botdev_users u
    left join subs  s  on s.tg_id  = u.tg_id
    left join confs cf on cf.tg_id = u.tg_id
    where coalesce(u.banned, false) = false
      and u.tg_id not like 'web:%'
  )
  select tg_id, display_name from totals where recognized < p_max;
$$;
revoke all on function botdev_broadcast_recipients_select(timestamptz, timestamptz, int) from public, anon, authenticated;

create or replace function botdev_broadcast_preview(
  p_from timestamptz, p_to timestamptz, p_max int
)
returns int language sql security definer as $$
  select count(*)::int from botdev_broadcast_recipients_select(p_from, p_to, p_max);
$$;
revoke all on function botdev_broadcast_preview(timestamptz, timestamptz, int) from public, anon, authenticated;

create or replace function botdev_broadcast_claim_batch(p_id bigint, p_limit int)
returns table (tg_id text, display_name text)
language plpgsql as $$
begin
  return query
  update botdev_broadcast_recipients r
  set status = 'sending', claimed_at = now()
  where (r.broadcast_id, r.tg_id) in (
    select br.broadcast_id, br.tg_id
    from botdev_broadcast_recipients br
    where br.broadcast_id = p_id and br.status = 'pending'
    order by br.tg_id
    limit greatest(p_limit, 0)
    for update skip locked
  )
  returning r.tg_id, r.display_name;
end;
$$;
revoke all on function botdev_broadcast_claim_batch(bigint, int) from public, anon, authenticated;

create or replace function botdev_broadcast_reap(p_id bigint, p_older_seconds int)
returns int language plpgsql as $$
declare n int;
begin
  update botdev_broadcast_recipients
  set status = 'pending', claimed_at = null
  where broadcast_id = p_id and status = 'sending'
    and claimed_at < now() - make_interval(secs => p_older_seconds);
  get diagnostics n = row_count;
  return n;
end;
$$;
revoke all on function botdev_broadcast_reap(bigint, int) from public, anon, authenticated;

create or replace function botdev_broadcast_inc(p_id bigint, p_sent int, p_failed int)
returns void language sql as $$
  update botdev_broadcasts
  set sent_count = sent_count + p_sent,
      failed_count = failed_count + p_failed
  where id = p_id;
$$;
revoke all on function botdev_broadcast_inc(bigint, int, int) from public, anon, authenticated;

create or replace function botdev_broadcast_click(p_id bigint, p_tg_id text, p_action text)
returns boolean language plpgsql as $$
declare n int;
begin
  update botdev_broadcast_recipients
  set clicked_action = p_action, clicked_at = now()
  where broadcast_id = p_id and tg_id = p_tg_id and clicked_at is null;
  get diagnostics n = row_count;
  if n > 0 then
    update botdev_broadcasts set clicked_count = clicked_count + 1 where id = p_id;
    return true;
  end if;
  return false;
end;
$$;
revoke all on function botdev_broadcast_click(bigint, text, text) from public, anon, authenticated;

-- ─────────────────────────────────────────────────────────────────────────────
-- Активність (агрегати). Аналог bot_today_activity / bot_daily_activity.
-- Замінюють пагіновані JS-скани, що під конкурентними вставками губили рядки
-- (.range() без ORDER BY) і занижували лічильник «оброблено сьогодні».

create index if not exists idx_dev_subs_submitted_at on botdev_submissions(submitted_at);
create index if not exists idx_dev_confirms_at        on botdev_case_confirmations(at);
create index if not exists idx_dev_verif_confirms_at  on botdev_verif_confirmations(at);

-- botdev_today_activity — у розділі «ШІ-ПЕРЕВІРКА» в кінці файлу (рахує і видалені описи).

-- botdev_daily_activity — у розділі «ШІ-ПЕРЕВІРКА» в кінці файлу (рахує і видалені описи).

-- ============================================================================
-- Ключові слова (дзеркало bot_*, дет. коментарі — у schema.sql).
-- ============================================================================

create table if not exists botdev_keyword_blocks (
  id         bigserial primary key,
  tg_id      text        not null references botdev_users(tg_id) on delete cascade,
  variants   jsonb       not null default '[]'::jsonb,
  created_at timestamptz not null default now()
);
create index if not exists idx_dev_keyword_blocks_user on botdev_keyword_blocks(tg_id, created_at);
alter table botdev_keyword_blocks enable row level security;

create table if not exists botdev_keyword_matches (
  case_id      text        not null,
  tg_id        text        not null,
  source       text        not null check (source in ('collab','verif','ai')),
  delivered    boolean     not null default false,
  matched_at   timestamptz not null default now(),
  delivered_at timestamptz,
  primary key (case_id, tg_id)
);
create index if not exists idx_dev_keyword_matches_pending on botdev_keyword_matches(tg_id) where delivered = false;
alter table botdev_keyword_matches drop constraint if exists botdev_keyword_matches_source_check;
alter table botdev_keyword_matches add  constraint botdev_keyword_matches_source_check
  check (source in ('collab','verif','ai'));
alter table botdev_keyword_matches enable row level security;

alter table botdev_cases       add column if not exists search_text text not null default '';
alter table botdev_verif_cases add column if not exists search_text text not null default '';
create extension if not exists pg_trgm;
create index if not exists idx_dev_cases_search_trgm       on botdev_cases       using gin (search_text gin_trgm_ops);
create index if not exists idx_dev_verif_cases_search_trgm on botdev_verif_cases using gin (search_text gin_trgm_ops);

-- botdev_keyword_backfill_scan — у розділі «ШІ-ПЕРЕВІРКА» в кінці файлу (шукає і в ШІ-справах).

create or replace function botdev_keyword_variant_status(p_month text)
returns table(tg_id text, variant text, active boolean)
language sql security definer as $$
  select b.tg_id, v.value,
         (b.rn <= floor(coalesce(mp.points, 0) / 100)) as active
  from (
    select id, tg_id, variants, created_at,
           row_number() over (partition by tg_id order by created_at) as rn
    from botdev_keyword_blocks
  ) b
  left join botdev_monthly_points mp on mp.month = p_month and mp.tg_id = b.tg_id
  cross join lateral jsonb_array_elements_text(b.variants) as v(value);
$$;
revoke all on function botdev_keyword_variant_status(text) from public, anon, authenticated;

-- ===== Вікторина (стрімова гра) =====
-- Ведучий керує зі сторінки /quiz (адмін-логін), учасники відповідають у боті.
-- Бали вікторини — ОКРЕМІ від балів застосунку (bot_users.total_points не чіпаємо).

-- Стан поточної сесії. Рівно один рядок (id = 1). Окрема таблиця, а не bot_meta,
-- бо getMeta кешує значення на 60 с — для секундного таймера це неприйнятно.
create table if not exists botdev_quiz_state (
  id          int         primary key default 1 check (id = 1),
  session_id  text        not null default '',
  status      text        not null default 'idle' check (status in ('idle', 'running', 'finished')),
  q_index     int         not null default 0,
  started_at  timestamptz,
  ends_at     timestamptz,
  updated_at  timestamptz not null default now()
);
insert into botdev_quiz_state (id) values (1) on conflict (id) do nothing;

-- Усі відповіді всіх учасників (і правильні, і ні) — стрічка на сторінці стріму.
create table if not exists botdev_quiz_answers (
  id           bigserial   primary key,
  session_id   text        not null,
  q_index      int         not null,
  tg_id        text        not null,
  display_name text        not null default '',
  answer       text        not null default '',
  is_correct   boolean     not null default false,
  is_winner    boolean     not null default false,
  created_at   timestamptz not null default now()
);
create index if not exists idx_dev_quiz_answers_feed on botdev_quiz_answers(session_id, id);
-- Страховка від гонки: максимум один переможець на питання сесії.
create unique index if not exists uq_dev_quiz_winner on botdev_quiz_answers(session_id, q_index) where is_winner;

-- Накопичувальні бали вікторини (за весь час, поки не обнулити з адмінки).
create table if not exists botdev_quiz_scores (
  tg_id        text primary key,
  display_name text        not null default '',
  points       int         not null default 0,
  wins         int         not null default 0,
  updated_at   timestamptz not null default now()
);
create index if not exists idx_dev_quiz_scores_points on botdev_quiz_scores(points desc);

alter table botdev_quiz_state   enable row level security;
alter table botdev_quiz_answers enable row level security;
alter table botdev_quiz_scores  enable row level security;

-- Атомарний прийом відповіді: пише рядок у стрічку і, якщо відповідь правильна
-- й переможця цього питання ще немає, робить її переможною + нараховує бали.
-- Advisory-lock на (сесія, питання) серіалізує одночасні виклики.
create or replace function botdev_quiz_answer(
  p_session text,
  p_q_index int,
  p_tg_id   text,
  p_name    text,
  p_answer  text,
  p_correct boolean,
  p_points  int
) returns table(won boolean, total int)
language plpgsql security definer as $$
declare
  v_id     bigint;
  v_won    boolean := false;
  v_total  int;
begin
  insert into botdev_quiz_answers(session_id, q_index, tg_id, display_name, answer, is_correct)
    values (p_session, p_q_index, p_tg_id, p_name, p_answer, p_correct)
    returning id into v_id;

  if p_correct then
    perform pg_advisory_xact_lock(hashtext('botdev_quiz:' || p_session || ':' || p_q_index));
    if not exists (
      select 1 from botdev_quiz_answers a
       where a.session_id = p_session and a.q_index = p_q_index and a.is_winner
    ) then
      update botdev_quiz_answers set is_winner = true where id = v_id;
      insert into botdev_quiz_scores(tg_id, display_name, points, wins, updated_at)
        values (p_tg_id, p_name, p_points, 1, now())
        on conflict (tg_id) do update
          set points       = botdev_quiz_scores.points + p_points,
              wins         = botdev_quiz_scores.wins + 1,
              display_name = excluded.display_name,
              updated_at   = now();
      v_won := true;
    end if;
  end if;

  select s.points into v_total from botdev_quiz_scores s where s.tg_id = p_tg_id;
  return query select v_won, coalesce(v_total, 0);
end $$;
revoke all on function botdev_quiz_answer(text, int, text, text, text, boolean, int) from public, anon, authenticated;

-- ===== Архівний стендап (стрімова гра) =====
-- Друга вкладка сторінки /quiz. Ведучий показує питання, учасники хвилину
-- вигадують смішну відповідь і «записуються» в боті; ведучий по черзі викликає
-- їх на сцену, глядачі лайкають у боті. Найбільше лайків у раунді → +5 балів.
-- Бали СПІЛЬНІ з вікториною — та сама таблиця botdev_quiz_scores.

create table if not exists botdev_standup_state (
  id              int         primary key default 1 check (id = 1),
  session_id      text        not null default '',
  status          text        not null default 'idle' check (status in ('idle', 'running', 'finished')),
  q_index         int         not null default 0,
  -- thinking — хвилина на вигадування + запис; performing — хтось на сцені,
  -- голосування відкрите; results — раунд/стендап завершено.
  phase           text        not null default 'thinking' check (phase in ('thinking', 'performing', 'results')),
  performer_tg_id text        not null default '',
  ends_at         timestamptz,
  updated_at      timestamptz not null default now()
);
insert into botdev_standup_state (id) values (1) on conflict (id) do nothing;

-- Запис на виступ. Своя черга на кожне питання (нове питання — новий запис).
-- display_name/has_photo денормалізовані, щоб сторінка малювала картки без join.
create table if not exists botdev_standup_signups (
  session_id   text        not null,
  q_index      int         not null,
  tg_id        text        not null,
  display_name text        not null default '',
  has_photo    boolean     not null default false,
  performed    boolean     not null default false,
  created_at   timestamptz not null default now(),
  performed_at timestamptz,
  primary key (session_id, q_index, tg_id)
);
create index if not exists idx_dev_standup_signups_round on botdev_standup_signups(session_id, q_index, created_at);

-- Лайки. PK = один лайк від глядача конкретному виступаючому в конкретному раунді.
create table if not exists botdev_standup_votes (
  session_id      text        not null,
  q_index         int         not null,
  performer_tg_id text        not null,
  voter_tg_id     text        not null,
  created_at      timestamptz not null default now(),
  primary key (session_id, q_index, performer_tg_id, voter_tg_id)
);
create index if not exists idx_dev_standup_votes_round on botdev_standup_votes(session_id, q_index);

-- Підсумок раунду. Наявність рядка = бали вже нараховано (захист від подвійного
-- нарахування, якщо ведучий двічі тицьне «Наступне питання»).
create table if not exists botdev_standup_rounds (
  session_id text        not null,
  q_index    int         not null,
  winners    jsonb       not null default '[]',
  awarded_at timestamptz not null default now(),
  primary key (session_id, q_index)
);

alter table botdev_standup_state   enable row level security;
alter table botdev_standup_signups enable row level security;
alter table botdev_standup_votes   enable row level security;
alter table botdev_standup_rounds  enable row level security;

-- Нарахування за раунд: усі, хто набрав максимум лайків, отримують p_points у
-- спільний рейтинг (botdev_quiz_scores). Ідемпотентно: повторний виклик повертає
-- збережених переможців і нічого не нараховує.
-- Дроп перед створенням: create or replace не вміє міняти імена OUT-колонок,
-- а вони змінилися (tg_id → w_tg_id). Для чистої установки — no-op.
drop function if exists botdev_standup_award_round(text, int, int);
create or replace function botdev_standup_award_round(p_session text, p_q_index int, p_points int)
-- OUT-параметри навмисно з префіксом w_: без нього ім'я tg_id стає змінною
-- plpgsql і ламає `on conflict (tg_id)` помилкою "column reference is ambiguous".
returns table(w_tg_id text, w_name text, w_likes int)
language plpgsql security definer as $$
declare
  v_max     int;
  v_winners jsonb;
begin
  perform pg_advisory_xact_lock(hashtext('botdev_standup:' || p_session || ':' || p_q_index));

  select r.winners into v_winners
    from botdev_standup_rounds r
   where r.session_id = p_session and r.q_index = p_q_index;

  if v_winners is null then
    select max(c.cnt) into v_max from (
      select count(*)::int as cnt
        from botdev_standup_votes v
       where v.session_id = p_session and v.q_index = p_q_index
       group by v.performer_tg_id
    ) c;

    if v_max is null or v_max = 0 then
      v_winners := '[]'::jsonb;
    else
      select coalesce(jsonb_agg(jsonb_build_object(
               'tg_id', t.performer_tg_id,
               'display_name', coalesce(s.display_name, ''),
               'likes', t.cnt)), '[]'::jsonb)
        into v_winners
      from (
        select v.performer_tg_id, count(*)::int as cnt
          from botdev_standup_votes v
         where v.session_id = p_session and v.q_index = p_q_index
         group by v.performer_tg_id
      ) t
      left join botdev_standup_signups s
        on s.session_id = p_session and s.q_index = p_q_index and s.tg_id = t.performer_tg_id
      where t.cnt = v_max;

      insert into botdev_quiz_scores(tg_id, display_name, points, wins, updated_at)
      select w.tg_id, w.display_name, p_points, 1, now()
        from jsonb_to_recordset(v_winners) as w(tg_id text, display_name text, likes int)
      on conflict (tg_id) do update
        set points       = botdev_quiz_scores.points + p_points,
            wins         = botdev_quiz_scores.wins + 1,
            display_name = coalesce(nullif(excluded.display_name, ''), botdev_quiz_scores.display_name),
            updated_at   = now();
    end if;

    insert into botdev_standup_rounds(session_id, q_index, winners)
      values (p_session, p_q_index, v_winners)
      on conflict (session_id, q_index) do nothing;
  end if;

  return query select w.tg_id, w.display_name, w.likes
    from jsonb_to_recordset(v_winners) as w(tg_id text, display_name text, likes int);
end $$;
revoke all on function botdev_standup_award_round(text, int, int) from public, anon, authenticated;

-- ============================================================================
-- МОДЕРАТОРИ АДМІНКИ (botdev_admins)
-- ============================================================================
-- Раніше адмінка мала один спільний акаунт з env (TELEGRAM_ADMIN_LOGIN/PASSWORD),
-- і в обмін на нього видавався TELEGRAM_CRON_SECRET. Тепер: окремі акаунти в БД
-- з набором скоупів (= вкладок адмінки), сесія — підписаний HMAC-токен
-- (ADMIN_SESSION_SECRET), а CRON_SECRET лишається тільки для /cron/*.
--
-- env-пара TELEGRAM_ADMIN_LOGIN/PASSWORD лишається як аварійний суперадмін-вхід
-- (працює навіть коли ця таблиця порожня).
create table if not exists botdev_admins (
  id            uuid        primary key default gen_random_uuid(),
  login         text        not null unique,
  -- scrypt: "<salt_hex>:<hash_hex>". Plaintext ніде не зберігається.
  password_hash text        not null,
  display_name  text        not null default '',
  -- Ключі вкладок адмінки (див. src/telegram-bot/adminScopes.ts).
  scopes        text[]      not null default '{}',
  -- Суперадмін бачить усе + вкладку «Модератори». Скоупи для нього ігноруються.
  is_super      boolean     not null default false,
  active        boolean     not null default true,
  -- Інкремент = миттєве відкликання всіх виданих токенів цього адміна.
  -- Токен несе epoch на момент видачі; guard звіряє з поточним значенням.
  token_epoch   int         not null default 0,
  created_at    timestamptz not null default now(),
  created_by    text,
  last_login_at timestamptz
);

alter table botdev_admins enable row level security;

-- ============================================================================
-- ШІ-ПЕРЕВІРКА (новий основний режим, 2026-12)
-- ============================================================================
-- Люди не розпізнають справи, а перевіряють текст, який прочитав ШІ. Бали — за
-- виправлені символи, рахуються при закритті справи від ФІНАЛЬНОГО тексту.
--
-- Уся логіка кроку (записати дію + закрити справу + нарахувати бали + видати
-- наступну) живе в SQL-функціях: 1 дія користувача = 1 запит. Бот, сайт і майбутні
-- канали викликають ті самі функції, тому поводяться однаково.
--
-- Справи цього режиму лежать ОКРЕМО від botdev_cases: старі функції добору їх не
-- бачать, а рядок компактніший (ліміт бази 500 МБ).

-- Реєстр описів. Для старих режимів рядок з'являється, коли опис уперше
-- вивантажили або видалили; для ШІ-перевірки — при завантаженні.
create table if not exists botdev_descriptions (
  id                 bigint generated always as identity primary key,
  archive            text        not null,
  fund               text        not null,
  opys               text        not null,
  mode               text        not null default 'ai_check' check (mode in ('ai_check','parallel','collaborative')),
  -- Учасники бачать опис лише після ввімкнення адміном.
  enabled            boolean     not null default false,
  enabled_at         timestamptz,
  -- Скільки «Усе вірно» (або «Це не справа») поспіль закривають справу.
  needed_checks      int         not null default 2 check (needed_checks between 1 and 10),
  -- Снапшот полів опису [{label, role}] і номери полів (з 0), що йдуть у бали:
  -- усі, крім «Коментаря розпізнавача».
  questions          jsonb       not null default '[]'::jsonb,
  scored_fields      int[]       not null default '{}',
  -- Живі лічильники режиму ai_check (щоб не агрегувати справи на кожен показ).
  total_cases        int         not null default 0,
  done_cases         int         not null default 0,
  not_cases          int         not null default 0,
  closed_at          timestamptz,
  exported_at        timestamptz,
  -- Видалений опис: справи й тексти стерто, лишились тільки ці підсумки.
  purged_at          timestamptz,
  archived_total     int         not null default 0,
  archived_done      int         not null default 0,
  archived_not_cases int         not null default 0,
  created_at         timestamptz not null default now(),
  unique (archive, fund, opys)
);

-- Тексти, які прочитав ШІ (масове завантаження). ЧЕРНЕТКА: колонки прив'язки
-- (page/box/ord) уточнимо, коли буде зразок файлу.
create table if not exists botdev_ai_texts (
  id             bigint generated always as identity primary key,
  description_id bigint      not null references botdev_descriptions(id) on delete cascade,
  source_pdf     text        not null default '',
  page           int,
  box            real[],     -- [x, y, w, h], частки сторінки 0..1; null = невідомо
  ord            int         not null default 0,
  answers        jsonb       not null default '[]'::jsonb
);
create index if not exists idx_botdev_ai_texts_desc on botdev_ai_texts(description_id, page, ord);

-- Нарізані справи режиму ai_check.
create table if not exists botdev_ai_cases (
  case_id        text        primary key,
  description_id bigint      not null references botdev_descriptions(id) on delete cascade,
  -- null = ШІ-тексту для цієї картинки немає, учасник вводить усе сам.
  text_id        bigint      references botdev_ai_texts(id) on delete set null,
  -- Як знайшли текст: box — за координатами; weak — координати неоднозначні;
  -- order — за порядком на сторінці; manual — вирішив адмін (і «без тексту» теж);
  -- '' — ще не зв'язано. weak і order адмінка просить перевірити.
  link_kind      text        not null default '' check (link_kind in ('','box','weak','order','manual')),
  tg_file_id     text        not null,
  tg_chat_id     text        not null default '',
  tg_message_id  text        not null default '',
  source_pdf     text        not null default '',
  page           text        not null default '',
  bbox           text        not null default '',
  ord            int         not null default 0,
  -- Поточна версія. null = збігається з ШІ-текстом (не дублюємо його).
  answers        jsonb,
  is_case        boolean     not null default true,   -- false = «Це не справа»
  version        int         not null default 0,      -- росте з кожною зміною тексту
  clean_count    int         not null default 0,      -- однакових підтверджень поспіль
  checks_count   int         not null default 0,
  status         text        not null default 'open' check (status in ('open','done')),
  locked_by      text        not null default '',
  locked_until   timestamptz,
  done_at        timestamptz,
  created_at     timestamptz not null default now()
);
create index if not exists idx_botdev_ai_cases_open on botdev_ai_cases(description_id, ord) where status = 'open';
create index if not exists idx_botdev_ai_cases_desc on botdev_ai_cases(description_id);
create index if not exists idx_botdev_ai_cases_lock on botdev_ai_cases(locked_by) where locked_by <> '';
create unique index if not exists idx_botdev_ai_cases_text on botdev_ai_cases(text_id) where text_id is not null;

alter table botdev_ai_cases add column if not exists link_kind text not null default ''
  check (link_kind in ('','box','weak','order','manual'));

-- Дії учасників. PK (case_id, tg_id): одна людина бачить справу один раз.
create table if not exists botdev_ai_checks (
  case_id text        not null references botdev_ai_cases(case_id) on delete cascade,
  tg_id   text        not null,
  seq     int         not null default 0,       -- порядок у справі; 0 для skip
  kind    text        not null check (kind in ('ok','edit','no_case','skip')),
  answers jsonb,                                -- лише для edit
  points  numeric,                              -- null = ще не підтверджені
  source  text        not null default 'bot',   -- звідки дія: bot | site | mcp | verif (перенесено)
  at      timestamptz not null default now(),
  primary key (case_id, tg_id)
);
create index if not exists idx_botdev_ai_checks_user on botdev_ai_checks(tg_id, at desc);
create index if not exists idx_botdev_ai_checks_at   on botdev_ai_checks(at);

-- Внесок людини в опис. Переживає видалення опису; для ШІ-перевірки це ще й
-- основа шкоди архівному поганцю.
create table if not exists botdev_description_users (
  description_id bigint  not null references botdev_descriptions(id) on delete cascade,
  tg_id          text    not null,
  checks         int     not null default 0,
  points         numeric not null default 0,
  primary key (description_id, tg_id)
);
create index if not exists idx_botdev_description_users_user on botdev_description_users(tg_id);

-- Активність по днях для видалених описів — щоб графік і прогноз не просіли.
create table if not exists botdev_activity_archive (
  day    date primary key,
  cases  int  not null default 0,   -- справ із діями цього дня
  closed int  not null default 0    -- справ, закритих цього дня
);

-- Скільки справ має бути в описі, коли заливка дійде до кінця (null = не знаємо).
-- Поки в базі менше, опис не ввімкнути: заливку обірвало на півдорозі.
alter table botdev_descriptions add column if not exists expected_cases int;

alter table botdev_descriptions      enable row level security;
alter table botdev_ai_texts          enable row level security;
alter table botdev_ai_cases          enable row level security;
alter table botdev_ai_checks         enable row level security;
alter table botdev_description_users enable row level security;
alter table botdev_activity_archive  enable row level security;

-- ---------- Архівні поганці й бонуси: таблиці ----------
-- Шкода поганцю = підтверджені бали за опис (з урахуванням бонусів). Її накопичує
-- botdev_description_users.damage, а завдає удар закриття опису (botdev_villain_strike).

create table if not exists botdev_villains (
  id            bigint generated always as identity primary key,
  name          text        not null,
  description   text        not null default '',
  photo_file_id text        not null default '',
  max_hp        numeric     not null check (max_hp > 0),
  hp            numeric     not null check (hp >= 0),
  ord           int         not null default 0,
  status        text        not null default 'queued' check (status in ('queued','active','defeated')),
  started_at    timestamptz,
  defeated_at   timestamptz,
  created_at    timestamptz not null default now()
);
-- Боремося лише з одним поганцем одночасно.
create unique index if not exists idx_botdev_villains_active on botdev_villains(status) where status = 'active';

-- Види бонусів. kind — що саме робить бонус (логіка в botdev_bonus_apply, botdev_ai_submit,
-- botdev_ai_next); назву, силу, заряди й час міняє адмін. {power} в описі = сила.
create table if not exists botdev_bonuses (
  id          bigint generated always as identity primary key,
  kind        text    not null check (kind in ('double_ink','critical_hit','shield','finish_line','hunter','title',
                                               'sharp_eye','first_trace','night_watch','loot_chest','streak','partner','sign')),
  name        text    not null,
  description text    not null default '',
  power       numeric,
  charges     int     check (charges > 0),   -- null = без обмеження
  hours       int     check (hours > 0),     -- null = до наступної перемоги
  enabled     boolean not null default true
);

-- Нагороди за місце в списку шкоди. rank_to null = усі, починаючи з rank_from.
create table if not exists botdev_villain_rewards (
  id         bigint generated always as identity primary key,
  villain_id bigint not null references botdev_villains(id) on delete cascade,
  rank_from  int    not null check (rank_from >= 1),
  rank_to    int    check (rank_to >= rank_from),
  bonus_id   bigint not null references botdev_bonuses(id)
);
create index if not exists idx_botdev_villain_rewards on botdev_villain_rewards(villain_id);

create table if not exists botdev_villain_damage (
  villain_id  bigint  not null references botdev_villains(id) on delete cascade,
  tg_id       text    not null,
  damage      numeric not null default 0,
  rank        int,                 -- місце, зафіксоване в момент перемоги
  notified_at timestamptz,         -- коли бот надіслав підсумок перемоги
  primary key (villain_id, tg_id)
);
create index if not exists idx_botdev_villain_damage_notice on botdev_villain_damage(villain_id, rank)
  where rank is not null and notified_at is null;

-- Удари: який опис скільки шкоди завдав.
create table if not exists botdev_villain_hits (
  id             bigint generated always as identity primary key,
  villain_id     bigint      not null references botdev_villains(id) on delete cascade,
  description_id bigint      not null references botdev_descriptions(id) on delete cascade,
  damage         numeric     not null,
  at             timestamptz not null default now()
);
create index if not exists idx_botdev_villain_hits on botdev_villain_hits(villain_id, at desc);

-- Бонуси людей. Назва, сила й час — знімок на момент нагороди: пізніші зміни адміна
-- вже виданого не чіпають. Час іде від увімкнення, заряд списується, коли бонус спрацював.
create table if not exists botdev_user_bonuses (
  id           bigint generated always as identity primary key,
  tg_id        text        not null,
  bonus_id     bigint      references botdev_bonuses(id) on delete set null,
  villain_id   bigint      references botdev_villains(id) on delete set null,
  kind         text        not null,
  name         text        not null,
  description  text        not null default '',
  power        numeric,
  charges_left int,
  hours        int,
  progress     int         not null default 0,    -- «Влучна серія»: скільки справ поспіль
  choice       text        not null default '',   -- напарник (tg_id) або обраний знак
  granted_at   timestamptz not null default now(),
  activated_at timestamptz,
  expires_at   timestamptz
);
create index if not exists idx_botdev_user_bonuses on botdev_user_bonuses(tg_id);

-- Бонуси, увімкнені на момент відповіді; damage — лише якщо шкода відрізняється від балів.
alter table botdev_ai_checks add column if not exists bonus_ids bigint[];
alter table botdev_ai_checks add column if not exists damage numeric;

do $$
begin
  if not exists (select 1 from information_schema.columns
                  where table_schema = current_schema() and table_name = 'botdev_description_users'
                    and column_name = 'damage') then
    alter table botdev_description_users add column damage numeric not null default 0;
    alter table botdev_description_users add column damage_applied numeric not null default 0;
    -- Бали відкритих ШІ-описів, набрані до появи поганців, теж стануть шкодою.
    update botdev_description_users u set damage = u.points
      from botdev_descriptions d
     where d.id = u.description_id and d.mode = 'ai_check' and d.closed_at is null and d.purged_at is null;
  end if;
end $$;

-- Стартовий набір: лише якщо бонусів ще немає (далі ними керує адмінка).
insert into botdev_bonuses(kind, name, description, power, charges, hours)
select * from (values
  ('double_ink',   'Подвійне чорнило',        'Множить на {power} шкоду за кожну справу з підтвердженими балами.', 2::numeric, 10, 72),
  ('critical_hit', 'Критичний удар',          'Справа, за яку ви отримали 5 і більше балів за виправлення, додає {power} шкоди.', 10, 5, 168),
  ('shield',       'Щит архіваріуса',         'Прикриває до {power} мінус-балів за невдале виправлення.', 5, 5, 168),
  ('finish_line',  'Фінішна пряма',           'Множить на {power} шкоду за справи з описів, готових на 90% і більше. Поки бонус діє, такі справи приходять першими.', 2, 10, 72),
  ('hunter',       'Мисливець за помилками',  'Першими ви отримуєте справи з найдовшим текстом: у них найбільше помилок.', null, 20, 72),
  ('title',        'Титул переможця',         'Відзнака біля вашого імені в рейтингу до наступної перемоги.', null, null, null),
  ('sharp_eye',    'Зіркий погляд',           'Додає {power} шкоди, якщо ви знайшли помилку там, де попередня людина натиснула «Усе вірно».', 10, 5, 168),
  ('first_trace',  'Перший слід',             'Множить на {power} шкоду за справи, які ви перевірили першими. Поки бонус діє, такі справи приходять першими.', 2, 10, 72),
  ('night_watch',  'Нічна варта',             'Множить на {power} шкоду за справи, перевірені з 20:00 до 8:00.', 1.5, 15, 168),
  ('loot_chest',   'Скриня здобичі',          'Кожна справа з підтвердженими балами додає випадково від 1 до {power} шкоди.', 15, 5, 168),
  ('streak',       'Влучна серія',            'Кожна п’ята поспіль справа без мінус-балів додає {power} шкоди.', 15, 3, 168),
  ('partner',      'Напарник',                'Ви обираєте іншого учасника, і шкода вас обох множиться на {power}.', 1.25, null, 24),
  ('sign',         'Власний знак',            'Значок на вибір біля вашого імені в рейтингу.', null, null, 720)
) as v(kind, name, description, power, charges, hours)
where not exists (select 1 from botdev_bonuses);

alter table botdev_villains        enable row level security;
alter table botdev_bonuses         enable row level security;
alter table botdev_villain_rewards enable row level security;
alter table botdev_villain_damage  enable row level security;
alter table botdev_villain_hits    enable row level security;
alter table botdev_user_bonuses    enable row level security;

-- ---------- Порівняння текстів ----------

-- Лишаємо тільки літери й цифри в нижньому регістрі.
create or replace function botdev_ai_norm(p text)
returns text language sql immutable as $$
  select regexp_replace(lower(normalize(coalesce(p, ''), nfc)), '[^[:alnum:]]', '', 'g');
$$;

-- Відстань Левенштейна без обмеження довжини (у fuzzystrmatch — 255 символів).
-- Спільні початок і кінець відрізаємо: правки зазвичай точкові.
create or replace function botdev_ai_lev(p_a text, p_b text)
returns int language plpgsql immutable as $$
declare
  a text[]; b text[]; m int; n int; s int := 1;
  prev int[]; cur int[]; cost int; w int; lo int;
begin
  if p_a = p_b then return 0; end if;
  if p_a = '' then return length(p_b); end if;
  if p_b = '' then return length(p_a); end if;
  a := string_to_array(p_a, null);
  b := string_to_array(p_b, null);
  m := array_length(a, 1);
  n := array_length(b, 1);
  while s <= m and s <= n and a[s] = b[s] loop s := s + 1; end loop;
  while m >= s and n >= s and a[m] = b[n] loop m := m - 1; n := n - 1; end loop;
  if m < s then return n - s + 1; end if;
  if n < s then return m - s + 1; end if;
  a := a[s:m];
  b := b[s:n];
  m := m - s + 1;
  n := n - s + 1;
  -- Рахуємо лише смугу ±w навколо діагоналі: правок зазвичай кілька, а назви довгі.
  -- Відповідь ≤ w точна; якщо більша — розширюємо смугу.
  w := greatest(8, abs(m - n));
  loop
    prev := array(select generate_series(0, n));   -- prev[j+1] = відстань до b[1..j]
    for i in 1..m loop
      lo := greatest(1, i - w);
      cur := prev;
      cur[lo] := case when lo = 1 then i else 1000000 end;
      for j in lo..least(n, i + w) loop
        cost := case when a[i] = b[j] then 0 else 1 end;
        cur[j + 1] := least(prev[j + 1] + 1, cur[j] + 1, prev[j] + cost);
      end loop;
      prev := cur;
    end loop;
    if prev[n + 1] <= w or w >= greatest(m, n) then return prev[n + 1]; end if;
    w := w * 4;
  end loop;
end $$;

-- Різниця двох версій справи в символах по полях, що йдуть у бали.
create or replace function botdev_ai_dist(p_a jsonb, p_b jsonb, p_fields int[])
returns int language sql immutable as $$
  select coalesce(sum(botdev_ai_lev(
    botdev_ai_norm(coalesce(p_a, '[]'::jsonb) ->> f),
    botdev_ai_norm(coalesce(p_b, '[]'::jsonb) ->> f)
  )), 0)::int
  from unnest(p_fields) as f;
$$;

-- Чи є поле, яке не заповнили й не позначили порожнім (позначка — «∅» замість тексту,
-- див. src/lib/emptyField.ts). Порядковий номер і назва порожніми бути не можуть,
-- коментар необов'язковий. Поле з "empty": true адмін позначив порожнім для всього опису.
create or replace function botdev_ai_blank(p_questions jsonb, p_answers jsonb)
returns boolean language sql immutable as $$
  select exists (
    select 1 from jsonb_array_elements(coalesce(p_questions, '[]'::jsonb)) with ordinality q(v, i)
     where coalesce(q.v->>'label', '') !~* 'коментар'
       and not (coalesce(q.v->>'empty', '') = 'true' and coalesce(q.v->>'role', '') not in ('order_no', 'title'))
       and case when q.v->>'role' in ('order_no', 'title')
             then botdev_ai_norm(p_answers ->> (q.i - 1)::int) = ''
             else btrim(coalesce(p_answers ->> (q.i - 1)::int, '')) = '' end);
$$;

-- ---------- Керування описом ----------

-- Перерахувати лічильники опису (після завантаження справ).
create or replace function botdev_ai_description_refresh(p_id bigint)
returns void language sql security definer as $$
  update botdev_descriptions d
     set total_cases = s.total,
         done_cases  = s.done,
         not_cases   = s.nots,
         closed_at   = case when s.total > 0 and s.done = s.total then coalesce(d.closed_at, now()) end
    from (
      select count(*)::int as total,
             (count(*) filter (where status = 'done'))::int as done,
             (count(*) filter (where status = 'done' and not is_case))::int as nots
        from botdev_ai_cases where description_id = p_id
    ) s
   where d.id = p_id and d.mode = 'ai_check' and d.purged_at is null;
$$;
revoke all on function botdev_ai_description_refresh(bigint) from public, anon, authenticated;

-- Увімкнути/вимкнути опис для учасників. Для ШІ-перевірки потрібні і нарізані
-- справи, і ШІ-тексти; різна їх кількість НЕ заважає — її повертаємо, щоб підсвітити.
create or replace function botdev_description_enable(p_id bigint, p_on boolean)
returns jsonb language plpgsql security definer as $$
declare d botdev_descriptions; v_cases int; v_texts int; v_linked int; v_err text;
begin
  select * into d from botdev_descriptions where id = p_id for update;
  if not found then return jsonb_build_object('ok', false, 'error', 'not_found'); end if;
  if d.purged_at is not null then return jsonb_build_object('ok', false, 'error', 'purged'); end if;
  if d.mode = 'ai_check' then
    select count(*), count(text_id) into v_cases, v_linked from botdev_ai_cases where description_id = p_id;
    select count(*) into v_texts from botdev_ai_texts where description_id = p_id;
    if p_on then
      v_err := case when v_cases = 0 then 'no_cases'
                    when v_cases < d.expected_cases then 'incomplete'
                    when v_texts = 0 then 'no_texts'
                    when cardinality(d.scored_fields) = 0 then 'no_fields' end;
    end if;
  end if;
  if v_err is null then
    update botdev_descriptions
       set enabled = p_on,
           enabled_at = case when p_on then coalesce(enabled_at, now()) else enabled_at end
     where id = p_id;
    perform botdev_ai_description_refresh(p_id);
  end if;
  return jsonb_build_object('ok', v_err is null, 'error', v_err,
                            'cases', v_cases, 'texts', v_texts, 'linked', v_linked);
end $$;
revoke all on function botdev_description_enable(bigint, boolean) from public, anon, authenticated;

-- Підготувати опис до заливки справ (викликає адмінка перед першою справою).
-- Новий опис прихований, доки адмін його не ввімкне. Опис, що вже був у боті до
-- появи реєстру, лишається видимим. Повторна заливка видаленого починає його наново.
create or replace function botdev_description_prepare(
  p_archive text, p_fund text, p_opys text, p_mode text, p_needed int default null
) returns jsonb language plpgsql security definer as $$
declare d botdev_descriptions; v_old boolean; v_ai boolean;
begin
  v_old := exists (select 1 from botdev_cases where archive = p_archive and fund = p_fund and opys = p_opys);
  insert into botdev_descriptions(archive, fund, opys, mode, enabled, enabled_at)
    values (p_archive, p_fund, p_opys, p_mode, v_old, case when v_old then now() end)
    on conflict (archive, fund, opys) do nothing;
  select * into d from botdev_descriptions
   where archive = p_archive and fund = p_fund and opys = p_opys for update;
  v_ai := exists (select 1 from botdev_ai_cases where description_id = d.id);

  -- В одному описі справи лише одного роду: бали й експорт у них різні.
  if (p_mode = 'ai_check' and v_old) or (p_mode <> 'ai_check' and v_ai) then
    return jsonb_build_object('ok', false, 'error', 'other_mode');
  end if;

  if not v_old and not v_ai then
    update botdev_descriptions
       set mode = p_mode, enabled = false, enabled_at = null,
           closed_at = null, exported_at = null, purged_at = null, expected_cases = null
     where id = d.id;
  else
    update botdev_descriptions set exported_at = null where id = d.id;   -- нові справи ще не вивантажені
  end if;
  if p_needed is not null then
    update botdev_descriptions set needed_checks = p_needed where id = d.id;
  end if;
  select * into d from botdev_descriptions where id = d.id;
  return jsonb_build_object('ok', true, 'id', d.id, 'enabled', d.enabled, 'questions', d.questions,
    'spare_texts', (select count(*) from botdev_ai_texts t where t.description_id = d.id
                       and not exists (select 1 from botdev_ai_cases c where c.text_id = t.id)));
end $$;
revoke all on function botdev_description_prepare(text, text, text, text, int) from public, anon, authenticated;

-- Запам'ятати, скільки справ має бути в описі після заливки. null — адмін вирішив,
-- що опис повний таким, як є.
create or replace function botdev_description_expect(p_id bigint, p_expected int)
returns jsonb language plpgsql security definer as $$
begin
  update botdev_descriptions set expected_cases = p_expected
   where id = p_id and mode = 'ai_check' and purged_at is null;
  if not found then return jsonb_build_object('ok', false, 'error', 'not_found'); end if;
  return jsonb_build_object('ok', true);
end $$;
revoke all on function botdev_description_expect(bigint, int) from public, anon, authenticated;

-- Додати одну нарізану справу. Повтор тієї самої справи (той самий case_id) дає помилку
-- унікальності й нічого не змінює: сервер рахує таку справу вже залитою. Лічильник росте тут же, тож дозаливка у ввімкнений
-- опис не дасть йому «закритися» завчасно.
create or replace function botdev_ai_case_add(p_archive text, p_fund text, p_opys text, p_case jsonb)
returns void language plpgsql security definer as $$
declare v_id bigint; v_text bigint; t jsonb := p_case->'text';
begin
  update botdev_descriptions set total_cases = total_cases + 1, closed_at = null
   where archive = p_archive and fund = p_fund and opys = p_opys
     and mode = 'ai_check' and purged_at is null
   returning id into v_id;
  if v_id is null then raise exception 'Опис не підготовлено до ШІ-перевірки'; end if;
  -- Текст ШІ приходить разом зі справою, якщо адмін різав PDF за зонами ШІ.
  if jsonb_typeof(t) = 'object' then
    insert into botdev_ai_texts(description_id, source_pdf, page, box, ord, answers)
    values (v_id, coalesce(p_case->>'source_pdf', ''), (t->>'page')::int,
            case when jsonb_typeof(t->'box') = 'array'
                 then array(select b.v::real from jsonb_array_elements_text(t->'box') with ordinality as b(v, n) order by b.n) end,
            coalesce((p_case->>'ord')::int, 0), t->'answers')
    returning id into v_text;
  end if;
  insert into botdev_ai_cases(case_id, description_id, text_id, link_kind, tg_file_id, tg_chat_id, tg_message_id, source_pdf, page, bbox, ord)
  values (p_case->>'case_id', v_id, v_text, case when v_text is null then '' else t->>'link' end, p_case->>'tg_file_id', coalesce(p_case->>'tg_chat_id', ''),
          coalesce(p_case->>'tg_message_id', ''), coalesce(p_case->>'source_pdf', ''),
          coalesce(p_case->>'page', ''), coalesce(p_case->>'bbox', ''), coalesce((p_case->>'ord')::int, 0));
end $$;
revoke all on function botdev_ai_case_add(text, text, text, jsonb) from public, anon, authenticated;

-- Налаштування опису. Кількість перевірок можна міняти будь-коли; поля й те, що йде
-- в бали, — лише доки ніхто не почав перевіряти, інакше бали рахувались би по-різному.
-- null = не змінювати.
create or replace function botdev_ai_settings(p_id bigint, p_needed int, p_questions jsonb, p_scored int[])
returns jsonb language plpgsql security definer as $$
begin
  perform 1 from botdev_descriptions where id = p_id and mode = 'ai_check' and purged_at is null for update;
  if not found then return jsonb_build_object('ok', false, 'error', 'not_found'); end if;
  if (p_questions is not null or p_scored is not null)
     and exists (select 1 from botdev_ai_cases where description_id = p_id and checks_count > 0) then
    return jsonb_build_object('ok', false, 'error', 'has_checks');
  end if;
  update botdev_descriptions
     set needed_checks = coalesce(p_needed, needed_checks),
         questions     = coalesce(p_questions, questions),
         scored_fields = coalesce(p_scored, scored_fields)
   where id = p_id;
  return jsonb_build_object('ok', true);
end $$;
revoke all on function botdev_ai_settings(bigint, int, jsonb, int[]) from public, anon, authenticated;

-- Поля, порожні в усьому описі: людей про них не питаємо. На бали не впливає, тож
-- міняти можна й посеред перевірки. p_fields — номери полів від 0, решта знімається.
create or replace function botdev_ai_empty_fields(p_id bigint, p_fields int[])
returns jsonb language plpgsql security definer as $$
begin
  update botdev_descriptions d
     set questions = (select coalesce(jsonb_agg(
           case when (q.i - 1)::int = any(p_fields) and coalesce(q.v->>'role', '') not in ('order_no', 'title')
                then q.v || '{"empty": true}'::jsonb else q.v - 'empty' end order by q.i), '[]'::jsonb)
           from jsonb_array_elements(d.questions) with ordinality q(v, i))
   where d.id = p_id and d.mode = 'ai_check' and d.purged_at is null;
  if not found then return jsonb_build_object('ok', false, 'error', 'not_found'); end if;
  return jsonb_build_object('ok', true);
end $$;
revoke all on function botdev_ai_empty_fields(bigint, int[]) from public, anon, authenticated;

-- Прибрати всі ШІ-тексти опису (щоб завантажити інший файл). Лише для прихованого
-- опису, який ще ніхто не перевіряв.
create or replace function botdev_ai_texts_clear(p_id bigint)
returns jsonb language plpgsql security definer as $$
declare d botdev_descriptions;
begin
  select * into d from botdev_descriptions where id = p_id for update;
  if not found then return jsonb_build_object('ok', false, 'error', 'not_found'); end if;
  if d.enabled then return jsonb_build_object('ok', false, 'error', 'enabled'); end if;
  if exists (select 1 from botdev_ai_cases where description_id = p_id and checks_count > 0) then
    return jsonb_build_object('ok', false, 'error', 'has_checks');
  end if;
  update botdev_ai_cases set text_id = null, link_kind = '', version = version + 1
   where description_id = p_id and (text_id is not null or link_kind <> '');
  delete from botdev_ai_texts where description_id = p_id;
  return jsonb_build_object('ok', true);
end $$;
revoke all on function botdev_ai_texts_clear(bigint) from public, anon, authenticated;

-- Зберегти зв'язки «справа ↔ текст»: p_pairs = [{c: case_id, t: text_id|null, k: link_kind}].
-- p_reset — спершу зняти всі автоматичні зв'язки (ручні лишаються); лише для
-- прихованого опису. Справи, які хтось уже перевіряє, не чіпаємо: змінився б текст,
-- від якого рахуються бали. saved < надісланого = решту пропущено саме тому.
create or replace function botdev_ai_links_save(p_id bigint, p_pairs jsonb, p_reset boolean default false)
returns jsonb language plpgsql security definer as $$
declare d botdev_descriptions; v_saved int; ids text[]; v_texts bigint[]; v_cases text[];
begin
  select * into d from botdev_descriptions where id = p_id for update;
  if not found or d.purged_at is not null then
    return jsonb_build_object('ok', false, 'error', 'not_found');
  end if;
  if p_reset and d.enabled then return jsonb_build_object('ok', false, 'error', 'enabled'); end if;

  -- Замикаємо справи до перевірки, щоб паралельна відповідь не проскочила між ними.
  ids := array(
    select c.case_id from botdev_ai_cases c
     where c.description_id = p_id and c.checks_count = 0
       and (c.locked_until is null or c.locked_until <= now())
     order by c.case_id for update);

  if p_reset then
    update botdev_ai_cases set text_id = null, link_kind = '', version = version + 1
     where case_id = any(ids) and link_kind in ('box','weak','order');
  end if;

  v_texts := array(select x.t from jsonb_to_recordset(p_pairs) as x(c text, t bigint, k text)
                    where x.t is not null and x.c = any(ids));
  v_cases := array(select x.c from jsonb_to_recordset(p_pairs) as x(c text, t bigint, k text));
  -- Текст може бути лише в однієї справи: забираємо його в попередньої.
  update botdev_ai_cases c set text_id = null, link_kind = '', version = version + 1
   where c.case_id = any(ids) and c.text_id is not null
     and (c.text_id = any(v_texts) or c.case_id = any(v_cases));
  if exists (select 1 from botdev_ai_cases where text_id = any(v_texts)) then
    return jsonb_build_object('ok', false, 'error', 'text_busy');
  end if;

  update botdev_ai_cases c
     set text_id = x.t, link_kind = x.k, version = c.version + 1
    from jsonb_to_recordset(p_pairs) as x(c text, t bigint, k text)
   where c.case_id = x.c and c.case_id = any(ids)
     and (x.t is null or exists (select 1 from botdev_ai_texts t where t.id = x.t and t.description_id = p_id));
  get diagnostics v_saved = row_count;
  return jsonb_build_object('ok', true, 'saved', v_saved);
end $$;
revoke all on function botdev_ai_links_save(bigint, jsonb, boolean) from public, anon, authenticated;

-- Увімкнути/вимкнути опис за реквізитами. Для старих описів без рядка в реєстрі
-- (вони видимі) рядок створюється тут.
create or replace function botdev_description_toggle(p_archive text, p_fund text, p_opys text, p_on boolean)
returns jsonb language plpgsql security definer as $$
declare v_id bigint; v_mode text;
begin
  select id into v_id from botdev_descriptions where archive = p_archive and fund = p_fund and opys = p_opys;
  if v_id is null then
    select mode into v_mode from botdev_cases where archive = p_archive and fund = p_fund and opys = p_opys limit 1;
    if v_mode is null then return jsonb_build_object('ok', false, 'error', 'not_found'); end if;
    insert into botdev_descriptions(archive, fund, opys, mode, enabled, enabled_at)
      values (p_archive, p_fund, p_opys, v_mode, true, now()) returning id into v_id;
  end if;
  return botdev_description_enable(v_id, p_on);
end $$;
revoke all on function botdev_description_toggle(text, text, text, boolean) from public, anon, authenticated;

-- ---------- Видача й перевірка ----------

-- Справа так, як її показують учаснику: поточний текст, поля, картинка.
create or replace function botdev_ai_case_json(p_case_id text)
returns jsonb language sql stable security definer as $$
  select jsonb_build_object(
           'case_id', c.case_id, 'version', c.version, 'tg_file_id', c.tg_file_id,
           'source_pdf', c.source_pdf, 'page', c.page,
           'answers', coalesce(c.answers, t.answers, '[]'::jsonb),
           'has_ai_text', c.text_id is not null,
           'description_id', x.id, 'archive', x.archive, 'fund', x.fund, 'opys', x.opys,
           'questions', x.questions)
    from botdev_ai_cases c
    join botdev_descriptions x on x.id = c.description_id
    left join botdev_ai_texts t on t.id = c.text_id
   where c.case_id = p_case_id;
$$;
revoke all on function botdev_ai_case_json(text) from public, anon, authenticated;

-- Видати справу: спершу незавершену свою, далі — з найраніше ввімкненого опису;
-- у межах опису спершу вже розпочаті, щоб вони швидше закривались.
-- null = доступних справ немає.
drop function if exists botdev_ai_next(text, int, bigint);   -- додався p_source
create or replace function botdev_ai_next(
  p_tg_id text,
  p_lock_minutes int default 30,
  p_description_id bigint default null,
  p_source text default 'bot'
) returns jsonb language plpgsql security definer as $$
declare v_case text; d record; r jsonb; s jsonb; v_live text[];
begin
  -- Справа, яку людина вже відкрила: за блокуванням або за сесією бота (блокування
  -- могло протухнути, але справу ніхто не забрав).
  select c.case_id into v_case
    from botdev_ai_cases c
    join botdev_descriptions x on x.id = c.description_id and x.enabled
   where c.status = 'open'
     and ((c.locked_by = p_tg_id and c.locked_until > now())
          or ((c.locked_until is null or c.locked_until <= now())
              and c.case_id = (select z.case_id from botdev_sessions z
                                where z.tg_id = p_tg_id and z.mode = 'ai_check')))
     and not exists (select 1 from botdev_ai_checks k where k.case_id = c.case_id and k.tg_id = p_tg_id)
   order by (c.locked_until > now()) desc nulls last
   limit 1;

  if v_case is null then
    -- Бонуси, що змінюють порядок видачі: без цього «Фінішна пряма» й «Перший слід»
    -- майже не спрацьовували б, бо справу людина не обирає.
    v_live := array(select b.kind from botdev_user_bonuses b
                     where b.tg_id = p_tg_id and b.kind in ('hunter','finish_line','first_trace') and botdev_bonus_live(b));
    for d in
      select x.id from botdev_descriptions x
       where x.mode = 'ai_check' and x.enabled and x.closed_at is null and x.purged_at is null
         and (p_description_id is null or x.id = p_description_id)
       order by case when 'finish_line' = any(v_live) and x.done_cases >= 0.9 * x.total_cases then 0 else 1 end,
                case when 'first_trace' = any(v_live) and exists (
                  select 1 from botdev_ai_cases f
                   where f.description_id = x.id and f.status = 'open' and f.checks_count = 0
                     and (f.locked_until is null or f.locked_until <= now())
                     and not exists (select 1 from botdev_ai_checks k where k.case_id = f.case_id and k.tg_id = p_tg_id))
                  then 0 else 1 end,
                x.enabled_at, x.id
    loop
      select c.case_id into v_case
        from botdev_ai_cases c
       where c.description_id = d.id and c.status = 'open'
         and (c.locked_until is null or c.locked_until <= now())
         and not exists (select 1 from botdev_ai_checks k where k.case_id = c.case_id and k.tg_id = p_tg_id)
       order by case when 'first_trace' = any(v_live) and c.checks_count = 0 then 0 else 1 end,
                case when 'hunter' = any(v_live) then
                  -length(coalesce(c.answers, (select t.answers from botdev_ai_texts t where t.id = c.text_id))::text) end nulls last,
                c.clean_count desc, c.checks_count desc, c.ord, c.case_id
       limit 1
       for update of c skip locked;
      exit when v_case is not null;
    end loop;
  end if;
  if v_case is null then return null; end if;

  update botdev_ai_cases
     set locked_by = p_tg_id, locked_until = now() + make_interval(mins => p_lock_minutes)
   where case_id = v_case;
  r := botdev_ai_case_json(v_case);

  -- Незбережені виправлення тієї самої версії не губимо. Сайт теж їх бачить:
  -- людина може почати правити в боті, а закінчити на сайті.
  select z.answers_json::jsonb into s from botdev_sessions z
   where z.tg_id = p_tg_id and z.mode = 'ai_check' and z.case_id = v_case;
  if (s->>'edited')::boolean and s->'version' = r->'version' then
    r := r || jsonb_build_object('answers', s->'answers', 'orig', s->'orig', 'edited', true);
  end if;

  if p_source = 'bot' then
    -- Сесія пишеться тут же, щоб не робити окремого запиту. Відкриту справу
    -- старого режиму не затираємо.
    insert into botdev_sessions as z (tg_id, case_id, answers_json, current_q, started_at, updated_at, state, mode)
    values (p_tg_id, v_case, r::text, 0, now(), now(), 'previewing', 'ai_check')
    on conflict (tg_id) do update
      set case_id = excluded.case_id, answers_json = excluded.answers_json, current_q = 0,
          started_at = excluded.started_at, updated_at = excluded.updated_at,
          state = excluded.state, mode = excluded.mode
      where z.mode = 'ai_check' or z.state = 'submitting';
  end if;

  -- Перша ШІ-справа людини — бот і сайт спершу пояснюють правила.
  -- Пропуски, перенесені зі старої веб-перевірки, не рахуються.
  if not exists (select 1 from botdev_ai_checks where tg_id = p_tg_id and source <> 'verif') then
    r := r || '{"first": true}'::jsonb;
  end if;
  return r;
end $$;
revoke all on function botdev_ai_next(text, int, bigint, text) from public, anon, authenticated;

-- ---------- Архівні поганці й бонуси: логіка ----------

-- Чи бонус зараз діє.
create or replace function botdev_bonus_live(b botdev_user_bonuses)
returns boolean language sql stable as $$
  select b.activated_at is not null
     and (b.expires_at is null or b.expires_at > now())
     and (b.charges_left is null or b.charges_left > 0);
$$;

-- Застосувати бонуси до балів людини за закриту справу. p_ids — бонуси, що діяли в
-- момент відповіді (їхні умови botdev_ai_submit уже перевірила). Множники разом дають не
-- більше ×2, зайвий множник заряду не витрачає. Бали рейтингу змінює лише «Щит».
create or replace function botdev_bonus_apply(
  p_ids bigint[], p_kind text, p_points numeric, p_after_ok boolean,
  out o_points numeric, out o_damage numeric
) language plpgsql volatile security definer as $$
declare b record; v_mult numeric := 1; v_add numeric := 0; v_used boolean; v_progress int;
begin
  o_points := p_points;
  for b in select * from botdev_user_bonuses
            where id = any(p_ids) and (charges_left is null or charges_left > 0)
            order by power desc nulls last, id for update
  loop
    v_used := false;
    v_progress := b.progress;
    if b.kind in ('double_ink','first_trace','finish_line','night_watch','partner') then
      if p_points > 0 and v_mult < 2 then
        v_mult := least(2, v_mult * b.power);
        v_used := true;
      end if;
    elsif b.kind = 'critical_hit' then
      v_used := p_kind = 'edit' and p_points >= 5;
      if v_used then v_add := v_add + b.power; end if;
    elsif b.kind = 'sharp_eye' then
      v_used := p_kind = 'edit' and p_points > 0 and p_after_ok;
      if v_used then v_add := v_add + b.power; end if;
    elsif b.kind = 'loot_chest' then
      v_used := p_points > 0;
      if v_used then v_add := v_add + 1 + floor(random() * b.power); end if;
    elsif b.kind = 'shield' then
      v_used := p_kind = 'edit' and p_points < 0;
      if v_used then o_points := least(0, o_points + b.power); end if;
    elsif b.kind = 'streak' then
      v_progress := case when p_points >= 0 then b.progress + 1 else 0 end;
      if v_progress >= 5 then
        v_used := true;
        v_progress := 0;
        v_add := v_add + b.power;
      end if;
    end if;
    if v_used or v_progress <> b.progress then
      update botdev_user_bonuses
         set progress = v_progress,
             charges_left = charges_left - (case when v_used then 1 else 0 end)
       where id = b.id;
    end if;
  end loop;
  o_damage := round(o_points * v_mult + v_add, 2);
end $$;
revoke all on function botdev_bonus_apply(bigint[], text, numeric, boolean) from public, anon, authenticated;

-- Удар поганцю, коли опис закрито. Повертає, що сталося, або null, якщо удару не було.
-- Внесок людини в опис не буває від'ємним. Зайва шкода останнього удару на наступного
-- поганця не переходить, але в списку шкоди рахується вся. Дозалитий опис після
-- повторного закриття додає лише нове. Без активного поганця шкода згорає.
create or replace function botdev_villain_strike(p_description_id bigint)
returns jsonb language plpgsql security definer as $$
declare v botdev_villains; n botdev_villains; v_total numeric; v_left numeric;
begin
  select * into v from botdev_villains where status = 'active' for update;

  with x as (
    select tg_id, greatest(damage, 0) - damage_applied as hit
      from botdev_description_users
     where description_id = p_description_id and greatest(damage, 0) > damage_applied
  ), ins as (
    insert into botdev_villain_damage as t (villain_id, tg_id, damage)
    select v.id, x.tg_id, x.hit from x where v.id is not null
    on conflict (villain_id, tg_id) do update set damage = t.damage + excluded.damage
  )
  select sum(hit) into v_total from x;
  update botdev_description_users set damage_applied = damage
   where description_id = p_description_id and damage > damage_applied;
  if v.id is null or coalesce(v_total, 0) = 0 then return null; end if;

  insert into botdev_villain_hits(villain_id, description_id, damage) values (v.id, p_description_id, v_total);
  v_left := greatest(0, v.hp - v_total);
  update botdev_villains
     set hp = v_left,
         status = case when v_left = 0 then 'defeated' else status end,
         defeated_at = case when v_left = 0 then now() end
   where id = v.id;

  if v_left = 0 then
    -- Заблоковані місць і нагород не отримують.
    update botdev_villain_damage d set rank = r.rn
      from (select z.tg_id, row_number() over (order by z.damage desc, z.tg_id) as rn
              from botdev_villain_damage z join botdev_users u on u.tg_id = z.tg_id
             where z.villain_id = v.id and not coalesce(u.banned, false)) r
     where d.villain_id = v.id and d.tg_id = r.tg_id;
    -- Бонуси «до наступної перемоги» (титул) щойно скінчилися.
    update botdev_user_bonuses set expires_at = now()
     where activated_at is not null and expires_at is null and hours is null;
    insert into botdev_user_bonuses(tg_id, bonus_id, villain_id, kind, name, description, power, charges_left, hours,
                                 activated_at, expires_at)
    select d.tg_id, b.id, v.id, b.kind, b.name,
           replace(b.description, '{power}', replace(coalesce(trim_scale(b.power)::text, ''), '.', ',')),
           b.power, b.charges, b.hours,
           -- Титул вмикати не треба.
           case when b.kind = 'title' then now() end,
           case when b.kind = 'title' then now() + make_interval(hours => b.hours) end
      from botdev_villain_damage d
      join botdev_villain_rewards r on r.villain_id = v.id and d.rank between r.rank_from and coalesce(r.rank_to, 2147483647)
      join botdev_bonuses b on b.id = r.bonus_id and b.enabled
     where d.villain_id = v.id
     order by d.rank, r.rank_from, r.id;
    update botdev_villains set status = 'active', started_at = now()
     where id = (select id from botdev_villains where status = 'queued' order by ord, id limit 1)
     returning * into n;
  end if;

  return jsonb_build_object(
    'id', v.id, 'name', v.name, 'damage', v_total, 'hp', v_left, 'max_hp', v.max_hp, 'defeated', v_left = 0,
    'top', case when v_left = 0 then (
      select jsonb_agg(jsonb_build_object('name', u.display_name, 'damage', d.damage) order by d.rank)
        from botdev_villain_damage d join botdev_users u on u.tg_id = d.tg_id
       where d.villain_id = v.id and d.rank <= 3) end,
    'next', case when n.id is not null then jsonb_build_object('name', n.name, 'max_hp', n.max_hp) end);
end $$;
revoke all on function botdev_villain_strike(bigint) from public, anon, authenticated;

-- Забрати порцію людей, яким ще не повідомили про перемогу. Клейм ставимо тут же, щоб
-- паралельні виклики не надіслали двічі.
create or replace function botdev_villain_notices(p_limit int)
returns table (tg_id text, villain text, damage numeric, place int, bonuses text[])
language sql security definer as $$
  with pick as (
    select d.villain_id, d.tg_id
      from botdev_villain_damage d
     where d.rank is not null and d.notified_at is null
     order by d.villain_id, d.rank limit p_limit
     for update skip locked
  ), done as (
    update botdev_villain_damage d set notified_at = now()
      from pick p where d.villain_id = p.villain_id and d.tg_id = p.tg_id
    returning d.villain_id, d.tg_id, d.damage, d.rank
  )
  select x.tg_id, v.name, x.damage, x.rank,
         array(select b.name from botdev_user_bonuses b
                where b.tg_id = x.tg_id and b.villain_id = x.villain_id order by b.id)
    from done x join botdev_villains v on v.id = x.villain_id
   order by x.rank;
$$;
revoke all on function botdev_villain_notices(int) from public, anon, authenticated;

-- Увімкнути свій бонус. p_choice: для «Напарника» — tg_id обраної людини, для «Знака» — значок.
create or replace function botdev_bonus_activate(p_tg_id text, p_id bigint, p_choice text default '')
returns jsonb language plpgsql security definer as $$
declare b botdev_user_bonuses; v_partner text; v_me text; v_err text;
begin
  -- Дві паралельні спроби однієї людини — по черзі.
  perform 1 from botdev_user_bonuses where tg_id = p_tg_id order by id for update;
  select * into b from botdev_user_bonuses where id = p_id and tg_id = p_tg_id;
  v_err := case
    when b.id is null then 'not_found'
    when b.activated_at is not null then 'already'
    when exists (select 1 from botdev_user_bonuses z
                  where z.tg_id = p_tg_id and z.kind = b.kind and botdev_bonus_live(z)) then 'same_kind'
    when b.kind in ('partner','sign') and coalesce(p_choice, '') = '' then 'choice'
  end;
  if v_err is null and b.kind = 'partner' then
    select display_name into v_partner from botdev_users
     where tg_id = p_choice and tg_id <> p_tg_id and not coalesce(banned, false) and display_name <> '';
    v_err := case
      when v_partner is null then 'bad_partner'
      when exists (select 1 from botdev_user_bonuses z
                    where z.tg_id = p_choice and z.kind = 'partner' and botdev_bonus_live(z)) then 'partner_busy' end;
  end if;
  if v_err is not null then return jsonb_build_object('ok', false, 'error', v_err); end if;

  update botdev_user_bonuses
     set activated_at = now(),
         expires_at = now() + make_interval(hours => hours),   -- null-години = без строку
         choice = case when kind in ('partner','sign') then p_choice else '' end
   where id = p_id returning * into b;
  if b.kind = 'partner' then
    -- Напарнику — такий самий увімкнений бонус.
    insert into botdev_user_bonuses(tg_id, villain_id, kind, name, description, power, charges_left, hours, choice,
                                 activated_at, expires_at)
    values (p_choice, b.villain_id, b.kind, b.name, b.description, b.power, b.charges_left, b.hours, p_tg_id,
            b.activated_at, b.expires_at);
    select display_name into v_me from botdev_users where tg_id = p_tg_id;
  end if;
  return jsonb_build_object('ok', true, 'kind', b.kind, 'name', b.name, 'power', b.power, 'expires_at', b.expires_at,
                            'partner', v_partner, 'me', v_me);
end $$;
revoke all on function botdev_bonus_activate(text, bigint, text) from public, anon, authenticated;

-- Кого можна взяти в напарники: 10 людей, найближчих за балами цього місяця.
create or replace function botdev_bonus_partners(p_tg_id text)
returns table (tg_id text, name text) language sql stable security definer as $$
  with m as (
    select z.tg_id, z.points from botdev_monthly_points z
     where z.month = to_char(now() at time zone 'Europe/Kyiv', 'YYYY-MM')
  )
  select u.tg_id, u.display_name
    from m join botdev_users u on u.tg_id = m.tg_id
   where u.tg_id <> p_tg_id and u.tg_id not like 'web:%' and not coalesce(u.banned, false) and u.display_name <> ''
     and not exists (select 1 from botdev_user_bonuses z
                      where z.tg_id = u.tg_id and z.kind = 'partner' and botdev_bonus_live(z))
   order by abs(m.points - coalesce((select points from m x where x.tg_id = p_tg_id), 0)), u.tg_id
   limit 10;
$$;
revoke all on function botdev_bonus_partners(text) from public, anon, authenticated;

-- Відзнаки для рейтингу: чий титул і в кого який знак.
create or replace function botdev_bonus_marks()
returns table (tg_id text, title text, sign text) language sql stable security definer as $$
  select b.tg_id, max(v.name) filter (where b.kind = 'title'), max(b.choice) filter (where b.kind = 'sign')
    from botdev_user_bonuses b left join botdev_villains v on v.id = b.villain_id
   where b.kind in ('title','sign') and botdev_bonus_live(b)
   group by b.tg_id;
$$;
revoke all on function botdev_bonus_marks() from public, anon, authenticated;

-- Усе про боротьбу для однієї людини одним запитом (бот і сайт).
-- charging — шкода, що вже набрана у відкритих описах і вдарить, коли їх закриють.
create or replace function botdev_villain_state(p_tg_id text)
returns jsonb language sql stable security definer as $$
  with v as (select * from botdev_villains where status = 'active'),
  dmg as (
    select d.tg_id, u.display_name as name, d.damage,
           row_number() over (order by d.damage desc, d.tg_id) as rn
      from botdev_villain_damage d join v on v.id = d.villain_id
      join botdev_users u on u.tg_id = d.tg_id
     where not coalesce(u.banned, false)
  ),
  charge as (
    select u.tg_id, sum(greatest(greatest(u.damage, 0) - u.damage_applied, 0)) as s
      from botdev_description_users u join botdev_descriptions d on d.id = u.description_id
     where d.mode = 'ai_check' and d.enabled and d.closed_at is null and d.purged_at is null
     group by u.tg_id
  )
  select jsonb_build_object(
    'villain', (select jsonb_build_object(
       'name', v.name, 'description', v.description, 'photo', v.photo_file_id, 'hp', v.hp, 'max_hp', v.max_hp) from v),
    'fighters', (select count(*) from dmg),
    'top', coalesce((select jsonb_agg(jsonb_build_object('name', name, 'damage', damage) order by rn) from dmg where rn <= 10), '[]'),
    'my', (select jsonb_build_object('damage', damage, 'place', rn) from dmg where tg_id = p_tg_id),
    'charging', coalesce((select sum(s) from charge), 0),
    'my_charging', coalesce((select s from charge where tg_id = p_tg_id), 0),
    'rewards', coalesce((
       select jsonb_agg(jsonb_build_object('from', x.rank_from, 'to', x.rank_to, 'bonuses', x.names)
                        order by x.rank_from, x.rank_to nulls last)
         from (select r.rank_from, r.rank_to, jsonb_agg(b.name order by r.id) as names
                 from botdev_villain_rewards r join v on v.id = r.villain_id
                 join botdev_bonuses b on b.id = r.bonus_id and b.enabled
                group by r.rank_from, r.rank_to) x), '[]'),
    'defeated', coalesce((
       select jsonb_agg(jsonb_build_object('name', z.name, 'photo', z.photo_file_id, 'at', z.defeated_at,
                'winner', (select u.display_name from botdev_villain_damage d join botdev_users u on u.tg_id = d.tg_id
                            where d.villain_id = z.id and d.rank = 1),
                'my_place', (select d.rank from botdev_villain_damage d where d.villain_id = z.id and d.tg_id = p_tg_id))
              order by z.defeated_at desc)
         from (select * from botdev_villains where status = 'defeated' order by defeated_at desc limit 10) z), '[]'),
    -- Які бонуси взагалі бувають і що вони дають — для пояснень учасникам.
    'catalog', coalesce((
       select jsonb_agg(jsonb_build_object(
                'kind', b.kind, 'name', b.name, 'charges', b.charges, 'hours', b.hours,
                'description', replace(b.description, '{power}', replace(coalesce(trim_scale(b.power)::text, ''), '.', ',')))
              order by b.id)
         from botdev_bonuses b where b.enabled), '[]'),
    -- Спершу ті, що діють, далі — готові до ввімкнення. Використані не показуємо.
    'bonuses', coalesce((
       select jsonb_agg(jsonb_build_object(
                'id', b.id, 'kind', b.kind, 'name', b.name, 'description', b.description,
                'charges', b.charges_left, 'hours', b.hours, 'active', b.activated_at is not null,
                'expires_at', b.expires_at, 'progress', b.progress,
                'choice', case when b.kind = 'partner'
                  then (select u.display_name from botdev_users u where u.tg_id = b.choice) else b.choice end)
              order by b.activated_at nulls last, b.id)
         from botdev_user_bonuses b
        where b.tg_id = p_tg_id and (b.activated_at is null or botdev_bonus_live(b))), '[]'));
$$;
revoke all on function botdev_villain_state(text) from public, anon, authenticated;

-- ---- Адмінка ----

create or replace function botdev_villain_admin()
returns jsonb language sql stable security definer as $$
  select jsonb_build_object(
    'villains', coalesce((
      select jsonb_agg(jsonb_build_object(
               'id', v.id, 'name', v.name, 'description', v.description, 'photo', v.photo_file_id,
               'max_hp', v.max_hp, 'hp', v.hp, 'status', v.status,
               'started_at', v.started_at, 'defeated_at', v.defeated_at,
               'fighters', (select count(*) from botdev_villain_damage d where d.villain_id = v.id),
               'hits', (select count(*) from botdev_villain_hits h where h.villain_id = v.id),
               'top', coalesce((select jsonb_agg(jsonb_build_object('name', t.display_name, 'damage', t.damage) order by t.damage desc)
                         from (select u.display_name, d.damage from botdev_villain_damage d join botdev_users u on u.tg_id = d.tg_id
                                where d.villain_id = v.id order by d.damage desc limit 10) t), '[]'),
               'rewards', coalesce((select jsonb_agg(jsonb_build_object('from', r.rank_from, 'to', r.rank_to, 'bonus_id', r.bonus_id)
                                             order by r.rank_from, r.id)
                             from botdev_villain_rewards r where r.villain_id = v.id), '[]'))
             order by v.status = 'defeated', v.status <> 'active', v.defeated_at desc nulls last, v.ord, v.id)
        from botdev_villains v), '[]'),
    'bonuses', coalesce((
      select jsonb_agg(to_jsonb(b) || jsonb_build_object(
               'in_rewards', exists (select 1 from botdev_villain_rewards r where r.bonus_id = b.id),
               'issued', (select count(*) from botdev_user_bonuses u where u.bonus_id = b.id)) order by b.id)
        from botdev_bonuses b), '[]'),
    -- Орієнтир для здоров'я: скільки шкоди в середньому дає одна закрита справа.
    'done_cases', (select coalesce(sum(done_cases + archived_done), 0) from botdev_descriptions where mode = 'ai_check'),
    'damage', (select coalesce(sum(greatest(u.damage, 0)), 0)
                 from botdev_description_users u join botdev_descriptions d on d.id = u.description_id where d.mode = 'ai_check'),
    'charging', (select coalesce(sum(greatest(greatest(u.damage, 0) - u.damage_applied, 0)), 0)
                   from botdev_description_users u join botdev_descriptions d on d.id = u.description_id
                  where d.mode = 'ai_check' and d.enabled and d.closed_at is null and d.purged_at is null));
$$;
revoke all on function botdev_villain_admin() from public, anon, authenticated;

-- Створити чи змінити поганця разом із нагородами. Зміна здоров'я того, з ким уже
-- б'ються, зсуває залишок на ту саму різницю.
create or replace function botdev_villain_save(p jsonb)
returns jsonb language plpgsql security definer as $$
declare v botdev_villains; v_max numeric := (p->>'max_hp')::numeric; v_hp numeric;
begin
  if p->>'id' is null then
    insert into botdev_villains(name, max_hp, hp, ord)
      values (p->>'name', v_max, v_max, (select coalesce(max(ord), 0) + 1 from botdev_villains))
      returning * into v;
  else
    select * into v from botdev_villains where id = (p->>'id')::bigint for update;
    if not found then return jsonb_build_object('ok', false, 'error', 'not_found'); end if;
    if v.status = 'defeated' then return jsonb_build_object('ok', false, 'error', 'defeated'); end if;
  end if;
  v_hp := v.hp + v_max - v.max_hp;
  if v_hp <= 0 then return jsonb_build_object('ok', false, 'error', 'low_hp'); end if;
  update botdev_villains
     set name = p->>'name', description = coalesce(p->>'description', ''),
         photo_file_id = coalesce(p->>'photo', ''), max_hp = v_max, hp = v_hp
   where id = v.id;
  delete from botdev_villain_rewards where villain_id = v.id;
  insert into botdev_villain_rewards(villain_id, rank_from, rank_to, bonus_id)
  select v.id, x."from", x."to", x.bonus_id
    from jsonb_to_recordset(coalesce(p->'rewards', '[]')) as x("from" int, "to" int, bonus_id bigint);
  return jsonb_build_object('ok', true, 'id', v.id);
end $$;
revoke all on function botdev_villain_save(jsonb) from public, anon, authenticated;

-- Почати боротьбу (коли активного немає). Далі наступний виходить сам.
create or replace function botdev_villain_start(p_id bigint)
returns jsonb language plpgsql security definer as $$
begin
  if exists (select 1 from botdev_villains where status = 'active') then
    return jsonb_build_object('ok', false, 'error', 'has_active');
  end if;
  update botdev_villains set status = 'active', started_at = now() where id = p_id and status = 'queued';
  if not found then return jsonb_build_object('ok', false, 'error', 'not_found'); end if;
  return jsonb_build_object('ok', true);
end $$;
revoke all on function botdev_villain_start(bigint) from public, anon, authenticated;

-- Черга поганців: порядок ids.
create or replace function botdev_villain_order(p_ids bigint[])
returns jsonb language sql security definer as $$
  update botdev_villains v set ord = x.n
    from unnest(p_ids) with ordinality as x(id, n) where v.id = x.id and v.status = 'queued';
  select jsonb_build_object('ok', true);
$$;
revoke all on function botdev_villain_order(bigint[]) from public, anon, authenticated;

create or replace function botdev_villain_delete(p_id bigint)
returns jsonb language plpgsql security definer as $$
begin
  delete from botdev_villains where id = p_id and status = 'queued';
  if not found then return jsonb_build_object('ok', false, 'error', 'not_queued'); end if;
  return jsonb_build_object('ok', true);
end $$;
revoke all on function botdev_villain_delete(bigint) from public, anon, authenticated;

create or replace function botdev_bonus_save(p jsonb)
returns jsonb language plpgsql security definer as $$
declare v_id bigint := (p->>'id')::bigint;
begin
  if v_id is null then
    insert into botdev_bonuses(kind, name) values (p->>'kind', p->>'name') returning id into v_id;
  end if;
  update botdev_bonuses
     set kind = p->>'kind', name = p->>'name', description = coalesce(p->>'description', ''),
         power = (p->>'power')::numeric, charges = (p->>'charges')::int, hours = (p->>'hours')::int,
         enabled = coalesce((p->>'enabled')::boolean, true)
   where id = v_id;
  if not found then return jsonb_build_object('ok', false, 'error', 'not_found'); end if;
  return jsonb_build_object('ok', true, 'id', v_id);
end $$;
revoke all on function botdev_bonus_save(jsonb) from public, anon, authenticated;

create or replace function botdev_bonus_delete(p_id bigint)
returns jsonb language plpgsql security definer as $$
begin
  if exists (select 1 from botdev_villain_rewards where bonus_id = p_id) then
    return jsonb_build_object('ok', false, 'error', 'in_rewards');
  end if;
  delete from botdev_bonuses where id = p_id;
  return jsonb_build_object('ok', true);
end $$;
revoke all on function botdev_bonus_delete(bigint) from public, anon, authenticated;

-- Нарахувати бали за закриту справу. Правила (показуємо учасникам у боті й на сайті):
--   edit    — скільки помилок було до людини мінус скільки лишилося після неї;
--             якщо ШІ нічого не прочитав — не більше 10 за справу;
--   ok      — +1, якщо цей текст і став фінальним; інакше −1 за пропущену помилку, до −10;
--   no_case — +1, якщо підтвердилось, що це не справа; інакше −10;
--   якщо справу визнано «не справою»: edit = 0, ok = −10.
-- Для ще не закритої справи рахує так, ніби поточний текст уже фінальний.
create or replace function botdev_ai_points(p_case_id text)
returns table (tg_id text, pts numeric) language plpgsql stable security definer as $$
declare
  v_fields int[]; v_is_case boolean;
  v_final jsonb; v_cur jsonb; v_cur_dist int; v_new_dist int;
  v_blank boolean;   -- ШІ не прочитав жодного поля, за яке дають бали
  k record;
begin
  select x.scored_fields, c.is_case,
         coalesce(c.answers, t.answers, '[]'::jsonb), coalesce(t.answers, '[]'::jsonb)
    into v_fields, v_is_case, v_final, v_cur
    from botdev_ai_cases c
    join botdev_descriptions x on x.id = c.description_id
    left join botdev_ai_texts t on t.id = c.text_id
   where c.case_id = p_case_id;

  v_blank := botdev_ai_dist('[]'::jsonb, v_cur, v_fields) = 0;
  v_cur_dist := botdev_ai_dist(v_cur, v_final, v_fields);
  for k in select z.tg_id, z.kind, z.answers from botdev_ai_checks z
            where z.case_id = p_case_id and z.kind <> 'skip' order by z.seq
  loop
    if k.kind = 'edit' then
      v_new_dist := botdev_ai_dist(k.answers, v_final, v_fields);
      pts := case when v_is_case then v_cur_dist - v_new_dist else 0 end;
      if v_blank then pts := least(pts, 10); end if;
      v_cur_dist := v_new_dist;
    elsif k.kind = 'ok' then
      pts := case when not v_is_case then -10
                  when v_cur_dist = 0 then 1
                  else -least(v_cur_dist, 10) end;
    else
      pts := case when v_is_case then -10 else 1 end;
    end if;
    tg_id := k.tg_id;
    return next;
  end loop;
end $$;
revoke all on function botdev_ai_points(text) from public, anon, authenticated;

-- Записати бали закритої справи. Повертає тих, хто щойно перетнув чергову сотню
-- місячних балів: їм бот довантажує збіги за ключовими словами.
drop function if exists botdev_ai_settle(text);   -- раніше нічого не повертала
create or replace function botdev_ai_settle(p_case_id text)
returns text[] language plpgsql security definer as $$
declare
  v_desc bigint; u record; v_now numeric; v_crossed text[] := '{}'; v_pts numeric; v_dmg numeric;
  v_month text := to_char(now() at time zone 'Europe/Kyiv', 'YYYY-MM');
begin
  select description_id into v_desc from botdev_ai_cases where case_id = p_case_id;
  update botdev_ai_checks k set points = p.pts
    from botdev_ai_points(p_case_id) p
   where k.case_id = p_case_id and k.tg_id = p.tg_id;

  -- Рахунки оновлюємо в порядку tg_id, щоб два закриття не заблокували одне одного.
  for u in
    select k2.tg_id, k2.points, k2.kind, k2.bonus_ids, coalesce(bu.display_name, '') as display_name,
           exists (select 1 from botdev_ai_checks z
                    where z.case_id = p_case_id and z.seq = k2.seq - 1 and z.kind = 'ok') as after_ok
      from botdev_ai_checks k2 left join botdev_users bu on bu.tg_id = k2.tg_id
     where k2.case_id = p_case_id and k2.kind <> 'skip' and (k2.points <> 0 or k2.bonus_ids is not null)
     order by k2.tg_id
  loop
    v_pts := u.points;
    v_dmg := u.points;
    if u.bonus_ids is not null then
      select o_points, o_damage into v_pts, v_dmg
        from botdev_bonus_apply(u.bonus_ids, u.kind, u.points, u.after_ok);
      if v_dmg <> u.points or v_pts <> u.points then
        update botdev_ai_checks set points = v_pts, damage = case when v_dmg <> v_pts then v_dmg end
         where case_id = p_case_id and tg_id = u.tg_id;
      end if;
    end if;
    if v_pts <> 0 then
      perform botdev_inc_total_points(u.tg_id, v_pts);
      v_now := botdev_inc_monthly(v_month, u.tg_id, v_pts, u.display_name);
      if floor(v_now / 100) > floor((v_now - v_pts) / 100) then
        v_crossed := v_crossed || u.tg_id;
      end if;
    end if;
    update botdev_description_users set points = points + v_pts, damage = damage + v_dmg
     where description_id = v_desc and tg_id = u.tg_id;
  end loop;
  return v_crossed;
end $$;
revoke all on function botdev_ai_settle(text) from public, anon, authenticated;

-- «Мої бали»: непідтверджені бали й останні перевірені справи людини.
create or replace function botdev_ai_my(p_tg_id text)
returns jsonb language sql stable security definer as $$
  with mine as (
    select k.case_id, k.seq, k.kind, k.points, k.damage, k.at
      from botdev_ai_checks k
     where k.tg_id = p_tg_id and k.kind <> 'skip'
  ),
  pend as (
    select m.case_id from mine m join botdev_ai_cases c on c.case_id = m.case_id
     where c.status = 'open'
  ),
  last as (
    select m.*, c.is_case, c.answers as final, c.text_id, c.description_id
      from mine m join botdev_ai_cases c on c.case_id = m.case_id
     where c.status = 'done' order by m.at desc limit 10
  )
  select jsonb_build_object(
    'pending_cases', (select count(*) from pend),
    'pending_points', coalesce((select sum(p.pts) from pend, lateral botdev_ai_points(pend.case_id) p
                                 where p.tg_id = p_tg_id), 0),
    'recent', coalesce((
      select jsonb_agg(jsonb_build_object(
               'archive', x.archive, 'fund', x.fund, 'opys', x.opys,
               'kind', l.kind, 'points', l.points, 'damage', l.damage, 'is_case', l.is_case,
               'questions', x.questions,
               'final', coalesce(l.final, t.answers, '[]'::jsonb),
               -- Текст, під яким людина підписалася.
               'mine', coalesce((select e.answers from botdev_ai_checks e
                                  where e.case_id = l.case_id and e.kind = 'edit' and e.seq <= l.seq
                                  order by e.seq desc limit 1), t.answers, '[]'::jsonb)
             ) order by l.at desc)
        from last l
        join botdev_descriptions x on x.id = l.description_id
        left join botdev_ai_texts t on t.id = l.text_id), '[]'::jsonb));
$$;
revoke all on function botdev_ai_my(text) from public, anon, authenticated;

-- Прийняти дію людини і (якщо p_next) одразу видати наступну справу.
-- p_kind: ok | edit | no_case | skip. p_version — версія тексту, яку людина бачила.
-- result: accepted — зараховано; duplicate — вже відповідала; closed — справу вже
-- закрито; stale — текст за цей час змінив хтось інший; empty — порожній текст;
-- blank — є поле, яке не заповнили й не позначили порожнім;
-- gone — справи чи опису вже немає. Не accepted = у базі нічого не змінилось.
create or replace function botdev_ai_submit(
  p_case_id text,
  p_tg_id text,
  p_kind text,
  p_answers jsonb,
  p_version int,
  p_source text default 'bot',
  p_next boolean default true,
  p_lock_minutes int default 30,
  p_description_id bigint default null
) returns jsonb language plpgsql security definer as $$
declare
  c botdev_ai_cases; d botdev_descriptions;
  v_cur jsonb; v_new jsonb; v_kind text := p_kind; v_result text := 'accepted';
  v_clean int; v_closed boolean := false; v_desc_closed boolean := false;
  v_crossed text[] := '{}'; v_bonuses bigint[]; v_strike jsonb;
  v_hour int := extract(hour from now() at time zone 'Europe/Kyiv');
begin
  if p_kind not in ('ok','edit','no_case','skip') then
    raise exception 'botdev_ai_submit: unknown kind %', p_kind;
  end if;

  select * into c from botdev_ai_cases where case_id = p_case_id for update;
  if found then
    select * into d from botdev_descriptions where id = c.description_id;
  end if;

  if c.case_id is null or not d.enabled then
    v_result := 'gone';
  elsif exists (select 1 from botdev_ai_checks where case_id = p_case_id and tg_id = p_tg_id) then
    v_result := 'duplicate';
  elsif c.status = 'done' then
    v_result := 'closed';
  elsif p_kind <> 'skip' and c.version is distinct from p_version then
    v_result := 'stale';
  end if;

  if v_result = 'accepted' and p_kind = 'skip' then
    insert into botdev_ai_checks(case_id, tg_id, kind, source) values (p_case_id, p_tg_id, 'skip', p_source);
  elsif v_result = 'accepted' then
    select coalesce(c.answers, t.answers, '[]'::jsonb) into v_cur
      from (select 1) one left join botdev_ai_texts t on t.id = c.text_id;
    v_new := v_cur;
    if p_kind = 'edit' then
      v_new := coalesce(p_answers, '[]'::jsonb);
      -- Змінили тільки регістр, пробіли, розділові знаки чи коментар → «Усе вірно»,
      -- але сам текст зберігаємо.
      if botdev_ai_dist(v_cur, v_new, d.scored_fields) = 0 then v_kind := 'ok'; end if;
    end if;

    if v_kind in ('ok','edit') and botdev_ai_dist('[]'::jsonb, v_new, d.scored_fields) = 0 then
      v_result := 'empty';
    elsif v_kind in ('ok','edit') and botdev_ai_blank(d.questions, v_new) then
      v_result := 'blank';
    else
      v_clean := case
        when v_kind = 'edit' then 0
        when (v_kind = 'ok') = c.is_case then c.clean_count + 1   -- та сама думка, що й попередня
        else 1
      end;
      v_closed := v_clean >= d.needed_checks;
      -- Бонуси, що діють саме зараз: справу можуть закрити й тоді, коли їхній час мине.
      v_bonuses := array(
        select b.id from botdev_user_bonuses b
         where b.tg_id = p_tg_id and botdev_bonus_live(b)
           and case b.kind
                 when 'title'  then false
                 when 'sign'   then false
                 when 'hunter' then false
                 when 'first_trace' then c.checks_count = 0
                 when 'night_watch' then v_hour >= 20 or v_hour < 8
                 when 'finish_line' then d.done_cases >= 0.9 * d.total_cases
                 else true end);
      insert into botdev_ai_checks(case_id, tg_id, seq, kind, answers, source, bonus_ids)
        values (p_case_id, p_tg_id, c.checks_count + 1, v_kind,
                case when v_kind = 'edit' then v_new end, p_source, nullif(v_bonuses, '{}'));
      -- «Мисливець» витрачає заряд за кожну перевірену справу.
      update botdev_user_bonuses b set charges_left = charges_left - 1
       where b.tg_id = p_tg_id and b.kind = 'hunter' and b.charges_left is not null and botdev_bonus_live(b);
      update botdev_ai_cases
         set answers      = case when v_new is distinct from v_cur then v_new else answers end,
             version      = version + (case when v_new is distinct from v_cur then 1 else 0 end),
             is_case      = (v_kind <> 'no_case'),
             clean_count  = v_clean,
             checks_count = checks_count + 1,
             status       = case when v_closed then 'done' else 'open' end,
             done_at      = case when v_closed then now() end
       where case_id = p_case_id;
      insert into botdev_description_users(description_id, tg_id, checks) values (d.id, p_tg_id, 1)
        on conflict (description_id, tg_id) do update set checks = botdev_description_users.checks + 1;
      perform botdev_inc_daily(p_tg_id, (now() at time zone 'Europe/Kyiv')::date);

      if v_closed then
        v_crossed := botdev_ai_settle(p_case_id);
        update botdev_descriptions
           set done_cases = done_cases + 1,
               not_cases  = not_cases + (case when v_kind = 'no_case' then 1 else 0 end),
               closed_at  = case when done_cases + 1 >= total_cases then now() end
         where id = d.id
         returning closed_at is not null into v_desc_closed;
        if v_desc_closed then v_strike := botdev_villain_strike(d.id); end if;
      end if;
    end if;
  end if;

  -- Не все заповнено — справа лишається за людиною, щоб вона могла це дописати.
  if v_result not in ('empty', 'blank') then
    update botdev_ai_cases set locked_by = '', locked_until = null
     where case_id = p_case_id and locked_by = p_tg_id;
    -- Відповіли на сайті — картка цієї справи в боті теж більше не «відкрита».
    delete from botdev_sessions where tg_id = p_tg_id and case_id = p_case_id and mode = 'ai_check';
  end if;
  if v_result = 'accepted' then
    update botdev_users set consecutive_misses = 0 where tg_id = p_tg_id and consecutive_misses <> 0;
  end if;

  return jsonb_build_object(
    'result', v_result,
    'kind', v_kind,
    'case_closed', v_closed,
    -- Закрита справа з фінальним текстом — для сповіщень за ключовими словами.
    'final', case when v_closed and v_kind <> 'no_case' then botdev_ai_case_json(p_case_id) end,
    'crossed', to_jsonb(v_crossed),
    'description_closed', case when v_desc_closed then
      jsonb_build_object('id', d.id, 'archive', d.archive, 'fund', d.fund, 'opys', d.opys,
                         'total', d.total_cases) end,
    -- Удар поганцю (лише коли закрито весь опис).
    'strike', v_strike,
    -- Повторне натискання нової справи не видає.
    'next', case when p_next and v_result not in ('empty', 'blank', 'duplicate')
      then botdev_ai_next(p_tg_id, p_lock_minutes, p_description_id, p_source) end
  );
end $$;
revoke all on function botdev_ai_submit(text, text, text, jsonb, int, text, boolean, int, bigint) from public, anon, authenticated;

-- Шапка сайту одним запитом: ім'я, бали, місце цього місяця, зроблене сьогодні.
create or replace function botdev_site_me(p_tg_id text)
returns jsonb language sql stable security definer as $$
  with m as (
    select tg_id, points from botdev_monthly_points
     where month = to_char(now() at time zone 'Europe/Kyiv', 'YYYY-MM')
  ),
  mine as (select coalesce((select points from m where tg_id = p_tg_id), 0) as points,
                  exists (select 1 from m where tg_id = p_tg_id) as listed)
  select jsonb_build_object(
    'name', u.display_name,
    'paused', u.status = 'paused',
    'banned', coalesce(u.banned, false),
    'total', u.total_points,
    'month', mine.points,
    'rank', case when mine.listed
      then (select count(*) + 1 from m
             where m.points > mine.points or (m.points = mine.points and m.tg_id < p_tg_id))
      else (select count(*) + 1 from m) end,
    'users', (select count(*) from m),
    'today', coalesce((select d.count from botdev_daily_scores d
                        where d.tg_id = p_tg_id
                          and d.date_kyiv = (now() at time zone 'Europe/Kyiv')::date), 0),
    'villain', (select jsonb_build_object('name', v.name, 'hp', v.hp, 'max_hp', v.max_hp)
                  from botdev_villains v where v.status = 'active'),
    -- Бонуси, які людина ще не ввімкнула.
    'ready', (select count(*) from botdev_user_bonuses b where b.tg_id = p_tg_id and b.activated_at is null))
    from botdev_users u, mine
   where u.tg_id = p_tg_id;
$$;
revoke all on function botdev_site_me(text) from public, anon, authenticated;

-- ---------- Видалення вивантажених описів ----------

-- Добір справ одного опису + усе, що читають агрегати (прогрес, прогноз, реєстр):
-- вони беруть дані з індексу, а не з усієї таблиці. На проді повний скан botdev_cases
-- (79 МБ) триває 5–7 с, а PostgREST обриває запит на 8-й секунді.
create index if not exists idx_botdev_cases_desc on botdev_cases(archive, fund, opys)
  include (status, mode, confirmations_count, submissions_count, target_submissions, created_at, updated_at);

-- Позначити опис вивантаженим (кнопка експорту в адмінці).
create or replace function botdev_description_mark_exported(p_archive text, p_fund text, p_opys text)
returns void language sql security definer as $$
  insert into botdev_descriptions(archive, fund, opys, mode, enabled, exported_at)
  values (p_archive, p_fund, p_opys,
          coalesce((select mode from botdev_cases
                     where archive = p_archive and fund = p_fund and opys = p_opys limit 1), 'ai_check'),
          exists (select 1 from botdev_cases where archive = p_archive and fund = p_fund and opys = p_opys),
          now())
  on conflict (archive, fund, opys) do update set exported_at = now();
$$;
revoke all on function botdev_description_mark_exported(text, text, text) from public, anon, authenticated;

-- Список описів для адмінки: живі справи + підсумки видалених.
drop function if exists botdev_description_registry();   -- змінювався перелік колонок
create or replace function botdev_description_registry()
returns table (
  id bigint, archive text, fund text, opys text, mode text,
  enabled boolean, needed_checks int,
  -- ШІ-тексти опису, скільки з них зв'язано зі справами і скільки зв'язків треба звірити.
  texts int, linked int, doubtful int,
  -- live_cases — скільки ще лежить у базі (0 у видаленого опису).
  total_cases int, live_cases int, open_cases int, not_cases int, pending_points numeric,
  created_at timestamptz, exported_at timestamptz, purged_at timestamptz,
  expected_cases int   -- скільки справ має бути після заливки; null — не знаємо
) language sql security definer as $$
  with pend as (
    select c.archive, c.fund, c.opys, sum(k.points) as p
      from botdev_case_confirmations k join botdev_cases c on c.case_id = k.case_id
     where k.points_status = 'unconfirmed' and c.status = 'done'
     group by c.archive, c.fund, c.opys
  ),
  live as (
    select c.archive, c.fund, c.opys, max(c.mode) as mode, count(*)::int as total,
           (count(*) filter (where c.status <> 'done'))::int as open,
           min(c.created_at) as created_at
      from botdev_cases c
     group by c.archive, c.fund, c.opys
  ),
  tx as (select description_id, count(*)::int as n from botdev_ai_texts group by description_id),
  lk as (
    select description_id, count(text_id)::int as n,
           (count(*) filter (where link_kind in ('weak','order')))::int as doubtful
      from botdev_ai_cases group by description_id
  )
  select d.id, coalesce(l.archive, d.archive), coalesce(l.fund, d.fund), coalesce(l.opys, d.opys),
         coalesce(l.mode, d.mode),
         coalesce(d.enabled, true), coalesce(d.needed_checks, 0),
         coalesce(tx.n, 0), coalesce(lk.n, 0), coalesce(lk.doubtful, 0),
         coalesce(l.total, 0) + coalesce(d.total_cases, 0) + coalesce(d.archived_total, 0),
         coalesce(l.total, 0) + coalesce(d.total_cases, 0),
         coalesce(l.open, 0) + coalesce(d.total_cases - d.done_cases, 0),
         coalesce(d.not_cases, 0) + coalesce(d.archived_not_cases, 0),
         coalesce(pend.p, 0),
         least(l.created_at, d.created_at), d.exported_at, d.purged_at, d.expected_cases
    from live l
    full join botdev_descriptions d
      on d.archive = l.archive and d.fund = l.fund and d.opys = l.opys
    left join pend on pend.archive = l.archive and pend.fund = l.fund and pend.opys = l.opys
    left join tx on tx.description_id = d.id
    left join lk on lk.description_id = d.id
   order by 16 desc;
$$;
revoke all on function botdev_description_registry() from public, anon, authenticated;

-- Видалити порцію справ опису (викликати, доки remaining > 0). Кожна порція
-- атомарно переносить свої підсумки в реєстр, тож прогрес, графік і лічильники
-- людей правильні в будь-який момент, навіть якщо видалення перервали.
-- Порції — бо PostgREST обмежує запит 8 секундами.
create or replace function botdev_description_purge(p_archive text, p_fund text, p_opys text, p_limit int default 500)
returns jsonb language plpgsql security definer as $$
declare
  d botdev_descriptions; ids text[]; ai_ids text[];
  v_total int; v_nots int; v_credited numeric := 0; v_left int; r record;
begin
  select * into d from botdev_descriptions
   where archive = p_archive and fund = p_fund and opys = p_opys for update;
  if not found or d.exported_at is null then
    return jsonb_build_object('ok', false, 'error', 'not_exported');
  end if;
  if exists (select 1 from botdev_cases where archive = p_archive and fund = p_fund and opys = p_opys and status <> 'done')
     or exists (select 1 from botdev_ai_cases where description_id = d.id and status <> 'done') then
    return jsonb_build_object('ok', false, 'error', 'not_done');
  end if;

  ids := array(select case_id from botdev_cases
                where archive = p_archive and fund = p_fund and opys = p_opys
                order by case_id limit p_limit);
  ai_ids := array(select case_id from botdev_ai_cases where description_id = d.id
                   order by case_id limit greatest(p_limit - cardinality(ids), 0));
  v_total := cardinality(ids) + cardinality(ai_ids);

  -- Завислі «непідтверджені» бали: людина відповіла вже після закриття справи.
  for r in
    select tg_id, sum(points) as p from botdev_case_confirmations
     where case_id = any(ids) and points_status = 'unconfirmed' and points is not null
     group by tg_id order by tg_id
  loop
    perform botdev_inc_total_points(r.tg_id, r.p);
    v_credited := v_credited + r.p;
  end loop;

  -- Внесок людей (для ai_check він уже порахований під час перевірки).
  insert into botdev_description_users(description_id, tg_id, checks, points)
  select d.id, e.tg_id, count(*), coalesce(sum(e.p), 0)
    from (
      select tg_id, case when points_status = 'forfeited' then 0 else points end as p
        from botdev_case_confirmations where case_id = any(ids)
      union all
      select tg_id, null from botdev_submissions where case_id = any(ids)
    ) e
   group by e.tg_id
  on conflict (description_id, tg_id) do update
    set checks = botdev_description_users.checks + excluded.checks,
        points = botdev_description_users.points + excluded.points;

  -- Активність по днях.
  insert into botdev_activity_archive(day, cases, closed)
  select x.day, sum(x.cases), sum(x.closed)
    from (
      select e.day, count(distinct e.case_id)::int as cases, 0 as closed
        from (
          select (at at time zone 'Europe/Kyiv')::date as day, case_id from botdev_case_confirmations where case_id = any(ids)
          union all
          select (submitted_at at time zone 'Europe/Kyiv')::date, case_id from botdev_submissions where case_id = any(ids)
          union all
          select (at at time zone 'Europe/Kyiv')::date, case_id from botdev_ai_checks where case_id = any(ai_ids) and kind <> 'skip'
        ) e group by e.day
      union all
      select (updated_at at time zone 'Europe/Kyiv')::date, 0, count(*)::int from botdev_cases where case_id = any(ids) group by 1
      union all
      select (done_at at time zone 'Europe/Kyiv')::date, 0, count(*)::int from botdev_ai_cases where case_id = any(ai_ids) group by 1
    ) x
   group by x.day
  on conflict (day) do update
    set cases = botdev_activity_archive.cases + excluded.cases,
        closed = botdev_activity_archive.closed + excluded.closed;

  select count(*)::int into v_nots from botdev_ai_cases where case_id = any(ai_ids) and not is_case;

  delete from botdev_case_confirmations where case_id = any(ids);
  delete from botdev_submissions        where case_id = any(ids);
  delete from botdev_skipped            where case_id = any(ids);
  delete from botdev_keyword_matches    where case_id = any(ids || ai_ids);
  delete from botdev_sessions           where case_id = any(ids || ai_ids);
  delete from botdev_cases              where case_id = any(ids);
  delete from botdev_ai_cases           where case_id = any(ai_ids);   -- botdev_ai_checks — каскадом

  v_left := (select count(*) from botdev_cases where archive = p_archive and fund = p_fund and opys = p_opys)
          + (select count(*) from botdev_ai_cases where description_id = d.id);
  if v_left = 0 then
    delete from botdev_ai_texts where description_id = d.id;
  end if;
  update botdev_descriptions
     set archived_total     = archived_total + v_total,
         archived_done      = archived_done + v_total,
         archived_not_cases = archived_not_cases + v_nots,
         total_cases        = total_cases - cardinality(ai_ids),
         done_cases         = done_cases - cardinality(ai_ids),
         not_cases          = not_cases - v_nots,
         enabled            = false,
         expected_cases     = null,
         purged_at          = case when v_left = 0 then coalesce(purged_at, now()) end
   where id = d.id;

  return jsonb_build_object('ok', true, 'deleted', v_total, 'remaining', v_left, 'credited', v_credited);
end $$;
revoke all on function botdev_description_purge(text, text, text, int) from public, anon, authenticated;

-- ---------- Агрегати, що враховують видалені описи й ШІ-перевірку ----------

-- Прогрес по описах. p_target — глобальний дефолт порогу; per-справа
-- target_submissions має пріоритет.
create or replace function botdev_description_progress(p_target int)
returns table (
  archive text,
  fund text,
  opys text,
  earliest_created_at timestamptz,
  total_cases bigint,
  done_cases bigint,
  capped_sum bigint
) language sql security definer as $$
  with u as (
    select
      c.archive, c.fund, c.opys,
      min(c.created_at) as created_at,
      count(*) as total,
      count(*) filter (
        where c.status = 'done'
           or (c.mode = 'collaborative' and c.confirmations_count >= coalesce(c.target_submissions, p_target))
           or (c.mode <> 'collaborative' and c.submissions_count >= coalesce(c.target_submissions, p_target))
      ) as done,
      sum(least(
        case when c.mode = 'collaborative' then c.confirmations_count else c.submissions_count end,
        coalesce(c.target_submissions, p_target)
      )) as capped
    from botdev_cases c
    -- Прихований опис учасникам не показуємо. Вивантажений лишається (його видаляють).
    where not exists (select 1 from botdev_descriptions h
                       where h.archive = c.archive and h.fund = c.fund and h.opys = c.opys
                         and not h.enabled and h.exported_at is null)
    group by c.archive, c.fund, c.opys
    union all
    select d.archive, d.fund, d.opys, d.created_at,
           d.archived_total + (case when v.shown then d.total_cases else 0 end),
           d.archived_done + (case when v.shown then d.done_cases else 0 end),
           (d.archived_done + (case when v.shown then d.done_cases else 0 end)) * p_target
      from botdev_descriptions d
      cross join lateral (select d.enabled or d.exported_at is not null as shown) v
     where d.archived_total > 0 or (v.shown and d.total_cases > 0)
  )
  select u.archive, u.fund, u.opys, min(u.created_at),
         sum(u.total)::bigint, sum(u.done)::bigint, sum(u.capped)::bigint
    from u
   group by u.archive, u.fund, u.opys;
$$;
revoke all on function botdev_description_progress(int) from public, anon, authenticated;

-- Агрегати для прогнозу завершення фонду. Числа фонду (усього описів, готово поза
-- ботом) — у конфігу, ETA-дату рахує API (computeFundEtaFromStats). Прогноз у
-- СПРАВАХ, а не в описах (описи — від 7 до 5000+ справ).
--
-- fully_done_by_bot    — описів, де ВСІ справи done.
-- descriptions_known   — описів у боті загалом; cases_known — справ у них.
-- open_remaining_cases — скільки справ ще не done у незакритих описах.
-- done_cases_short/long — done-справ за p_short_days / p_long_days (темп бота).
create or replace function botdev_fund_eta_stats_v2(p_target int, p_short_days int, p_long_days int)
returns table (
  fully_done_by_bot int,
  descriptions_known int,
  cases_known bigint,
  open_remaining_cases bigint,
  done_cases_short bigint,
  done_cases_long bigint
)
language sql security definer as $$
  -- Один скан botdev_cases на обидві частини; описи злиті тут так само, як у
  -- botdev_description_progress.
  with c as materialized (
    select archive, fund, opys, updated_at,
      (status = 'done'
        or (mode = 'collaborative' and confirmations_count >= coalesce(target_submissions, p_target))
        or (mode <> 'collaborative' and submissions_count >= coalesce(target_submissions, p_target))
      ) as is_done
    from botdev_cases c0
    where not exists (select 1 from botdev_descriptions h
                       where h.archive = c0.archive and h.fund = c0.fund and h.opys = c0.opys
                         and not h.enabled and h.exported_at is null)
  ),
  per_desc as (
    select sum(u.total)::bigint as total_cases, sum(u.done)::bigint as done_cases
      from (
        select archive, fund, opys, count(*) as total, count(*) filter (where is_done) as done
          from c group by archive, fund, opys
        union all
        select d.archive, d.fund, d.opys,
               d.archived_total + (case when v.shown then d.total_cases else 0 end),
               d.archived_done + (case when v.shown then d.done_cases else 0 end)
          from botdev_descriptions d
          cross join lateral (select d.enabled or d.exported_at is not null as shown) v
         where d.archived_total > 0 or (v.shown and d.total_cases > 0)
      ) u
     group by u.archive, u.fund, u.opys
  ),
  closed as (
    select updated_at as at, 1 as n from c
     where is_done and updated_at > now() - make_interval(days => p_long_days)
    union all
    select done_at, 1 from botdev_ai_cases
     where status = 'done' and done_at > now() - make_interval(days => p_long_days)
    union all
    select (day + 1)::timestamp at time zone 'Europe/Kyiv', closed from botdev_activity_archive
     where day >= (now() at time zone 'Europe/Kyiv')::date - p_long_days
  )
  select
    (select count(*)::int from per_desc where done_cases = total_cases),
    (select count(*)::int from per_desc),
    (select coalesce(sum(total_cases), 0)::bigint from per_desc),
    (select coalesce(sum(total_cases - done_cases), 0)::bigint from per_desc where done_cases < total_cases),
    (select coalesce(sum(n), 0)::bigint from closed where at > now() - make_interval(days => p_short_days)),
    (select coalesce(sum(n), 0)::bigint from closed where at > now() - make_interval(days => p_long_days));
$$;
revoke all on function botdev_fund_eta_stats_v2(int, int, int) from public, anon, authenticated;

-- Унікальні справи/користувачі за вікно [p_start, p_end) — «сьогодні».
create or replace function botdev_today_activity(p_start timestamptz, p_end timestamptz)
returns table (cases bigint, users bigint)
language sql security definer as $$
  with ev as (
    select case_id, tg_id as actor from botdev_submissions
      where submitted_at >= p_start and submitted_at < p_end
    union all
    select case_id, tg_id as actor from botdev_case_confirmations
      where at >= p_start and at < p_end
    union all
    select case_id, tg_id as actor from botdev_ai_checks
      where at >= p_start and at < p_end and kind <> 'skip'
  )
  select count(distinct nullif(case_id, '')) as cases,
         count(distinct nullif(actor, ''))   as users
  from ev;
$$;
revoke all on function botdev_today_activity(timestamptz, timestamptz) from public, anon, authenticated;

-- Активність по днях за вікно [p_start, p_end), згрупована по даті в таймзоні p_tz.
-- p_source: 'telegram' = сабміти+collab+ШІ-перевірка; 'web' = стара веб-перевірка;
-- 'all' = обидва. Повертає лише непорожні дні — нульові дні добиває JS.
-- Дні видалених описів — з botdev_activity_archive, а люди за ці дні — з
-- botdev_daily_scores (там рядок на людину на день).
create or replace function botdev_daily_activity(
  p_start  timestamptz,
  p_end    timestamptz,
  p_tz     text,
  p_source text
)
returns table (day date, cases bigint, users bigint)
language sql security definer as $$
  with ev as (
    select case_id, tg_id as actor, submitted_at as ts from botdev_submissions
      where p_source <> 'web' and submitted_at >= p_start and submitted_at < p_end
    union all
    select case_id, tg_id as actor, at as ts from botdev_case_confirmations
      where p_source <> 'web' and at >= p_start and at < p_end
    union all
    select case_id, tg_id as actor, at as ts from botdev_ai_checks
      where p_source <> 'web' and at >= p_start and at < p_end and kind <> 'skip'
    union all
    select case_id, verifier_id as actor, at as ts from botdev_verif_confirmations
      where p_source <> 'telegram' and at >= p_start and at < p_end
  ),
  live as (
    select (ts at time zone p_tz)::date        as day,
           count(distinct nullif(case_id, '')) as cases,
           count(distinct nullif(actor, ''))   as users
      from ev group by 1
  ),
  arch as (
    select a.day, a.cases,
           (select count(*) from botdev_daily_scores s where s.date_kyiv = a.day and s.count > 0) as users
      from botdev_activity_archive a
     where p_source <> 'web'
       and a.day >= (p_start at time zone p_tz)::date
       and a.day <  (p_end   at time zone p_tz)::date
  )
  select coalesce(l.day, a.day),
         coalesce(l.cases, 0) + coalesce(a.cases, 0),
         greatest(coalesce(l.users, 0), coalesce(a.users, 0))
    from live l full join arch a on a.day = l.day;
$$;
revoke all on function botdev_daily_activity(timestamptz, timestamptz, text, text) from public, anon, authenticated;

-- Скільки справ людина опрацювала за весь час (з видаленими описами включно).
create or replace function botdev_user_case_count(p_tg_id text)
returns bigint language sql security definer as $$
  select (select count(*) from botdev_submissions where tg_id = p_tg_id)
       + (select count(*) from botdev_case_confirmations where tg_id = p_tg_id)
       + (select coalesce(sum(checks), 0) from botdev_description_users where tg_id = p_tg_id);
$$;
revoke all on function botdev_user_case_count(text) from public, anon, authenticated;

-- ---------- Добір справ старих режимів ----------

-- Кандидати на dispatch: відкриті справи, не заблоковані іншим юзером,
-- де користувач НЕ брав участі (не сабмітив, не пропустив, не торкався в collab).
-- ORDER BY обов'язковий: PostgREST обрізає відповідь до db_max_rows (~1000),
-- і без сортування старіші описи можуть випадати з вибірки → шедулер їх "не бачить".
drop function if exists botdev_candidate_cases(text);
create or replace function botdev_candidate_cases(p_tg_id text, p_hard text default 'include')
returns setof botdev_cases language sql security definer as $$
  select c.* from botdev_cases c
  where c.status = 'open'
    -- Опис, який адмін ще не ввімкнув, учасникам не показуємо (рядка немає = увімкнено).
    and not exists (select 1 from botdev_descriptions h
                     where h.archive = c.archive and h.fund = c.fund and h.opys = c.opys and not h.enabled)
    and not exists (select 1 from botdev_submissions s where s.case_id = c.case_id and s.tg_id = p_tg_id)
    and not exists (select 1 from botdev_skipped sk where sk.case_id = c.case_id and sk.tg_id = p_tg_id)
    and not exists (select 1 from botdev_case_confirmations cc where cc.case_id = c.case_id and cc.tg_id = p_tg_id)
    and (
      c.mode <> 'collaborative'
      or c.locked_until is null
      or c.locked_until < now()
      or c.locked_by_tg_id = p_tg_id
    )
    and (
      p_hard = 'include'
      or (p_hard = 'exclude' and coalesce(c.difficulty, 'normal') <> 'hard')
      or (p_hard = 'only'    and coalesce(c.difficulty, 'normal') =  'hard')
    )
  order by c.created_at, c.case_id;
$$;
revoke all on function botdev_candidate_cases(text, text) from public, anon, authenticated;

-- v2 (egress-фікс) — дзеркало bot_candidate_cases_v2 із schema.sql: лише справи
-- одного-двох релевантних описів у слім-проєкції замість усіх кандидатів.
drop function if exists botdev_candidate_cases_v2(text, integer);
create or replace function botdev_candidate_cases_v2(p_tg_id text, p_target integer, p_hard text default 'include')
returns table (
  case_id text,
  archive text,
  fund text,
  opys text,
  mode text,
  confirmations_count integer,
  submissions_count integer,
  created_at timestamptz,
  current_answers jsonb,
  difficulty text
) language sql security definer as $$
  with cand as (
    select c.case_id, c.archive, c.fund, c.opys, c.mode,
           c.confirmations_count, c.submissions_count, c.created_at, c.current_answers,
           coalesce(c.difficulty, 'normal') as difficulty,
           case when c.mode = 'collaborative' then c.confirmations_count else c.submissions_count end as progress,
           coalesce(c.target_submissions, p_target) as target
    from botdev_cases c
    where c.status = 'open'
      -- Опис, який адмін ще не ввімкнув, учасникам не показуємо (рядка немає = увімкнено).
      and not exists (select 1 from botdev_descriptions h
                       where h.archive = c.archive and h.fund = c.fund and h.opys = c.opys and not h.enabled)
      and not exists (select 1 from botdev_submissions s where s.case_id = c.case_id and s.tg_id = p_tg_id)
      and not exists (select 1 from botdev_skipped sk where sk.case_id = c.case_id and sk.tg_id = p_tg_id)
      and not exists (select 1 from botdev_case_confirmations cc where cc.case_id = c.case_id and cc.tg_id = p_tg_id)
      and (
        c.mode <> 'collaborative'
        or c.locked_until is null
        or c.locked_until < now()
        or c.locked_by_tg_id = p_tg_id
      )
      and (
        p_hard = 'include'
        or (p_hard = 'exclude' and coalesce(c.difficulty, 'normal') <> 'hard')
        or (p_hard = 'only'    and coalesce(c.difficulty, 'normal') =  'hard')
      )
  ),
  ages as (
    select archive, fund, opys, min(created_at) as age
    from cand
    group by archive, fund, opys
  ),
  d_all as (
    select archive, fund, opys from ages order by age, archive, fund, opys limit 1
  ),
  d_prim as (
    select a.archive, a.fund, a.opys
    from ages a
    where exists (
      select 1 from cand c
      where c.archive = a.archive and c.fund = a.fund and c.opys = a.opys
        and c.progress < c.target
    )
    order by a.age, a.archive, a.fund, a.opys
    limit 1
  )
  select c.case_id, c.archive, c.fund, c.opys, c.mode,
         c.confirmations_count, c.submissions_count, c.created_at, c.current_answers, c.difficulty
  from cand c
  where (c.archive, c.fund, c.opys) in (
    select archive, fund, opys from d_all
    union
    select archive, fund, opys from d_prim
  )
  order by c.created_at, c.case_id;
$$;
revoke all on function botdev_candidate_cases_v2(text, integer, text) from public, anon, authenticated;

-- Ретроскан при доданні нового блоку ключових слів: тільки закриті справи, тільки
-- case_id+джерело, LIMIT. Викликається рідко. ШІ-справи окремої колонки search_text не
-- мають (економимо місце) — текст полів title/notes збираємо на льоту.
create or replace function botdev_keyword_backfill_scan(p_variants text[], p_limit int default 300)
returns table(case_id text, source text)
language sql security definer as $$
  select case_id, 'collab' from botdev_cases
   where status = 'done' and search_text <> '' and exists (
     select 1 from unnest(p_variants) v where search_text ilike '%' || v || '%')
   union all
  select w.case_id, 'verif' from botdev_verif_cases w
   where w.status = 'done' and w.search_text <> '' and exists (
     select 1 from unnest(p_variants) v where w.search_text ilike '%' || v || '%')
     -- перенесені справи шукаємо серед ШІ-справ
     and not exists (select 1 from botdev_ai_cases a where a.case_id = w.case_id)
     -- а у видаленому описі не шукаємо, як і в решті видалених
     and not exists (select 1 from botdev_descriptions d
                      where d.archive = w.archive and d.fund = w.fund and d.opys = w.opys and d.purged_at is not null)
   union all
  select c.case_id, 'ai'
    from botdev_ai_cases c
    join botdev_descriptions x on x.id = c.description_id
    left join botdev_ai_texts t on t.id = c.text_id
    cross join lateral (
      select string_agg(a.value, ' ' order by a.i) as txt
        from jsonb_array_elements_text(coalesce(c.answers, t.answers, '[]'::jsonb)) with ordinality as a(value, i)
       where x.questions -> (a.i - 1)::int ->> 'role' in ('title', 'notes')) s
   where c.status = 'done' and c.is_case and exists (
     select 1 from unnest(p_variants) v where s.txt ilike '%' || v || '%')
  limit greatest(p_limit, 0);
$$;
revoke all on function botdev_keyword_backfill_scan(text[], int) from public, anon, authenticated;

-- ---------- Стара веб-перевірка -> ШІ-перевірка ----------
-- Таблиці botdev_verif_* більше не поповнюються (@deprecated), але лишаються: на них
-- тримаються графік минулої активності й бали. Незавершені описи переносить
-- botdev_verif_to_ai(); після перенесення опис рахується лише в новому режимі.

-- Агрегований прогрес описів старої веб-перевірки — без уже перенесених.
create or replace function botdev_verif_description_progress()
returns table (
  archive text,
  fund text,
  opys text,
  earliest_created_at timestamptz,
  total_cases bigint,
  done_cases bigint
) language sql security definer as $$
  select c.archive, c.fund, c.opys,
    min(c.created_at) as earliest_created_at,
    count(*) as total_cases,
    count(*) filter (where c.status = 'done') as done_cases
  from botdev_verif_cases c
  where not exists (select 1 from botdev_descriptions d
                     where d.archive = c.archive and d.fund = c.fund and d.opys = c.opys
                       and d.mode = 'ai_check')
  group by c.archive, c.fund, c.opys;
$$;
revoke all on function botdev_verif_description_progress() from public, anon, authenticated;

-- Одноразове перенесення: select * from botdev_verif_to_ai();
-- Повторний запуск безпечний: уже перенесені описи пропускаються. Опис з'являється
-- ПРИХОВАНИМ, вмикає його адмін. Переносимо всі справи опису, і завершені теж, щоб
-- експорт був повним. Текст — поточна версія старої перевірки. Перевірка відкритих
-- справ починається спочатку, але хто справу вже бачив, той її не отримає. Балів не чіпаємо.
create or replace function botdev_verif_to_ai()
returns table (description text, cases int, already_done int, result text)
language plpgsql security definer as $$
declare r record; v_id bigint; v_q jsonb; v_n int; v_comment int; v_prep jsonb;
begin
  for r in
    select c.archive as a, c.fund as f, c.opys as o,
           min(c.questions::text)::jsonb as q, count(distinct c.questions::text) as nq,
           count(*)::int as total, (count(*) filter (where c.status = 'done'))::int as done
      from botdev_verif_cases c
     group by c.archive, c.fund, c.opys
     order by c.archive, c.fund, c.opys
  loop
    description := concat(r.a, ' ', r.f, '-', r.o); cases := r.total; already_done := r.done;
    result := case
      when exists (select 1 from botdev_cases b where b.archive = r.a and b.fund = r.f and b.opys = r.o)
        then 'пропущено: в описі є справи старого режиму'
      when exists (select 1 from botdev_descriptions d
                    where d.archive = r.a and d.fund = r.f and d.opys = r.o and d.mode = 'ai_check'
                      and (d.purged_at is not null
                           or exists (select 1 from botdev_ai_cases x where x.description_id = d.id)
                           or exists (select 1 from botdev_ai_texts x where x.description_id = d.id)))
        then 'пропущено: опис уже є в ШІ-перевірці'
      when r.nq > 1 or jsonb_array_length(r.q) = 0
        then 'пропущено: справи мають різний набір полів' end;
    if result is not null then return next; continue; end if;

    v_prep := botdev_description_prepare(r.a, r.f, r.o, 'ai_check');
    if not (v_prep->>'ok')::boolean then
      result := 'пропущено: ' || (v_prep->>'error'); return next; continue;
    end if;
    v_id := (v_prep->>'id')::bigint;

    -- «Коментар розпізнавача»: є в полях — беремо, немає — додаємо останнім.
    v_q := r.q;
    select (x.i - 1)::int into v_comment
      from jsonb_array_elements(v_q) with ordinality x(e, i)
     where x.e->>'label' ilike '%коментар%' order by x.i limit 1;
    if v_comment is null then
      v_comment := jsonb_array_length(v_q);
      v_q := v_q || jsonb_build_array(jsonb_build_object('label', 'Коментар розпізнавача', 'role', 'none'));
    end if;
    v_n := jsonb_array_length(v_q);
    update botdev_descriptions
       set questions = v_q,
           scored_fields = array(select i from generate_series(0, v_n - 1) i where i <> v_comment)
     where id = v_id;

    -- Текст і справа отримують той самий порядковий номер, за ним і зв'язуємо.
    with src as (
      select c.*, row_number() over (
               order by c.source_pdf, substring(c.page from '^\d{1,6}$')::int nulls last, c.created_at, c.case_id)::int as n
        from botdev_verif_cases c
       where c.archive = r.a and c.fund = r.f and c.opys = r.o
    ),
    txt as (
      insert into botdev_ai_texts(description_id, source_pdf, page, ord, answers)
      select v_id, s.source_pdf, substring(s.page from '^\d{1,6}$')::int, s.n,
             (select jsonb_agg(coalesce(s.current_answers->>i, '') order by i) from generate_series(0, v_n - 1) i)
        from src s
      returning id, ord
    )
    insert into botdev_ai_cases(case_id, description_id, text_id, link_kind, tg_file_id, tg_chat_id, tg_message_id,
                             source_pdf, page, bbox, ord, status, checks_count, done_at, created_at)
    select s.case_id, v_id, t.id, 'manual', s.tg_file_id, s.tg_chat_id, s.tg_message_id,
           s.source_pdf, s.page, s.bbox, s.n, s.status,
           case when s.status = 'done' then greatest(s.confirmations_count, 1) else 0 end,
           case when s.status = 'done' then s.updated_at end, s.created_at
      from src s join txt t on t.ord = s.n;

    -- Хто вже перевірив або пропустив відкриту справу, удруге її не отримає.
    insert into botdev_ai_checks(case_id, tg_id, kind, source, at)
    select v.case_id, v.verifier_id, 'skip', 'verif', max(v.at)
      from (select case_id, verifier_id, at from botdev_verif_confirmations
             union all select case_id, verifier_id, at from botdev_verif_skips) v
      join botdev_ai_cases c on c.case_id = v.case_id and c.description_id = v_id and c.status = 'open'
     group by v.case_id, v.verifier_id
    on conflict do nothing;

    perform botdev_ai_description_refresh(v_id);
    result := 'перенесено, опис прихований'; return next;
  end loop;
end $$;
revoke all on function botdev_verif_to_ai() from public, anon, authenticated;

-- ---------- Об'єднання старого веб-акаунта з Telegram ----------
-- Викликає вхід на сайт (api/_core/linking.ts). Переносить усе, що тримається на tg_id:
-- бали (загальні й місячні), відповіді разом із непідтвердженими балами, пропуски,
-- старі веб-перевірки. Дублі тієї самої справи лишаються за Telegram-акаунтом.
create or replace function botdev_merge_users(p_old_tg_id text, p_new_tg_id text)
returns void language plpgsql security definer as $$
declare v_name text; v_points numeric;
begin
  if p_old_tg_id = p_new_tg_id then return; end if;
  select display_name into v_name from botdev_users where tg_id = p_new_tg_id;
  if not found then raise exception 'merge_users: немає користувача %', p_new_tg_id; end if;

  update botdev_submissions set tg_id = p_new_tg_id, display_name = v_name where tg_id = p_old_tg_id;
  update botdev_dispatch_log set tg_id = p_new_tg_id where tg_id = p_old_tg_id;

  -- Рядок переносимо цілим: у ньому й непідтверджені бали.
  update botdev_case_confirmations k set tg_id = p_new_tg_id
   where k.tg_id = p_old_tg_id
     and not exists (select 1 from botdev_case_confirmations z where z.case_id = k.case_id and z.tg_id = p_new_tg_id);
  delete from botdev_case_confirmations where tg_id = p_old_tg_id;
  update botdev_skipped k set tg_id = p_new_tg_id
   where k.tg_id = p_old_tg_id
     and not exists (select 1 from botdev_skipped z where z.case_id = k.case_id and z.tg_id = p_new_tg_id);
  delete from botdev_skipped where tg_id = p_old_tg_id;

  -- Стара веб-перевірка й перенесені з неї справи: удруге людина їх не отримає.
  update botdev_verif_confirmations k set verifier_id = p_new_tg_id
   where k.verifier_id = p_old_tg_id
     and not exists (select 1 from botdev_verif_confirmations z where z.case_id = k.case_id and z.verifier_id = p_new_tg_id);
  delete from botdev_verif_confirmations where verifier_id = p_old_tg_id;
  update botdev_verif_skips k set verifier_id = p_new_tg_id
   where k.verifier_id = p_old_tg_id
     and not exists (select 1 from botdev_verif_skips z where z.case_id = k.case_id and z.verifier_id = p_new_tg_id);
  delete from botdev_verif_skips where verifier_id = p_old_tg_id;
  update botdev_ai_checks k set tg_id = p_new_tg_id
   where k.tg_id = p_old_tg_id
     and not exists (select 1 from botdev_ai_checks z where z.case_id = k.case_id and z.tg_id = p_new_tg_id);
  delete from botdev_ai_checks where tg_id = p_old_tg_id;

  insert into botdev_description_users as u (description_id, tg_id, checks, points, damage, damage_applied)
  select description_id, p_new_tg_id, checks, points, damage, damage_applied
    from botdev_description_users where tg_id = p_old_tg_id
  on conflict (description_id, tg_id) do update
    set checks = u.checks + excluded.checks, points = u.points + excluded.points,
        damage = u.damage + excluded.damage, damage_applied = u.damage_applied + excluded.damage_applied;
  delete from botdev_description_users where tg_id = p_old_tg_id;
  insert into botdev_daily_scores as d (tg_id, date_kyiv, count)
  select p_new_tg_id, date_kyiv, count from botdev_daily_scores where tg_id = p_old_tg_id
  on conflict (tg_id, date_kyiv) do update set count = d.count + excluded.count;
  delete from botdev_daily_scores where tg_id = p_old_tg_id;
  -- Без цього в місячному рейтингу лишався б рядок уже видаленого акаунта.
  insert into botdev_monthly_points as m (month, tg_id, points, display_name)
  select month, p_new_tg_id, points, v_name from botdev_monthly_points where tg_id = p_old_tg_id
  on conflict (month, tg_id) do update set points = m.points + excluded.points;
  delete from botdev_monthly_points where tg_id = p_old_tg_id;

  update botdev_cases set locked_by_tg_id      = p_new_tg_id where locked_by_tg_id      = p_old_tg_id;
  update botdev_cases set current_author_tg_id = p_new_tg_id where current_author_tg_id = p_old_tg_id;
  update botdev_integrity_reviews set first_tg_id     = p_new_tg_id where first_tg_id     = p_old_tg_id;
  update botdev_integrity_reviews set second_tg_id    = p_new_tg_id where second_tg_id    = p_old_tg_id;
  update botdev_integrity_reviews set penalized_tg_id = p_new_tg_id where penalized_tg_id = p_old_tg_id;

  delete from botdev_users where tg_id = p_old_tg_id returning total_points into v_points;   -- сесія — каскадом
  update botdev_users set total_points = total_points + coalesce(v_points, 0) where tg_id = p_new_tg_id;
end $$;
revoke all on function botdev_merge_users(text, text) from public, anon, authenticated;
