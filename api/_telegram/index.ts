import express from 'express';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { telegramBotConfig } from '../../src/telegram-bot/config.js';
import {
  appendCases,
  getAllSessions,
  getMeta,
  patchUser,
  setMeta,
  deleteSession,
  getTodayActivity,
  getDailyActivity,
  getCaseSettingsByDescription,
  updateCaseSettingsByDescription,
} from './storage.js';
import { adminGuard } from './adminGuard.js';
import { ADMIN_SCOPES } from '../../src/telegram-bot/adminScopes.js';
import {
  ADMIN_TTL_REMEMBER_SECONDS,
  ADMIN_TTL_SECONDS,
  issueAdminToken,
} from '../_core/adminToken.js';
import {
  ENV_ADMIN_ID,
  createAdmin,
  deleteAdmin,
  getAdminByLogin,
  listAdmins,
  normalizeLogin,
  resetAdminPassword,
  touchLastLogin,
  updateAdmin,
  verifyPassword,
} from '../_core/admins.js';
import { handleUpdate } from './bot.js';
import {
  cronsRunHere,
  getCronsHost,
  getServerHeartbeat,
  webhookUrlForThisDeployment,
  setCronsHost,
  thisHost,
  type BotHost,
} from './botHost.js';
import { sendPhotoByBuffer, deleteMessage, setWebhook, getWebhookInfo, deleteWebhook } from './tg-api.js';
import { detectCaseBoxes } from './slicer.js';
import {
  computeFundEtaFromStats,
  kyivDateString,
  nowIsoUtc,
  recomputeCaseSubmissionCount,
} from './scheduler.js';

const router = express.Router();

// ----------- Webhook -----------
// На Vercel serverless функція завершується після відправки відповіді,
// тож робимо handleUpdate ДО res.sendStatus, інакше обробка може не встигнути.
// У Telegram є 60-секундний таймаут — для нас цього більш ніж достатньо.
// Обробка апдейту з повідомленням юзеру про збій. Спільна для вебхука (Vercel) і
// long polling (bot-server.ts на VM) — не кидає винятків.
export async function processUpdate(update: any): Promise<void> {
  try {
    await handleUpdate(update);
  } catch (e: any) {
    console.error('webhook handler error', e?.stack || e);
    const chatId = update?.message?.chat?.id || update?.callback_query?.message?.chat?.id;
    if (chatId) {
      try {
        const { sendMessage } = await import('./tg-api.js');
        await sendMessage(chatId, '⚠ Сталася помилка. Спробуйте ще раз за хвилину.');
      } catch {}
    }
  }
}

router.post('/webhook', async (req, res) => {
  const expected = process.env[telegramBotConfig.tg.webhookSecretEnv];
  const got = req.header('x-telegram-bot-api-secret-token');
  if (expected && got !== expected) {
    return res.status(403).send('forbidden');
  }
  await processUpdate(req.body);
  // 200 повертаємо завжди — інакше Telegram буде повторювати апдейт.
  res.sendStatus(200);
});

// ----------- Cron tick (зовнішній) -----------
// Поновлюваний: обробляє чанк юзерів у межах часового бюджету (курсор і стан
// раунду — в bot_meta) і повертає status 'partial' | 'done' | 'busy'.
// GH Actions викликає в циклі, поки не отримає 'done', — тож розсилка будь-якого
// розміру не впирається в maxDuration Vercel-функції. Деталі — dispatchRound.ts.
// ?force=1 — стартувати новий раунд попри кулдаун після щойно завершеного.
router.get('/cron/tick', async (req, res) => {
  const expected = process.env[telegramBotConfig.cronSecretEnv];
  if (expected && req.query.secret !== expected) {
    return res.status(403).send('forbidden');
  }
  try {
    // Крони перемкнуто на інший бік (адмінка → «Де працює бот»). 'done' — щоб цикл
    // у GitHub Actions одразу завершився.
    if (!(await cronsRunHere())) {
      return res.json({ ok: true, status: 'done', note: `crons-on-${await getCronsHost()}` });
    }
    const { runDispatchTickChunk } = await import('./dispatchRound.js');
    const result = await runDispatchTickChunk({ force: req.query.force === '1' });
    res.json({ ok: true, ...result });
  } catch (e: any) {
    console.error('[tick] failed', e?.stack || e);
    res.status(500).json({ error: e?.message || 'internal' });
  }
});

// ----------- Cron cleanup (можна викликати тим самим зовнішнім cron) -----------
router.get('/cron/cleanup', async (req, res) => {
  const expected = process.env[telegramBotConfig.cronSecretEnv];
  if (expected && req.query.secret !== expected) {
    return res.status(403).send('forbidden');
  }
  if (!(await cronsRunHere())) {
    return res.json({ ok: true, skipped: `crons-on-${await getCronsHost()}` });
  }
  // Ліза: два одночасні cleanup (напр. у момент перемикання кронів) двічі слали б
  // «сесія завершилась» і двічі рахували пропуск.
  const { tryClaimLease, releaseLease } = await import('./storage.js');
  if (!(await tryClaimLease('cleanup_lease', 10 * 60_000))) {
    return res.json({ ok: true, skipped: 'busy' });
  }
  try {
    await runCleanup(res);
  } finally {
    await releaseLease('cleanup_lease').catch(e => console.error('cleanup lease release failed', e));
  }
});

async function runCleanup(res: express.Response) {
  const cfg = telegramBotConfig.dispatch;
  const sessions = await getAllSessions();
  const ttlMs = cfg.sessionTtlHours * 3600 * 1000;
  const notice = telegramBotConfig.texts.sessionExpiredNotice.replace(
    '{button}',
    telegramBotConfig.texts.menuNext
  );
  // Тягнемо лише тих юзерів, чиї сесії реально прострочились (egress-фікс):
  // раніше тут робився повний скан bot_users на кожному cleanup-tick.
  const expiredTgIds = sessions
    .filter(s => Date.now() - new Date(s.updatedAt || s.startedAt).getTime() > ttlMs)
    .map(s => s.tgId);
  const { getUsersByIds } = await import('./storage.js');
  const affectedUsers = expiredTgIds.length ? await getUsersByIds(expiredTgIds) : [];
  const userById = new Map(affectedUsers.map(u => [u.tgId, u]));
  let cleaned = 0;
  const { sendMessage } = await import('./tg-api.js');
  const { unlockCase, getCase, recordSkippedCase } = await import('./storage.js');
  for (const s of sessions) {
    const age = Date.now() - new Date(s.updatedAt || s.startedAt).getTime();
    if (age > ttlMs) {
      await deleteSession(s.tgId);
      // Звільняємо collab-лок + фіксуємо «пропущено», щоб ту саму справу не показати знову.
      // ШІ-справу пропущеною не вважаємо: людина її не відхиляла, а блокування вже минуло.
      if (s.caseId && s.mode !== 'ai_check') {
        try {
          const cse = await getCase(s.caseId);
          if (cse?.mode === 'collaborative' && cse.lockedByTgId === s.tgId) {
            await unlockCase(s.caseId);
          }
          await recordSkippedCase(s.tgId, s.caseId);
        } catch (e) {
          console.error('unlockCase/skip on expiry failed', s.caseId, e);
        }
      }
      cleaned++;
      const u = userById.get(s.tgId);
      if (u) {
        const misses = u.consecutiveMisses + 1;
        const next: any = { consecutiveMisses: misses };
        if (misses >= cfg.unansweredPauseAfter) next.status = 'paused';
        await patchUser(u.tgId, next);
      }
      // Повідомляємо користувача — не блокуємо обробку інших сесій помилкою.
      try {
        await sendMessage(s.tgId, notice);
      } catch (e) {
        console.error('expiry notice failed', s.tgId, e);
      }
    }
  }
  res.json({ ok: true, cleaned });
}

// ----------- Простий in-memory кеш для адмін-ендпоінтів -----------
// Кеш живе в межах warm-інстансу Vercel; на cold start спорожнюється.
// Це OK — наша мета: уникнути 10× повторних викликів від адмін-UI поспіль.
// Кожен ключ зберігає JSON-відповідь + дедлайн.
type CacheEntry = { value: any; expires: number };
const _adminCache = new Map<string, CacheEntry>();
function cacheGet(key: string): any | null {
  const hit = _adminCache.get(key);
  if (!hit) return null;
  if (hit.expires < Date.now()) { _adminCache.delete(key); return null; }
  return hit.value;
}
function cacheSet(key: string, value: any, ttlMs: number) {
  _adminCache.set(key, { value, expires: Date.now() + ttlMs });
}

// ----------- Public Hall of Fame (без авторизації) -----------
// Module-level formatters: створювати new Intl.DateTimeFormat на кожен виклик
// дорого (ICU-лукапи). Тримаємо інстанси константою.
const KYIV_MONTH_FMT_HOF = new Intl.DateTimeFormat('en-CA', {
  timeZone: telegramBotConfig.dispatch.timezone,
  year: 'numeric', month: '2-digit',
});
const KYIV_HOUR_FMT = new Intl.DateTimeFormat('en-GB', {
  timeZone: telegramBotConfig.dispatch.timezone || 'Europe/Kyiv',
  hour: '2-digit', hour12: false,
});

function kyivMonthForHof(d: Date = new Date()): string {
  const parts = KYIV_MONTH_FMT_HOF.formatToParts(d);
  const y = parts.find(p => p.type === 'year')?.value ?? '';
  const m = parts.find(p => p.type === 'month')?.value ?? '';
  return `${y}-${m}`;
}
function previousMonthHof(month: string): string {
  const [y, m] = month.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 2, 15));
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}`;
}
// In-memory кеш для photo-proxy guard (10 хв TTL).
let hofTopCache: { tgIds: Set<string>; expires: number } | null = null;
async function hofIsInRecentTop3(tgId: string): Promise<boolean> {
  if (hofTopCache && hofTopCache.expires > Date.now()) return hofTopCache.tgIds.has(tgId);
  const { db, T, getMonthlyLeaderboard } = await import('./storage.js');
  const tgIds = new Set<string>();
  try {
    const months = new Set<string>();
    const { data, error } = await db()
      .from(T.monthlyPoints)
      .select('month')
      .order('month', { ascending: false })
      .limit(50_000);
    if (!error && data) for (const r of data) months.add(String((r as any).month));
    for (const m of months) {
      const lb = await getMonthlyLeaderboard(m);
      for (const u of lb.slice(0, 3)) tgIds.add(u.tgId);
    }
  } catch (e) {
    console.warn('hof top3 cache build failed', e);
  }
  hofTopCache = { tgIds, expires: Date.now() + 10 * 60_000 };
  return tgIds.has(tgId);
}

// @deprecated «Працівники місяця» прибрано; публічно роздавати фото більше нікому.
router.use('/hof', (_req, res, next) => {
  if (telegramBotConfig.legacyGamification) return next();
  res.status(410).json({ error: 'retired' });
});

router.get('/hof', async (req, res) => {
  const monthQ = String(req.query.month || '').trim();
  const month = /^\d{4}-\d{2}$/.test(monthQ) ? monthQ : previousMonthHof(kyivMonthForHof());
  try {
    const { db, T, getMonthlyLeaderboard, getDisplayNamesMap } = await import('./storage.js');
    const lb = await getMonthlyLeaderboard(month);
    const top = lb.slice(0, 3);
    if (top.length === 0) return res.json({ month, winners: [] });
    const { data, error } = await db()
      .from(T.users)
      .select('tg_id, display_name, city, photo_file_id')
      .in('tg_id', top.map(t => t.tgId));
    if (error) throw error;
    const meta = new Map<string, any>();
    for (const r of data || []) meta.set(String((r as any).tg_id), r);
    const fallbackNames = await getDisplayNamesMap(top.map(t => t.tgId));
    const winners = top.map((t, i) => {
      const m = meta.get(t.tgId);
      return {
        place: i + 1,
        tgId: t.tgId,
        displayName: (m?.display_name as string) || fallbackNames[t.tgId] || t.displayName || '',
        points: Math.round(t.points * 100) / 100,
        city: (m?.city as string) || '',
        hasPhoto: !!(m?.photo_file_id),
      };
    });
    res.set('Cache-Control', 'public, max-age=600, s-maxage=600');
    res.json({ month, winners });
  } catch (e: any) {
    console.error('hof failed', e?.message || e);
    res.status(500).json({ error: 'internal' });
  }
});

router.get('/hof/photo/:tgId', async (req, res) => {
  const tgId = req.params.tgId;
  try {
    if (!(await hofIsInRecentTop3(tgId))) return res.status(403).send('forbidden');
    const { db, T } = await import('./storage.js');
    const { data, error } = await db()
      .from(T.users)
      .select('photo_file_id')
      .eq('tg_id', tgId)
      .maybeSingle();
    if (error) throw error;
    const fileId = (data as any)?.photo_file_id || '';
    if (!fileId) return res.status(404).send('no photo');
    const { tg } = await import('./tg-api.js');
    const info = await tg('getFile', { file_id: fileId });
    const filePath = info?.file_path;
    if (!filePath) return res.status(410).send('telegram file expired');
    const botToken = process.env[telegramBotConfig.tg.botTokenEnv];
    if (!botToken) return res.status(500).send('bot token missing');
    const axios = (await import('axios')).default;
    const upstream = await axios.get(
      `https://api.telegram.org/file/bot${botToken}/${filePath}`,
      { responseType: 'arraybuffer', timeout: 15000 }
    );
    res.setHeader('Content-Type', upstream.headers['content-type'] || 'image/jpeg');
    res.setHeader('Cache-Control', 'public, max-age=86400, s-maxage=604800, immutable');
    res.send(Buffer.from(upstream.data));
  } catch (e: any) {
    console.error('hof photo failed', e?.message || e);
    res.status(502).send('download error');
  }
});

// ----------- Cron: групові оголошення (10:00 / 21:00 Київ) -----------
// Зовнішній планувальник (GH Actions, `15 * * * *`) смикає ОДИН ендпоінт щогодини.
// Сервер сам перевіряє київську годину і вирішує, чи це час морнінгу/вечора.
// Вікно — кілька годин (10–12 і 21–23), щоб витримати випадки коли GH Actions
// «гасить» окремі слоти. Дедуплікація — поканальний bot_meta claim, тож зайвих
// повідомлень не буде; а якщо доставка в групу впала — клейм звільняється і
// наступний тік у вікні повторить саме цю групу.
router.get('/cron/group-tick', async (req, res) => {
  const expected = process.env[telegramBotConfig.cronSecretEnv];
  if (expected && req.query.secret !== expected) return res.status(403).send('forbidden');
  if (!(await cronsRunHere())) {
    return res.json({ ok: true, skipped: `crons-on-${await getCronsHost()}` });
  }
  const hourStr = KYIV_HOUR_FMT.format(new Date());
  const kyivHour = parseInt(hourStr, 10);

  const actions: any[] = [];
  try {
    const { announceMorningTop, announceEveningPuzzle } = await import('./groupAnnounce.js');
    if (kyivHour >= 10 && kyivHour <= 12) {
      actions.push({ kind: 'morning', ...(await announceMorningTop()) });
    }
    if (telegramBotConfig.legacyGamification && kyivHour >= 21 && kyivHour <= 23) {
      actions.push({ kind: 'evening', ...(await announceEveningPuzzle()) });
    }
    // Особисті підсумки перемоги над поганцем, які не встигли піти одразу.
    try {
      const { sendVictoryNotices } = await import('./villain.js');
      const sent = await sendVictoryNotices(15_000);
      if (sent) actions.push({ kind: 'victory', sent });
    } catch (e: any) {
      actions.push({ kind: 'victory', error: e?.message || 'failed' });
    }
    // Домелюємо активну адмін-розсилку (хвіст великих кампаній між тіками).
    try {
      const { drainActiveBroadcasts } = await import('./broadcast.js');
      const bc = await drainActiveBroadcasts(40_000);
      if (bc.drained) actions.push({ kind: 'broadcast', ...bc });
    } catch (e: any) {
      actions.push({ kind: 'broadcast', error: e?.message || 'drain failed' });
    }
    res.json({ ok: true, kyivHour, actions });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'internal', kyivHour, actions });
  }
});

// ----------- Cron: нічна синхронізація балів у систему «Карма» (uagenealogy.com) -----------
// Зовнішній планувальник (GH Actions) смикає раз на добу. Збираємо ПОТОЧНІ сумарні
// бали всіх користувачів і відправляємо в /api/karma/ingest пачками (~500). Karma
// лише зростає: менший total нічого не змінює. "unknown" — ще не привʼязані login-и
// (не помилка). Мережеві помилки окремих пачок не валять задачу.
router.get('/cron/karma-ingest', async (req, res) => {
  const expected = process.env[telegramBotConfig.cronSecretEnv];
  if (expected && req.query.secret !== expected) return res.status(403).send('forbidden');
  try {
    if (!(await cronsRunHere())) {
      return res.json({ ok: true, skipped: `crons-on-${await getCronsHost()}` });
    }
    const { getAllUserTotals } = await import('./storage.js');
    const { ingestAccounts } = await import('./karma.js');
    const users = await getAllUserTotals();
    // Відправляємо лише тих, у кого є бали (>0): нульовий total нічого не змінює.
    const accounts = users
      .filter(u => u.tgId && u.totalPoints > 0)
      .map(u => ({ login: u.tgId, total: Math.round(u.totalPoints) }));
    const result = await ingestAccounts(accounts);
    console.log(
      `[karma-ingest] accounts=${result.accounts} synced=${result.synced} ` +
        `awarded=${result.awarded} unknown=${result.unknown.length} ` +
        `batches=${result.batches} errors=${result.errors}`
    );
    res.json({
      ok: true,
      accounts: result.accounts,
      synced: result.synced,
      awarded: result.awarded,
      unknownCount: result.unknown.length,
      batches: result.batches,
      errors: result.errors,
    });
  } catch (e: any) {
    console.error('[karma-ingest] failed', e?.message || e);
    res.status(500).json({ error: e?.message || 'internal' });
  }
});

// ----------- Admin endpoints (сесійний токен зі скоупами; для веб-UI) -----------
// Авторизація — один guard на все піддерево /admin (adminGuard.ts). Ніяких
// перевірок у самих хендлерах: шлях, відсутній у таблиці ADMIN_ROUTES, отримує 403.
router.use('/admin', adminGuard);

// Порівняння рядків за сталий час (env-пароль; для акаунтів у БД те саме робить
// verifyPassword). Хешуємо обидві сторони, щоб timingSafeEqual не падав на різній довжині.
function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a, 'utf8').digest();
  const hb = createHash('sha256').update(b, 'utf8').digest();
  return timingSafeEqual(ha, hb);
}

// Публічний ендпоінт логіну: віддає підписаний токен сесії зі списком скоупів.
// Два джерела акаунтів: аварійна env-пара (суперадмін, працює й з порожньою
// таблицею bot_admins) і рядки bot_admins, створені з вкладки «Модератори».
router.post('/admin/login', async (req, res) => {
  const { login, password, remember } = req.body || {};
  const ttl = remember ? ADMIN_TTL_REMEMBER_SECONDS : ADMIN_TTL_SECONDS;
  const reject = () => res.status(401).json({ error: 'Невірний логін або пароль' });

  if (!process.env.ADMIN_SESSION_SECRET) {
    return res.status(500).json({ error: 'Server not configured. Required env: ADMIN_SESSION_SECRET' });
  }
  if (typeof login !== 'string' || typeof password !== 'string' || !login || !password) {
    return reject();
  }

  const envLogin = process.env[telegramBotConfig.adminLoginEnv];
  const envPassword = process.env[telegramBotConfig.adminPasswordEnv];
  if (envLogin && envPassword && login === envLogin && safeEqual(password, envPassword)) {
    return res.json({
      ok: true,
      token: issueAdminToken(ENV_ADMIN_ID, envLogin, 0, ttl),
      login: envLogin,
      displayName: envLogin,
      isSuper: true,
      scopes: [],
    });
  }

  try {
    const admin = await getAdminByLogin(login);
    // Однакова відповідь для невідомого логіна, хибного пароля й вимкненого
    // акаунта — щоб не можна було перебором з'ясувати наявні логіни.
    if (!admin || !admin.active || !verifyPassword(password, admin.passwordHash)) return reject();
    await touchLastLogin(admin.id);
    res.json({
      ok: true,
      token: issueAdminToken(admin.id, admin.login, admin.tokenEpoch, ttl),
      login: admin.login,
      displayName: admin.displayName,
      isSuper: admin.isSuper,
      scopes: admin.scopes,
    });
  } catch (e: any) {
    // /admin/login — публічний, тож деталі збою (імена env, стан БД) назовні не віддаємо.
    console.error('[admin/login] lookup failed', e?.message || e);
    res.status(503).json({ error: 'Сервіс акаунтів тимчасово недоступний' });
  }
});

// Хто я і що мені доступно. Фронт кличе на старті: підтверджує, що токен ще
// живий, і підтягує актуальні скоупи (могли змінитися після видачі токена).
router.get('/admin/me', (req, res) => {
  const a = req.admin!;
  res.json({
    ok: true,
    login: a.login,
    displayName: a.displayName,
    isSuper: a.isSuper,
    scopes: a.scopes,
    allScopes: ADMIN_SCOPES,
  });
});

// ----------- Модератори (скоуп 'admins', фактично — тільки суперадмін) -----------

router.get('/admin/admins', async (_req, res) => {
  try {
    res.json({ ok: true, admins: await listAdmins() });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'internal' });
  }
});

// Пароль генерує сервер і повертає ОДИН раз — далі в БД тільки scrypt-хеш.
router.post('/admin/admins', async (req, res) => {
  const { login, displayName, scopes, isSuper } = req.body || {};
  const normalized = normalizeLogin(String(login || ''));
  if (!/^[a-z0-9._-]{3,32}$/.test(normalized)) {
    return res.status(400).json({ error: 'Логін: 3–32 символи з a-z, 0-9, крапка, дефіс, підкреслення' });
  }
  try {
    const { admin, password } = await createAdmin({
      login: normalized,
      displayName,
      scopes,
      isSuper: !!isSuper,
      createdBy: req.admin!.login,
    });
    res.json({ ok: true, admin, password });
  } catch (e: any) {
    if (e?.code === '23505') return res.status(409).json({ error: 'Такий логін уже існує' });
    res.status(500).json({ error: e?.message || 'internal' });
  }
});

router.patch('/admin/admins/:id', async (req, res) => {
  const id = String(req.params.id);
  const { displayName, scopes, isSuper, active } = req.body || {};
  // Захист від самоблокування: єдиний суперадмін не має змоги забрати права в себе.
  if (id === req.admin!.id && (isSuper === false || active === false)) {
    return res.status(400).json({ error: 'Не можна зняти права або вимкнути власний акаунт' });
  }
  try {
    const admin = await updateAdmin(id, { displayName, scopes, isSuper, active });
    if (!admin) return res.status(404).json({ error: 'not found' });
    res.json({ ok: true, admin });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'internal' });
  }
});

router.post('/admin/admins/:id/reset-password', async (req, res) => {
  try {
    const password = await resetAdminPassword(String(req.params.id));
    if (!password) return res.status(404).json({ error: 'not found' });
    res.json({ ok: true, password });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'internal' });
  }
});

router.delete('/admin/admins/:id', async (req, res) => {
  const id = String(req.params.id);
  if (id === req.admin!.id) return res.status(400).json({ error: 'Не можна видалити власний акаунт' });
  try {
    await deleteAdmin(id);
    res.json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'internal' });
  }
});

// Діагностика: викликає Telegram getChat — якщо бот реально має доступ, повертає
// інфо чату (title, type, id). Якщо ні — error: 'chat not found' або 'forbidden'.
router.get('/admin/check-chat', async (req, res) => {
  const chatId = String(req.query.chatId || '').trim();
  if (!chatId) return res.status(400).json({ error: 'chatId required' });
  try {
    const { tg } = await import('./tg-api.js');
    const info = await tg('getChat', { chat_id: chatId });
    res.json({ ok: true, chat: info });
  } catch (e: any) {
    res.status(200).json({ ok: false, error: e?.message || 'internal', triedChatId: chatId });
  }
});

// Діагностика: останні група-чати, з яких бот отримував повідомлення (через webhook).
// Юзер пише будь-що в групу → бот записує chat_id у bot_meta. Потім тут видно.
router.get('/admin/recent-groups', async (req, res) => {
  try {
    const { getMeta } = await import('./storage.js');
    const raw = await getMeta('recent_groups');
    const list = raw ? JSON.parse(raw) : [];
    res.json({ ok: true, recentGroups: list });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'internal' });
  }
});

// Діагностика: тригерить broadcast без клейма (отже можна викликати скільки завгодно).
// Повертає per-chat результати — видно як саме Telegram повертає помилку.
// kind=morning|evening
router.get('/admin/test-announce', async (req, res) => {
  const kind = String(req.query.kind || 'morning');
  try {
    const { announceMorningTop, announceEveningPuzzle } = await import('./groupAnnounce.js');
    const chatIds = telegramBotConfig.groupChats?.announceChatIds || [];
    if (kind === 'morning') {
      const r = await announceMorningTop({ skipClaim: true });
      return res.json({ ok: true, configChatIds: chatIds, ...r });
    }
    if (kind === 'evening') {
      const r = await announceEveningPuzzle({ skipClaim: true });
      return res.json({ ok: true, configChatIds: chatIds, ...r });
    }
    res.status(400).json({ error: 'kind must be morning|evening' });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'internal' });
  }
});

// Тестовий ендпоінт: пише в чат "ping" — щоб переконатися що бот має токен і канал ОК.
router.post('/admin/ping-chat', async (req, res) => {
  const { chatId, text } = req.body || {};
  if (!chatId) return res.status(400).json({ error: 'chatId required' });
  try {
    const { sendMessage } = await import('./tg-api.js');
    await sendMessage(chatId, text || 'ping від адмінки');
    res.json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/admin/health', async (req, res) => {
  let webhook: any = null;
  let webhookErr: string | null = null;
  try {
    if (process.env[telegramBotConfig.tg.botTokenEnv]) {
      webhook = await getWebhookInfo();
    }
  } catch (e: any) {
    webhookErr = e.message;
  }
  res.json({
    ok: true,
    webhook,
    webhookErr,
    env: {
      botToken: !!process.env[telegramBotConfig.tg.botTokenEnv],
      channelId: !!process.env[telegramBotConfig.tg.channelIdEnv],
      webhookSecret: !!process.env[telegramBotConfig.tg.webhookSecretEnv],
      cronSecret: !!process.env[telegramBotConfig.cronSecretEnv],
      adminLogin: !!process.env[telegramBotConfig.adminLoginEnv],
      adminPassword: !!process.env[telegramBotConfig.adminPasswordEnv],
      adminSessionSecret: !!process.env.ADMIN_SESSION_SECRET,
      supabaseUrl: !!process.env[telegramBotConfig.supabase.urlEnv],
      supabaseServiceKey: !!process.env[telegramBotConfig.supabase.serviceKeyEnv],
    },
  });
});

// Перевірити, що Supabase налаштовано: схема запущена, ключ правильний.
router.get('/admin/check-db', async (req, res) => {
  try {
    const { db, T } = await import('./storage.js');
    const tables = [T.users, T.cases, T.sessions, T.submissions, T.meta];
    const results: Record<string, { ok: boolean; error?: string }> = {};
    for (const t of tables) {
      const { error } = await db().from(t).select('*', { count: 'exact', head: true });
      results[t] = error ? { ok: false, error: error.message } : { ok: true };
    }
    const allOk = Object.values(results).every(r => r.ok);
    res.json({ ok: allOk, tables: results });
  } catch (e: any) {
    res.status(500).json({ ok: false, error: e.message });
  }
});

router.post('/admin/save-questions', async (req, res) => {
  const { questions } = req.body || {};
  if (!Array.isArray(questions)) return res.status(400).json({ error: 'questions array required' });
  await setMeta('questions', JSON.stringify(questions));
  // Скинути in-memory кеш питань у цьому інстансі — інші теплі інстанси
  // оновляться через TTL (5 хв).
  const { invalidateQuestionsCache } = await import('./bot.js');
  invalidateQuestionsCache();
  res.json({ ok: true, count: questions.length });
});

router.get('/admin/questions', async (req, res) => {
  const raw = await getMeta('questions');
  res.json({ questions: raw ? JSON.parse(raw) : [] });
});

// Універсальний get/set для bot_meta. Дозволяємо лише whitelisted ключі,
// щоб через адмінку не можна було перезаписати чутливі ключі.
const META_ALLOWED_KEYS = new Set(['min_confirmations', 'collab_lock_minutes']);
router.get('/admin/meta', async (req, res) => {
  const out: Record<string, string> = {};
  for (const k of META_ALLOWED_KEYS) out[k] = (await getMeta(k)) || '';
  res.json({ meta: out });
});
router.post('/admin/meta', async (req, res) => {
  const { key, value } = req.body || {};
  if (!key || !META_ALLOWED_KEYS.has(key)) {
    return res.status(400).json({ error: 'invalid key' });
  }
  await setMeta(String(key), String(value ?? ''));
  res.json({ ok: true });
});

router.post('/admin/set-webhook', async (req, res) => {
  const { url } = req.body || {};
  if (!url) return res.status(400).json({ error: 'url required' });
  const secret = process.env[telegramBotConfig.tg.webhookSecretEnv];
  if (!secret) return res.status(400).json({ error: `Missing ${telegramBotConfig.tg.webhookSecretEnv}` });
  try {
    await setWebhook(url, secret);
    const info = await getWebhookInfo();
    res.json({ ok: true, info });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/admin/webhook-info', async (req, res) => {
  try {
    const info = await getWebhookInfo();
    res.json({ ok: true, info });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/admin/delete-webhook', async (req, res) => {
  await deleteWebhook();
  res.json({ ok: true });
});

// ----------- Де працює бот (Vercel / сервер) — див. botHost.ts -----------
async function readBotHostState() {
  const [webhook, crons, server] = await Promise.all([
    getWebhookInfo(),
    getCronsHost(),
    getServerHeartbeat().catch(() => null),
  ]);
  return {
    updates: (webhook?.url ? 'vercel' : 'server') as BotHost,
    webhook: {
      url: webhook?.url || '',
      pending: webhook?.pending_update_count ?? 0,
      lastError: webhook?.last_error_message || '',
      lastErrorAt: webhook?.last_error_date ? new Date(webhook.last_error_date * 1000).toISOString() : '',
    },
    crons,
    server,
    // Звідки відповідає цей запит адмінки (для підказок в UI).
    adminHost: thisHost(),
    // Куди піде вебхук при перемиканні повідомлень «на Vercel» (null → адреса з браузера).
    vercelWebhookUrl: webhookUrlForThisDeployment(),
  };
}

router.get('/admin/bot-host', async (_req, res) => {
  try {
    res.json(await readBotHostState());
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'internal' });
  }
});

// body: { target: 'updates' | 'crons', host: 'vercel' | 'server', url? }
// url — запасний варіант для локального dev (поза Vercel), див. webhookUrlForThisDeployment.
router.post('/admin/bot-host', async (req, res) => {
  const { target, host, url } = req.body || {};
  if (target !== 'updates' && target !== 'crons') return res.status(400).json({ error: 'bad target' });
  if (host !== 'vercel' && host !== 'server') return res.status(400).json({ error: 'bad host' });
  try {
    if (target === 'crons') {
      await setCronsHost(host);
    } else if (host === 'server') {
      // Без drop_pending_updates: апдейти, що прийдуть у момент перемикання, забере сервер.
      await deleteWebhook();
    } else {
      const webhookUrl = webhookUrlForThisDeployment() || (typeof url === 'string' ? url : '');
      if (!/^https:\/\//.test(webhookUrl)) {
        return res.status(400).json({ error: `Вебхук потребує https-адреси, а вийшло: ${webhookUrl || '(порожньо)'}` });
      }
      const secret = process.env[telegramBotConfig.tg.webhookSecretEnv];
      if (!secret) return res.status(400).json({ error: `Missing ${telegramBotConfig.tg.webhookSecretEnv}` });
      await setWebhook(webhookUrl, secret);
    }
    console.log(`[bot-host] ${req.admin?.login || '?'}: ${target} → ${host}`);
    res.json(await readBotHostState());
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'internal' });
  }
});

// Текст ШІ, який іде разом зі справою. null — справу заливають без тексту.
function aiTextOf(v: any) {
  if (!v || !Array.isArray(v.answers)) return null;
  const answers = v.answers.map((a: any) => String(a ?? ''));
  if (!answers.some(Boolean)) return null;
  const box = Array.isArray(v.box) ? v.box.map(Number) : [];
  return {
    answers,
    page: Number.isInteger(v.page) ? (v.page as number) : null,
    box: box.length === 4 && box.every(Number.isFinite) ? box : null,
    link: v.link === 'weak' ? ('weak' as const) : ('manual' as const),
  };
}

// Завантаження картинки в канал. Приймає base64 PNG/JPEG.
router.post('/admin/upload-case', async (req, res) => {
  const {
    imageBase64, sourcePdf, page, bbox, archive, fund, opys, mode, ord,
    targetSubmissions, pointsRecognition, pointsVerification, difficulty, aiText,
  } = req.body || {};
  if (!imageBase64) return res.status(400).json({ error: 'imageBase64 required' });
  // Архів/Фонд/Опис ідентифікують опис — без них результати не мають сенсу.
  // Поле sprava більше не використовується (видалено з адмінки).
  for (const [k, v] of [['archive', archive], ['fund', fund], ['opys', opys]] as const) {
    if (!v || !String(v).trim()) {
      return res.status(400).json({ error: `Field "${k}" is required` });
    }
  }
  const channelId = process.env[telegramBotConfig.tg.channelIdEnv];
  if (!channelId) return res.status(400).json({ error: `Missing ${telegramBotConfig.tg.channelIdEnv}` });

  // id справи — з опису й id зони: повторна спроба після обриву (або друга вкладка) дає
  // той самий id, і база не прийме справу вдруге.
  const gid = String(bbox?.groupId || '');
  const caseId = gid
    ? createHash('md5').update([archive, fund, opys, gid].map(v => String(v).trim()).join('|')).digest('hex')
    : randomUUID().replace(/-/g, '');

  let messageId = 0;
  try {
    const buf = Buffer.from(imageBase64, 'base64');
    const result = await sendPhotoByBuffer(channelId, buf, 'case.jpg');
    messageId = Number(result?.message_id) || 0;
    const photoArr = result?.photo || [];
    const fileId = photoArr.length ? photoArr[photoArr.length - 1].file_id : '';

    if (mode === 'ai_check') {
      const { addAiCase } = await import('../_core/aiDescriptions.js');
      await addAiCase(
        { archive: String(archive).trim(), fund: String(fund).trim(), opys: String(opys).trim() },
        {
          caseId,
          tgFileId: fileId,
          tgChatId: String(channelId),
          tgMessageId: String(result?.message_id || ''),
          sourcePdf: sourcePdf || '',
          page: String(page || ''),
          bbox: bbox ? JSON.stringify(bbox) : '',
          ord: Number.isFinite(Number(ord)) ? Math.round(Number(ord)) : 0,
          text: aiTextOf(aiText),
        }
      );
      return res.json({ ok: true, caseId, fileId, messageId: result?.message_id });
    }

    await appendCases([
      {
        caseId,
        tgFileId: fileId,
        tgChatId: String(channelId),
        tgMessageId: String(result?.message_id || ''),
        sourcePdf: sourcePdf || '',
        page: String(page || ''),
        bbox: bbox ? JSON.stringify(bbox) : '',
        archive: String(archive).trim(),
        fund: String(fund).trim(),
        opys: String(opys).trim(),
        sprava: '',
        submissionsCount: 0,
        status: 'open',
        createdAt: nowIsoUtc(),
        mode: mode === 'collaborative' ? 'collaborative' : 'parallel',
        currentAnswers: [],
        currentAuthorTgId: '',
        confirmationsCount: 0,
        lockedByTgId: '',
        lockedUntil: '',
        updatedAt: '',
        targetSubmissions: Number.isFinite(Number(targetSubmissions)) && targetSubmissions ? Number(targetSubmissions) : null,
        pointsRecognition: Number.isFinite(Number(pointsRecognition)) && pointsRecognition ? Number(pointsRecognition) : null,
        pointsVerification: Number.isFinite(Number(pointsVerification)) && pointsVerification ? Number(pointsVerification) : null,
        difficulty: difficulty === 'hard' ? 'hard' : 'normal',
      },
    ]);
    res.json({ ok: true, caseId, fileId, messageId: result?.message_id });
  } catch (e: any) {
    if (e?.code === '23505') {
      // Справа вже в базі: зайву картинку прибираємо з каналу.
      if (messageId) await deleteMessage(channelId, messageId);
      return res.json({ ok: true, caseId, duplicate: true });
    }
    res.status(500).json({ error: e.message });
  }
});

// ----- Перевірка картинок опису: пошук порожніх (білих/чорних) і перезаливка -----
// Список справ опису з bbox і учасниками — адмінка сама завантажує кожну картинку
// (через /admin/case-image) і визначає однотонні.
router.get('/admin/case-images-audit', async (req, res) => {
  const archive = String(req.query.archive || '').trim();
  const fund = String(req.query.fund || '').trim();
  const opys = String(req.query.opys || '').trim();
  if (!archive || !fund || !opys) return res.status(400).json({ error: 'archive, fund, opys required' });
  try {
    const { listCasesForImageAudit } = await import('./storage.js');
    res.json({ cases: await listCasesForImageAudit(archive, fund, opys) });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/admin/case-image/:caseId', async (req, res) => {
  try {
    const { getCaseFileId } = await import('./storage.js');
    const fileId = await getCaseFileId(req.params.caseId);
    if (fileId === null) return res.status(404).send('case not found');
    if (!fileId) return res.status(410).send('image unavailable');
    const { tg } = await import('./tg-api.js');
    const info = await tg('getFile', { file_id: fileId });
    const filePath = info?.file_path;
    if (!filePath) return res.status(410).send('telegram file expired');
    const botToken = process.env[telegramBotConfig.tg.botTokenEnv];
    if (!botToken) return res.status(500).send('bot token missing');
    const axios = (await import('axios')).default;
    const upstream = await axios.get(
      `https://api.telegram.org/file/bot${botToken}/${filePath}`,
      { responseType: 'arraybuffer', timeout: 15000 }
    );
    res.setHeader('Content-Type', upstream.headers['content-type'] || 'image/jpeg');
    // Після перезаливки картинка під тим самим URL змінюється — не кешуємо.
    res.setHeader('Cache-Control', 'no-store');
    res.send(Buffer.from(upstream.data));
  } catch (e: any) {
    console.error('admin case-image failed', e?.message || e);
    res.status(502).send('download error');
  }
});

// Підміна картинки наявної справи (той самий case_id). resetDashAnswers — адмін
// явно підтвердив скидання прочерків; сервер усе одно сам перевіряє, що відповіді
// справді лише прочерки, і нічого іншого не скидає.
router.post('/admin/replace-case-image', async (req, res) => {
  const { caseId, imageBase64, resetDashAnswers } = req.body || {};
  if (!caseId || !imageBase64) return res.status(400).json({ error: 'caseId, imageBase64 required' });
  const channelId = process.env[telegramBotConfig.tg.channelIdEnv];
  if (!channelId) return res.status(400).json({ error: `Missing ${telegramBotConfig.tg.channelIdEnv}` });
  try {
    const { getCaseFileId, replaceCaseImage } = await import('./storage.js');
    if ((await getCaseFileId(String(caseId))) === null) return res.status(404).json({ error: 'Справу не знайдено' });
    const result = await sendPhotoByBuffer(channelId, Buffer.from(imageBase64, 'base64'), 'case.jpg');
    const photoArr = result?.photo || [];
    const fileId = photoArr.length ? photoArr[photoArr.length - 1].file_id : '';
    if (!fileId) return res.status(502).json({ error: 'Telegram не повернув file_id' });
    const out = await replaceCaseImage(
      String(caseId),
      { fileId, chatId: String(channelId), messageId: String(result?.message_id || '') },
      resetDashAnswers === true
    );
    res.json({ ok: true, ...out });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// Завантаження розпізнаної справи на ВЕБ-перевірку (вкладка «Веб» у Підготовці справ).
// Картинка → група (як для бота), текст + питання + ai-відповіді → verif_cases.
router.post('/admin/upload-verif-case', async (req, res) => {
  const {
    imageBase64, sourcePdf, page, bbox, archive, fund, opys, questions, aiAnswers,
    targetSubmissions, pointsVerification,
  } = req.body || {};
  if (!imageBase64) return res.status(400).json({ error: 'imageBase64 required' });
  for (const [k, v] of [['archive', archive], ['fund', fund], ['opys', opys]] as const) {
    if (!v || !String(v).trim()) return res.status(400).json({ error: `Field "${k}" is required` });
  }
  const channelId = process.env[telegramBotConfig.tg.channelIdEnv];
  if (!channelId) return res.status(400).json({ error: `Missing ${telegramBotConfig.tg.channelIdEnv}` });
  try {
    const { appendVerifCase } = await import('../_core/verifCases.js');
    const buf = Buffer.from(imageBase64, 'base64');
    const result = await sendPhotoByBuffer(channelId, buf, 'verif-case.jpg');
    const photoArr = result?.photo || [];
    const fileId = photoArr.length ? photoArr[photoArr.length - 1].file_id : '';
    const caseId = await appendVerifCase({
      tgFileId: fileId,
      tgChatId: String(channelId),
      tgMessageId: String(result?.message_id || ''),
      sourcePdf: sourcePdf || '',
      page: String(page || ''),
      bbox: bbox ? JSON.stringify(bbox) : '',
      archive: String(archive).trim(),
      fund: String(fund).trim(),
      opys: String(opys).trim(),
      questions: Array.isArray(questions) ? questions : [],
      aiAnswers: Array.isArray(aiAnswers) ? aiAnswers.map((x: any) => String(x ?? '')) : [],
      verifThreshold: Number.isFinite(Number(targetSubmissions)) && targetSubmissions ? Number(targetSubmissions) : null,
      pointsBase: Number.isFinite(Number(pointsVerification)) && pointsVerification ? Number(pointsVerification) : null,
    });
    res.json({ ok: true, caseId, fileId, messageId: result?.message_id });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// Стан опису перед заливкою (захист від повторної заливки тих самих сторінок).
router.get('/admin/description-upload-status', async (req, res) => {
  const archive = String(req.query.archive || '').trim();
  const fund = String(req.query.fund || '').trim();
  const opys = String(req.query.opys || '').trim();
  if (!archive || !fund || !opys) return res.status(400).json({ error: 'archive/fund/opys required' });
  try {
    const { getDescriptionUploadStatus } = await import('./storage.js');
    res.json(await getDescriptionUploadStatus(archive, fund, opys));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// Per-опис оверрайди порогу підтверджень і базових балів — спільні для бота й
// веб-перевірки (одна трійка archive/fund/opys). null = глобальний дефолт.
router.get('/admin/description-settings', async (req, res) => {
  const { archive, fund, opys } = req.query as Record<string, string>;
  if (!archive || !fund || !opys) return res.status(400).json({ error: 'archive/fund/opys required' });
  try {
    const { getVerifSettingsByDescription } = await import('../_core/verifCases.js');
    const [botSettings, verifSettings] = await Promise.all([
      getCaseSettingsByDescription(archive, fund, opys),
      getVerifSettingsByDescription(archive, fund, opys),
    ]);
    res.json({
      ok: true,
      settings: {
        targetSubmissions: botSettings?.targetSubmissions ?? verifSettings?.verifThreshold ?? null,
        pointsRecognition: botSettings?.pointsRecognition ?? null,
        pointsVerification: botSettings?.pointsVerification ?? verifSettings?.pointsBase ?? null,
        difficulty: botSettings?.difficulty ?? 'normal',
      },
      defaults: {
        targetSubmissions: telegramBotConfig.cases.targetSubmissions,
        pointsRecognition: 3,
        pointsVerification: 1,
        difficulty: 'normal',
      },
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/admin/description-settings', async (req, res) => {
  const { archive, fund, opys, targetSubmissions, pointsRecognition, pointsVerification, difficulty } = req.body || {};
  if (!archive || !fund || !opys) return res.status(400).json({ error: 'archive/fund/opys required' });
  try {
    const { updateVerifSettingsByDescription } = await import('../_core/verifCases.js');
    const patch = {
      targetSubmissions: targetSubmissions === null || targetSubmissions === undefined ? null : Number(targetSubmissions),
      pointsRecognition: pointsRecognition === null || pointsRecognition === undefined ? null : Number(pointsRecognition),
      pointsVerification: pointsVerification === null || pointsVerification === undefined ? null : Number(pointsVerification),
    };
    // Складність — лише для бот-справ (у веб-перевірки її немає).
    const botPatch = difficulty === undefined
      ? patch
      : { ...patch, difficulty: (difficulty === 'hard' ? 'hard' : 'normal') as 'hard' | 'normal' };
    await Promise.all([
      updateCaseSettingsByDescription(archive, fund, opys, botPatch),
      updateVerifSettingsByDescription(archive, fund, opys, patch),
    ]);
    res.json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// Легкий ендпоінт для ProcessDescriptionView: лише список описів (TG + web),
// без юзерів/case-агрегацій. Заміна важкого /admin/overview у refresh().
// Egress: TG-частина — це SQL-aggregate (bot_description_progress RPC, не повний скан),
// web-частина — теж агрегат. Параметр ?source=tg|web|all (за замовч. all) дозволяє
// зекономити запит, якщо адмін свідомо працює лише з одним джерелом.
router.get('/admin/descriptions', async (req, res) => {
  const sourceRaw = String(req.query.source || 'all');
  const source = (sourceRaw === 'tg' || sourceRaw === 'web') ? sourceRaw : 'all';
  try {
    // Реєстр, а не прогрес для учасників: адмін має бачити й приховані описи.
    const { getDescriptionRegistry } = await import('../_core/descriptions.js');

    const wantTg = source === 'all' || source === 'tg';
    const wantWeb = source === 'all' || source === 'web';

    const [tgRows, webRows] = await Promise.all([
      wantTg ? getDescriptionRegistry() : Promise.resolve([]),
      wantWeb
        ? import('../_core/verifCases.js')
            .then(m => m.getVerifDescriptions())
            .catch(e => {
              console.warn('descriptions: web skipped:', e?.message || e);
              return [];
            })
        : Promise.resolve([]),
    ]);

    const tgDescriptions = tgRows.filter(d => d.totalCases > 0).map(d => ({
      key: `${d.archive}|${d.fund}|${d.opys}`,
      name: `${d.archive} ${d.fund}-${d.opys}`,
      earliestCreatedAt: d.createdAt || '',
      totalCases: d.totalCases,
      doneCases: d.totalCases - d.openCases,
      donePct: Math.round(((d.totalCases - d.openCases) / d.totalCases) * 1000) / 10,
      source: 'telegram' as const,
      mode: d.mode,
      purged: d.liveCases === 0,
    }));
    const webDescriptions = (webRows as any[]).map(d => ({
      ...d,
      earliestCreatedAt: d.earliestCreatedAt || '',
      source: 'web' as const,
    }));
    res.json({ descriptions: [...tgDescriptions, ...webDescriptions] });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ----------- Описи в базі: вивантаження, копія, видалення -----------
// Логіка — api/_core/descriptions.ts. Видаляти може лише суперадмін.
router.get('/admin/description-registry', async (_req, res) => {
  try {
    const { getDescriptionRegistry } = await import('../_core/descriptions.js');
    res.json({ descriptions: await getDescriptionRegistry() });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ----------- ШІ-перевірка: підготовка, увімкнення, тексти, зв'язки -----------
// Логіка — api/_core/aiDescriptions.ts і SQL. Помилки SQL-функцій перекладаємо тут.
const AI_ERRORS: Record<string, string> = {
  other_mode: 'В описі вже є справи іншого режиму. Змішувати їх не можна: бали й експорт у них різні.',
  no_cases: 'В описі немає нарізаних справ.',
  incomplete: 'Заливку опису не завершено: у базі не всі справи. Виберіть ті самі файли у вкладці «Підготовка справ» і долийте решту.',
  no_texts: 'В описі немає ШІ-текстів. Спершу завантажте їх.',
  no_fields: 'Не вибрано жодного поля, за яке нараховуються бали.',
  not_found: 'Опис не знайдено.',
  purged: 'Опис уже видалено з бази.',
  has_checks: 'Опис уже перевіряють, тому змінити це не можна: бали рахувалися б по-різному.',
  enabled: 'Спершу вимкніть опис.',
  text_busy: 'Цей текст належить справі, яку вже перевіряють.',
  defeated: 'Цього архівного поганця вже переможено.',
  low_hp: 'Стільки шкоди архівному поганцю вже завдано. Вкажіть більше здоров’я.',
  has_active: 'Спершу треба перемогти нинішнього архівного поганця.',
  not_queued: 'Прибрати можна лише архівного поганця, який ще в черзі.',
  in_rewards: 'Цей бонус є в нагородах. Спершу приберіть його звідти.',
};

// Спільна обгортка: { ok:false, error } від SQL → 409 з поясненням.
const aiRoute =
  (fn: (req: express.Request) => Promise<any>): express.RequestHandler =>
  async (req, res) => {
    try {
      const r = await fn(req);
      if (r?.ok === false) return res.status(409).json({ error: AI_ERRORS[r.error] || r.error });
      res.json(r);
    } catch (e: any) {
      res.status(e?.status || 500).json({ error: e?.message || 'internal' });
    }
  };

const badRequest = (message: string) => Object.assign(new Error(message), { status: 400 });

function descKeyOf(src: any) {
  const pick = (k: string) => String(src?.[k] || '').trim();
  const d = { archive: pick('archive'), fund: pick('fund'), opys: pick('opys') };
  if (!d.archive || !d.fund || !d.opys) throw badRequest('archive/fund/opys required');
  return d;
}

function idOf(v: any): number {
  const id = Number(v);
  if (!Number.isInteger(id) || id <= 0) throw badRequest('id required');
  return id;
}

function neededOf(v: any): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 10) throw badRequest('Кількість перевірок має бути від 1 до 10');
  return n;
}

router.post('/admin/description-prepare', aiRoute(async req => {
  const { prepareDescription } = await import('../_core/aiDescriptions.js');
  const mode = req.body?.mode;
  if (!['ai_check', 'parallel', 'collaborative'].includes(mode)) throw badRequest('mode required');
  return prepareDescription(descKeyOf(req.body), mode, neededOf(req.body?.neededChecks));
}));

router.post('/admin/description-toggle', aiRoute(async req => {
  const { toggleDescription } = await import('../_core/aiDescriptions.js');
  const r = await toggleDescription(descKeyOf(req.body), req.body?.on === true);
  _adminCache.delete('overview');
  return r;
}));

router.post('/admin/description-expect', aiRoute(async req => {
  const { expectCases } = await import('../_core/aiDescriptions.js');
  const v = req.body?.expected;
  if (v !== null && !(Number.isInteger(v) && v > 0)) throw badRequest('expected: число або null');
  return expectCases(idOf(req.body?.id), v);
}));

router.get('/admin/ai-description/:id', aiRoute(async req => {
  const { getAiDescription } = await import('../_core/aiDescriptions.js');
  return (await getAiDescription(idOf(req.params.id))) || { ok: false, error: 'not_found' };
}));

router.get('/admin/ai-texts/:id', aiRoute(async req => {
  const { getAiTextsPage } = await import('../_core/aiDescriptions.js');
  return getAiTextsPage(idOf(req.params.id), Number(req.query.after) || 0);
}));

router.post('/admin/ai-texts/:id', aiRoute(async req => {
  const { insertAiTexts } = await import('../_core/aiDescriptions.js');
  const raw = req.body?.texts;
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > 1000) throw badRequest('texts: 1..1000');
  const texts = raw.map((t: any) => {
    const box = Array.isArray(t?.box) ? t.box.map(Number) : null;
    const page = t?.page === null || t?.page === undefined ? null : Number(t.page);
    return {
      source: String(t?.source || ''),
      page: Number.isInteger(page) ? page : null,
      box: box && box.length === 4 && box.every(Number.isFinite) ? box : null,
      ord: Number(t?.ord) || 0,
      answers: (Array.isArray(t?.answers) ? t.answers : []).map((a: any) => String(a ?? '')),
    };
  });
  return { ok: true, inserted: await insertAiTexts(idOf(req.params.id), texts) };
}));

router.post('/admin/ai-texts-clear', aiRoute(async req => {
  const { clearAiTexts } = await import('../_core/aiDescriptions.js');
  return clearAiTexts(idOf(req.body?.id));
}));

router.post('/admin/ai-links', aiRoute(async req => {
  const { saveAiLinks } = await import('../_core/aiDescriptions.js');
  const pairs = req.body?.pairs;
  if (!Array.isArray(pairs) || pairs.length > 5000) throw badRequest('pairs: 0..5000');
  return saveAiLinks(
    idOf(req.body?.id),
    pairs.map((p: any) => ({
      c: String(p?.c || ''),
      t: p?.t === null || p?.t === undefined ? null : idOf(p.t),
      k: String(p?.k || 'manual'),
    })),
    req.body?.reset === true
  );
}));

router.post('/admin/ai-settings', aiRoute(async req => {
  const { saveAiSettings } = await import('../_core/aiDescriptions.js');
  const { id, neededChecks, questions, scoredFields } = req.body || {};
  const qs = Array.isArray(questions)
    ? questions.map((q: any) => ({
        label: String(q?.label || ''), role: String(q?.role || 'none'), ...(q?.empty === true ? { empty: true } : {}),
      }))
    : null;
  const scored = Array.isArray(scoredFields) ? scoredFields.map(Number).filter(n => Number.isInteger(n) && n >= 0) : null;
  return saveAiSettings(idOf(id), { neededChecks: neededOf(neededChecks), questions: qs, scoredFields: scored });
}));

router.post('/admin/ai-empty-fields', aiRoute(async req => {
  const { saveAiEmptyFields } = await import('../_core/aiDescriptions.js');
  const fields = req.body?.fields;
  if (!Array.isArray(fields) || !fields.every((n: any) => Number.isInteger(n) && n >= 0)) throw badRequest('fields: int[]');
  return saveAiEmptyFields(idOf(req.body?.id), fields);
}));

// ----------- Архівні поганці й бонуси -----------
const textOf = (v: any, max: number) => String(v ?? '').trim().slice(0, max);
// null, якщо поле порожнє; інакше ціле число від 1.
function countOf(v: any, name: string): number | null {
  if (v === null || v === undefined || v === '') return null;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 1 || n > 1_000_000) throw badRequest(`${name}: потрібне ціле число від 1`);
  return n;
}

router.get('/admin/villains', aiRoute(async () => {
  const { getVillainAdmin } = await import('../_core/villains.js');
  const { imagePath } = await import('../_core/siteAuth.js');
  const r = await getVillainAdmin();
  return { ...r, villains: r.villains.map((v: any) => ({ ...v, photo_url: imagePath(v.photo) })) };
}));

router.post('/admin/villains', aiRoute(async req => {
  const { saveVillain } = await import('../_core/villains.js');
  const b = req.body || {};
  const name = textOf(b.name, 60);
  if (!name) throw badRequest('Вкажіть ім’я архівного поганця');
  const maxHp = countOf(b.max_hp, 'Здоров’я');
  if (!maxHp) throw badRequest('Вкажіть здоров’я архівного поганця');
  const rewards = (Array.isArray(b.rewards) ? b.rewards : []).slice(0, 50).map((r: any) => {
    const from = countOf(r?.from, 'Місце') || 1;
    const to = countOf(r?.to, 'Місце');
    if (to !== null && to < from) throw badRequest(`Нагороди: місця ${from}–${to} вказано навпаки`);
    return { from, to, bonus_id: idOf(r?.bonus_id) };
  });
  return saveVillain({
    id: b.id ? idOf(b.id) : null, name, description: textOf(b.description, 700),
    photo: textOf(b.photo, 300), max_hp: maxHp, rewards,
  });
}));

router.post('/admin/villain-photo', aiRoute(async req => {
  const channelId = process.env[telegramBotConfig.tg.channelIdEnv];
  if (!channelId) throw badRequest(`Missing ${telegramBotConfig.tg.channelIdEnv}`);
  if (!req.body?.imageBase64) throw badRequest('imageBase64 required');
  const result = await sendPhotoByBuffer(channelId, Buffer.from(req.body.imageBase64, 'base64'), 'villain.jpg');
  const photo = result?.photo?.at(-1)?.file_id;
  if (!photo) throw new Error('Telegram не прийняв фото');
  const { imagePath } = await import('../_core/siteAuth.js');
  return { photo, photo_url: imagePath(photo) };
}));

router.post('/admin/villain-start', aiRoute(async req =>
  (await import('../_core/villains.js')).startVillain(idOf(req.body?.id))));
router.post('/admin/villain-order', aiRoute(async req =>
  (await import('../_core/villains.js')).orderVillains((Array.isArray(req.body?.ids) ? req.body.ids : []).map(idOf))));
router.post('/admin/villain-delete', aiRoute(async req =>
  (await import('../_core/villains.js')).deleteVillain(idOf(req.body?.id))));

router.post('/admin/bonus', aiRoute(async req => {
  const { saveBonus } = await import('../_core/villains.js');
  const { BONUS_KINDS } = await import('../../src/lib/villains.js');
  const b = req.body || {};
  const kind = BONUS_KINDS[b.kind as keyof typeof BONUS_KINDS];
  const name = textOf(b.name, 60);
  if (!kind) throw badRequest('Невідомий вид бонусу');
  if (!name) throw badRequest('Вкажіть назву бонусу');
  const power = kind.power ? Number(b.power) : null;
  if (power !== null && (!Number.isFinite(power) || power < 1 || power > (kind.multiplier ? 2 : 1000))) {
    throw badRequest(kind.multiplier ? 'Множник має бути від 1 до 2' : `${kind.power}: число від 1 до 1000`);
  }
  return saveBonus({
    id: b.id ? idOf(b.id) : null, kind: b.kind, name, description: textOf(b.description, 300), power,
    charges: countOf(b.charges, 'Заряди'), hours: countOf(b.hours, 'Години'), enabled: b.enabled !== false,
  });
}));
router.post('/admin/bonus-delete', aiRoute(async req =>
  (await import('../_core/villains.js')).deleteBonus(idOf(req.body?.id))));

router.post('/admin/description-exported', async (req, res) => {
  const { archive, fund, opys } = req.body || {};
  if (!archive || !fund || !opys) return res.status(400).json({ error: 'archive/fund/opys required' });
  try {
    const { markDescriptionExported } = await import('../_core/descriptions.js');
    await markDescriptionExported(String(archive), String(fund), String(opys));
    res.json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/admin/description-backup', async (req, res) => {
  const { archive, fund, opys, after } = req.query as Record<string, string>;
  if (!archive || !fund || !opys) return res.status(400).json({ error: 'archive/fund/opys required' });
  try {
    const { getDescriptionBackupPage } = await import('../_core/descriptions.js');
    res.json(await getDescriptionBackupPage(archive, fund, opys, after || ''));
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/admin/description-purge', async (req, res) => {
  if (!req.admin?.isSuper) return res.status(403).json({ error: 'Видаляти описи може лише суперадмін' });
  const { archive, fund, opys } = req.body || {};
  if (!archive || !fund || !opys) return res.status(400).json({ error: 'archive/fund/opys required' });
  try {
    const { purgeDescriptionBatch } = await import('../_core/descriptions.js');
    const r = await purgeDescriptionBatch(String(archive), String(fund), String(opys));
    if (!r.ok) {
      return res.status(409).json({
        error: r.error === 'not_done' ? 'В описі є незавершені справи' : 'Опис не позначено як вивантажений',
      });
    }
    _adminCache.delete('overview');
    res.json(r);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/admin/verif-descriptions', async (req, res) => {
  try {
    const { getVerifDescriptions } = await import('../_core/verifCases.js');
    res.json({ descriptions: await getVerifDescriptions() });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/admin/verif-submissions-by-description', async (req, res) => {
  const archive = String(req.query.archive || '');
  const fund = String(req.query.fund || '');
  const opys = String(req.query.opys || '');
  if (!archive || !fund || !opys) return res.status(400).json({ error: 'archive, fund, opys required' });
  try {
    const { getVerifSubmissionsByDescription } = await import('../_core/verifCases.js');
    const { questions, submissions } = await getVerifSubmissionsByDescription(archive, fund, opys);
    res.json({ ok: true, questions, submissions });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// Авто-нарізка: фронт шле картинку сторінки → ми просимо Gemini bbox-и.
router.post('/admin/detect-bboxes', async (req, res) => {
  const { imageBase64, mime, apiKey, geminiKey } = req.body || {};
  // Підтримуємо обидва імені поля для backward-compat.
  const key = apiKey || geminiKey;
  if (!imageBase64 || !key) {
    return res.status(400).json({ error: 'imageBase64 + apiKey required' });
  }
  try {
    const result = await detectCaseBoxes(imageBase64, mime || 'image/jpeg', key);
    if (result.boxes.length === 0) {
      console.log(`[detect-bboxes] empty result (${result.model}), raw:`, result.raw?.slice(0, 500));
    }
    res.json({ ok: true, ...result });
  } catch (e: any) {
    const detail = e?.response?.data ? JSON.stringify(e.response.data).slice(0, 500) : e.message;
    res.status(500).json({ error: detail });
  }
});

// bbox справи → компактні частини [page, x, y, w] (4 знаки) для Кроку 2 експорту:
// там з них рахується порядок справ на скані. Решта полів bbox клієнту не потрібна.
function compactBbox(raw: unknown): number[][] | null {
  try {
    const j = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const parts = Array.isArray((j as any)?.parts) ? (j as any).parts : [];
    const r4 = (v: any) => Math.round(Number(v) * 10000) / 10000;
    const out = parts
      .filter((p: any) => Number.isFinite(Number(p?.page)) && Number.isFinite(Number(p?.y)))
      .map((p: any) => [Number(p.page), r4(p.x), r4(p.y), r4(p.w)]);
    return out.length ? out : null;
  } catch {
    return null;
  }
}

// Перетворює collab-справу на запис у форматі submission для уніфікованого експорту.
function collabCaseToSubmission(
  c: any,
  displayName: string,
  confirmations: Array<{ tg_id: string; display_name: string; kind: string; at: string }>
) {
  return {
    case_id: c.caseId,
    tg_id: c.currentAuthorTgId || '',
    display_name: displayName,
    submitted_at: c.updatedAt || c.createdAt,
    answers: Array.isArray(c.currentAnswers) ? c.currentAnswers : [],
    source_link: '',
    archive: c.archive || '',
    fund: c.fund || '',
    opys: c.opys || '',
    sprava: c.sprava || '',
    source_pdf: c.sourcePdf || '',
    page: c.page || '',
    is_collab: true,
    bbox_parts: compactBbox(c.bbox),
    confirmations_count: c.confirmationsCount || 0,
    case_status: c.status,
    confirmations,
  };
}

router.get('/admin/results', async (req, res) => {
  const limit = Math.min(parseInt((req.query.limit as string) || '500', 10) || 500, 5000);
  try {
    const {
      getRecentSubmissions,
      getMeta,
      getRecentCollabCases,
      getDisplayNamesMap,
      getConfirmationsForCases,
    } = await import('./storage.js');
    const [subs, qRaw, collab] = await Promise.all([
      getRecentSubmissions(limit),
      getMeta('questions'),
      getRecentCollabCases(limit),
    ]);
    const collabFiltered = collab.filter(c => c.confirmationsCount > 0);
    const allUserIds = new Set<string>(collabFiltered.map(c => c.currentAuthorTgId).filter(Boolean));
    const confirms = await getConfirmationsForCases(collabFiltered.map(c => c.caseId));
    for (const cf of confirms) allUserIds.add(cf.tgId);
    const names = await getDisplayNamesMap([...allUserIds]);
    const confirmsByCase = new Map<string, typeof confirms>();
    for (const cf of confirms) {
      const arr = confirmsByCase.get(cf.caseId) || [];
      arr.push(cf);
      confirmsByCase.set(cf.caseId, arr);
    }
    const collabAsSubs = collabFiltered.map(c => {
      const list = (confirmsByCase.get(c.caseId) || [])
        .sort((a, b) => a.at.localeCompare(b.at))
        .map(cf => ({ tg_id: cf.tgId, display_name: names[cf.tgId] || '', kind: cf.kind, at: cf.at }));
      return collabCaseToSubmission(c, names[c.currentAuthorTgId] || '', list);
    });
    let questions: any[] = [];
    try {
      questions = qRaw ? JSON.parse(qRaw) : [];
      if (!Array.isArray(questions)) questions = [];
    } catch {
      questions = [];
    }
    // Веб-перевірка (окремі таблиці) — додаємо як рядки з source='web'.
    const { getRecentVerifResults } = await import('../_core/verifCases.js');
    let webResults: any[] = [];
    try {
      webResults = await getRecentVerifResults(limit);
    } catch (e: any) {
      console.warn('results: web verif skipped:', e?.message || e);
    }
    // Об'єднуємо і сортуємо за датою. Телеграм-рядки тегаємо source='telegram'.
    const tg = [...subs, ...collabAsSubs].map((s: any) => ({ ...s, source: s.source || 'telegram' }));
    const merged = [...tg, ...webResults]
      .sort((a: any, b: any) => String(b.submitted_at || '').localeCompare(String(a.submitted_at || '')))
      .slice(0, limit);
    res.json({ ok: true, questions, submissions: merged });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/admin/submissions-by-description', async (req, res) => {
  const archive = String(req.query.archive || '');
  const fund = String(req.query.fund || '');
  const opys = String(req.query.opys || '');
  if (!archive || !fund || !opys) {
    return res.status(400).json({ error: 'archive, fund, opys required' });
  }
  try {
    const { findDescription, getAiSubmissions } = await import('../_core/aiDescriptions.js');
    const reg = await findDescription({ archive, fund, opys });
    if (reg?.mode === 'ai_check') return res.json({ ok: true, ...(await getAiSubmissions(reg)) });
    const {
      getSubmissionsByDescription,
      getCollabCasesByDescription,
      getDisplayNamesMap,
      getConfirmationsForCases,
      getCaseBboxes,
    } = await import('./storage.js');
    const [subs, qRaw, collab] = await Promise.all([
      getSubmissionsByDescription(archive, fund, opys),
      getMeta('questions'),
      getCollabCasesByDescription(archive, fund, opys),
    ]);
    const collabFiltered = collab.filter(c => c.confirmationsCount > 0);
    const allUserIds = new Set<string>(collabFiltered.map(c => c.currentAuthorTgId).filter(Boolean));
    const confirms = await getConfirmationsForCases(collabFiltered.map(c => c.caseId));
    for (const cf of confirms) allUserIds.add(cf.tgId);
    const names = await getDisplayNamesMap([...allUserIds]);
    const confirmsByCase = new Map<string, typeof confirms>();
    for (const cf of confirms) {
      const arr = confirmsByCase.get(cf.caseId) || [];
      arr.push(cf);
      confirmsByCase.set(cf.caseId, arr);
    }
    const collabAsSubs = collabFiltered.map(c => {
      const list = (confirmsByCase.get(c.caseId) || [])
        .sort((a, b) => a.at.localeCompare(b.at))
        .map(cf => ({ tg_id: cf.tgId, display_name: names[cf.tgId] || '', kind: cf.kind, at: cf.at }));
      return collabCaseToSubmission(c, names[c.currentAuthorTgId] || '', list);
    });
    let questions: any[] = [];
    try {
      questions = qRaw ? JSON.parse(qRaw) : [];
      if (!Array.isArray(questions)) questions = [];
    } catch {
      questions = [];
    }
    // Звичайні submissions bbox не мають — добираємо з bot_cases (лише для справ цього опису).
    const subBboxes = subs.length ? await getCaseBboxes(subs.map((s: any) => s.case_id)) : {};
    const subsWithPos = subs.map((s: any) => ({ ...s, bbox_parts: compactBbox(subBboxes[s.case_id]) }));
    const merged = [...subsWithPos, ...collabAsSubs].sort((a: any, b: any) =>
      String(b.submitted_at || '').localeCompare(String(a.submitted_at || ''))
    );
    res.json({ ok: true, questions, submissions: merged });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ----------- Integrity check (Перевірка доброчесності) -----------
// Знаходимо пари submissions для однієї справи, де якась відповідь
// відрізняється від попередньої більше ніж на 5 символів (Levenshtein).
// Допомагає виявити користувачів, які вводять текст «від балди».
// Точна відстань. Раніше — повна матриця m×n на кожне порівняння: ~5 с CPU на
// перерахунок (93 тис. порівнянь довгих полів). Тепер без зміни результату
// (звірено на всіх реальних парах + фазинг): спільні префікс/суфікс відрізаємо
// (на відстань не впливають), а DP рахуємо лише в діагональній смузі ширини k
// (Ukkonen): результат ≤ k — точний, інакше подвоюємо k аж до повної матриці.
// Майже однакові рядки (типовий випадок) коштують O(k·n) замість O(n²).
function levenshtein(a: string, b: string, minBand = 5): number {
  if (a === b) return 0;
  let s = 0, ea = a.length, eb = b.length;
  while (s < ea && s < eb && a.charCodeAt(s) === b.charCodeAt(s)) s++;
  while (ea > s && eb > s && a.charCodeAt(ea - 1) === b.charCodeAt(eb - 1)) { ea--; eb--; }
  const m = ea - s, n = eb - s;
  if (m === 0) return n;
  if (n === 0) return m;
  const full = Math.max(m, n);
  const BIG = full + 1;
  let prev = new Uint32Array(n + 1);
  let curr = new Uint32Array(n + 1);
  for (let k = Math.max(minBand, Math.abs(m - n), 1); ; k *= 2) {
    const band = Math.min(k, full);
    const top = Math.min(n, band);
    for (let j = 0; j <= top; j++) prev[j] = j;
    if (top < n) prev[top + 1] = BIG;
    for (let i = 1; i <= m; i++) {
      const lo = i - band > 1 ? i - band : 1;
      const hi = i + band < n ? i + band : n;
      curr[lo - 1] = lo === 1 ? i : BIG;
      const ca = a.charCodeAt(s + i - 1);
      for (let j = lo; j <= hi; j++) {
        const del = prev[j] + 1;
        const ins = curr[j - 1] + 1;
        const sub = prev[j - 1] + (ca === b.charCodeAt(s + j - 1) ? 0 : 1);
        curr[j] = del < ins ? (del < sub ? del : sub) : (ins < sub ? ins : sub);
      }
      if (hi < n) curr[hi + 1] = BIG;
      const t = prev; prev = curr; curr = t;
    }
    const d = prev[n];
    if (d <= band || band >= full) return d;
  }
}

// Тимчасово вимкнено (2026-10): найдорожчий за CPU ендпоінт (~4 с CPU і ~9 МБ JSON на
// кожне відкриття, кеш майже не влучає, бо бот пише підтвердження весь день), а ліміт
// Active CPU на Hobby — 4 год/міс. Код лишається; щоб увімкнути — false тут і
// INTEGRITY_DISABLED у TelegramAdminTab.tsx. Дії з парами/бани працюють як і раніше.
const INTEGRITY_DISABLED = true;

router.get('/admin/integrity', async (req, res) => {
  if (INTEGRITY_DISABLED) {
    return res.status(503).json({
      error: 'integrity_disabled',
      message: 'Перевірку доброчесності тимчасово вимкнено для економії ресурсів сервера.',
    });
  }
  const threshold = Math.max(0, parseInt((req.query.threshold as string) || '5', 10) || 5);
  const includeResolved = String(req.query.includeResolved || '') === '1';
  // НАЙВАЖЧИЙ ендпоінт: тягне ВСЕ — submissions, confirmations, cases, reviews
  // (~30 МБ egress за перерахунок). Тому кеш двошаровий, валідований watermark-ом
  // (count + max(timestamp) трьох таблиць): in-memory + durable у bot_meta —
  // останній переживає холодні старти serverless. nocache=1 — примусовий перерахунок.
  // Версія логіки порівняння (бамп → стара кеш-відповідь не віддається). v2: виключили
  // поле «коментар розпізнавача» з порівняння.
  const cacheKey = `integrity-v2-${threshold}-${includeResolved ? 1 : 0}`;
  const metaKey = `integrity_cache_v2:${threshold}:${includeResolved ? 1 : 0}`;
  try {
    const {
      getAllSubmissionsOrdered,
      getMeta,
      setMeta,
      getAllConfirmationsWithAnswers,
      getAllCasesSlim,
      getDisplayNamesMap,
      getAllIntegrityReviews,
      getIntegrityWatermark,
      integrityPairKey,
    } = await import('./storage.js');

    const watermark = await getIntegrityWatermark();
    if (req.query.nocache !== '1') {
      const memCached = cacheGet(cacheKey);
      if (memCached?.watermark === watermark && memCached.payload) {
        return res.json({ ...memCached.payload, cached: true });
      }
      try {
        const raw = await getMeta(metaKey);
        const stored = raw ? JSON.parse(raw) : null;
        if (stored?.watermark === watermark && stored.payload) {
          cacheSet(cacheKey, stored, 120 * 60_000);
          return res.json({ ...stored.payload, cached: true });
        }
      } catch (e: any) {
        console.warn('integrity durable cache read failed', e?.message || e);
      }
    }

    const [subs, qRaw, confirms, cases, reviews] = await Promise.all([
      getAllSubmissionsOrdered(),
      getMeta('questions'),
      getAllConfirmationsWithAnswers(),
      getAllCasesSlim(),
      getAllIntegrityReviews(),
    ]);
    // Мапа resolved-пар: ключ "caseId|first|second" (відсортовані tg_id) → review.
    const resolvedMap = new Map<string, any>();
    for (const r of reviews) {
      resolvedMap.set(`${r.caseId}|${r.firstTgId}|${r.secondTgId}`, r);
    }
    let questions: any[] = [];
    try {
      questions = qRaw ? JSON.parse(qRaw) : [];
      if (!Array.isArray(questions)) questions = [];
    } catch {
      questions = [];
    }

    // Поля, які НЕ беремо до уваги в перевірці доброчесності: вільний коментар
    // розпізнавача — це довільний текст, тож розбіжність у ньому не є ознакою
    // недоброчесності. Матч за нормалізованою назвою поля (регістр/пробіли).
    const normLabel = (s: string) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
    const INTEGRITY_EXCLUDED_LABELS = ['коментар розпізнавача'];
    const excludedFieldIdx = new Set<number>();
    questions.forEach((q, idx) => {
      const label = normLabel(q?.label);
      if (INTEGRITY_EXCLUDED_LABELS.some(ex => label.includes(ex))) excludedFieldIdx.add(idx);
    });

    // Уніфікований формат "запису": case_id, tgId, displayName, submittedAt, answers, метадані.
    type Entry = {
      caseId: string;
      tgId: string;
      displayName: string;
      submittedAt: string;
      answers: string[];
      archive: string;
      fund: string;
      opys: string;
    };

    const caseById = new Map<string, any>();
    for (const c of cases) caseById.set(c.caseId, c);

    // Імена для collab-юзерів (parallel вже має display_name денормалізовано).
    const namesMap = await getDisplayNamesMap([...new Set(confirms.map(c => c.tgId))]);

    const entries: Entry[] = [];
    for (const s of subs) {
      entries.push({
        caseId: s.case_id,
        tgId: s.tg_id || '',
        displayName: s.display_name || '',
        submittedAt: s.submitted_at || '',
        answers: Array.isArray(s.answers) ? s.answers.map(String) : [],
        archive: s.archive || '',
        fund: s.fund || '',
        opys: s.opys || '',
      });
    }
    for (const c of confirms) {
      // Пусті снапшоти (старі записи до міграції або edit-intent без подальшого submit)
      // не дають корисної інформації для порівняння — пропускаємо.
      if (!c.answers || c.answers.length === 0) continue;
      const cs = caseById.get(c.caseId);
      entries.push({
        caseId: c.caseId,
        tgId: c.tgId,
        displayName: namesMap[c.tgId] || '',
        submittedAt: c.at,
        answers: c.answers,
        archive: cs?.archive || '',
        fund: cs?.fund || '',
        opys: cs?.opys || '',
      });
    }

    // Групуємо за case_id, сортуємо за датою.
    const byCase = new Map<string, Entry[]>();
    for (const e of entries) {
      const arr = byCase.get(e.caseId) || [];
      arr.push(e);
      byCase.set(e.caseId, arr);
    }
    for (const arr of byCase.values()) {
      arr.sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));
    }

    const diffs: any[] = [];
    for (const [caseId, list] of byCase) {
      if (list.length < 2) continue;
      // Порівнюємо ВСІ пари (a < b) — якщо в одній зі справ є кілька різних відповідей,
      // хочемо бачити всі підозрілі замінники.
      for (let i = 0; i < list.length; i++) {
        for (let j = i + 1; j < list.length; j++) {
          const a = list[i];
          const b = list[j];
          // Один і той самий користувач — пропускаємо (це не «двоє різних увели по-різному»).
          if (a.tgId && b.tgId && a.tgId === b.tgId) continue;
          const aa = a.answers;
          const bb = b.answers;
          const fieldDiffs: any[] = [];
          const max = Math.max(aa.length, bb.length, questions.length);
          for (let k = 0; k < max; k++) {
            if (excludedFieldIdx.has(k)) continue; // напр. «коментар розпізнавача»
            const va = String(aa[k] ?? '');
            const vb = String(bb[k] ?? '');
            if (va === vb) continue;
            const d = levenshtein(va, vb, threshold);
            if (d > threshold) {
              fieldDiffs.push({
                questionIndex: k,
                questionLabel: questions[k]?.label || `Q${k + 1}`,
                from: va,
                to: vb,
                distance: d,
              });
            }
          }
          if (fieldDiffs.length === 0) continue;
          const pair = integrityPairKey(a.tgId, b.tgId);
          const key = `${caseId}|${pair.first}|${pair.second}`;
          const review = resolvedMap.get(key);
          if (review && !includeResolved) continue;
          diffs.push({
            caseId,
            archive: a.archive || b.archive || '',
            fund: a.fund || b.fund || '',
            opys: a.opys || b.opys || '',
            first: { tgId: a.tgId, displayName: a.displayName, submittedAt: a.submittedAt },
            second: { tgId: b.tgId, displayName: b.displayName, submittedAt: b.submittedAt },
            fields: fieldDiffs,
            review: review
              ? {
                  action: review.action,
                  penalizedTgId: review.penalizedTgId || '',
                  at: review.at,
                }
              : null,
          });
        }
      }
    }

    diffs.sort((a, b) =>
      String(b.second.submittedAt || '').localeCompare(String(a.second.submittedAt || ''))
    );
    const integrityPayload = { ok: true, threshold, totalCases: byCase.size, diffs };
    const cacheEntry = { watermark, payload: integrityPayload };
    cacheSet(cacheKey, cacheEntry, 120 * 60_000);
    try {
      await setMeta(metaKey, JSON.stringify(cacheEntry));
    } catch (e: any) {
      console.warn('integrity durable cache write failed', e?.message || e);
    }
    res.json(integrityPayload);
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// Зняти бали з користувача за недоброчесний ввід + повідомити його.
// Формулювання м'яке, без слова «штраф» — це навчальний меседж, не покарання.
router.post('/admin/penalize', async (req, res) => {
  const { tgId, points, caseId, archive, fund, opys, fields, pairTgIdA, pairTgIdB } = req.body || {};
  if (!tgId || !Number.isFinite(points) || points <= 0) {
    return res.status(400).json({ error: 'tgId і додатній points обовʼязкові' });
  }
  try {
    const { getUser, patchUser } = await import('./storage.js');
    const user = await getUser(String(tgId));
    if (!user) return res.status(404).json({ error: 'Користувача не знайдено' });
    const newTotal = Math.round((user.totalPoints - Number(points)) * 100) / 100;
    await patchUser(user.tgId, { totalPoints: newTotal });

    const descLine = archive || fund || opys
      ? `\nОпис: <b>${String(archive || '')} ${String(fund || '')}-${String(opys || '')}</b>`
      : '';
    const safeFields = Array.isArray(fields)
      ? fields
          .filter((f: any) => f && (f.label || f.text))
          .map((f: any) => {
            const label = String(f.label || '').replace(/[&<>]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[ch] as string));
            const text = String(f.text || '').replace(/[&<>]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[ch] as string));
            return `• <b>${label}</b>: ${text || '—'}`;
          })
          .join('\n')
      : '';

    const text =
      `Привіт! Ваша відповідь на одну зі справ помітно відрізнялась від того, що було на зображенні.${descLine}\n\n` +
      (safeFields ? `Ваша відповідь, яка викликала питання:\n${safeFields}\n\n` : '') +
      `Щоб усі могли довіряти результатам, ми скоригували ваш баланс на −${points} балів. Новий баланс: <b>${newTotal}</b>.\n\n` +
      `Будь ласка, переписуйте текст саме так, як він на зображенні — навіть з помилками і скороченнями. Дякуємо за розуміння 🙏`;

    // Фіксуємо пару як вирішену, щоб вона зникла зі списку «Перевірка доброчесності».
    if (caseId && pairTgIdA && pairTgIdB) {
      try {
        const { addIntegrityReview } = await import('./storage.js');
        await addIntegrityReview(String(caseId), String(pairTgIdA), String(pairTgIdB), 'penalized', String(tgId));
      } catch (e) {
        console.error('addIntegrityReview (penalize) failed', e);
      }
    }

    try {
      const { sendMessage } = await import('./tg-api.js');
      await sendMessage(user.tgId, text);
    } catch (e: any) {
      // Користувача оновили, але повідомлення не дійшло — повертаємо успіх + warning.
      return res.json({ ok: true, newTotal, warning: `Бали знято, але повідомлення не доставлено: ${e?.message || e}` });
    }
    res.json({ ok: true, newTotal });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// Позначити пару як «не потребує штрафу» — більше не зʼявлятиметься у списку.
router.post('/admin/integrity/dismiss', async (req, res) => {
  const { caseId, pairTgIdA, pairTgIdB } = req.body || {};
  if (!caseId || !pairTgIdA || !pairTgIdB) {
    return res.status(400).json({ error: 'caseId, pairTgIdA, pairTgIdB обовʼязкові' });
  }
  try {
    const { addIntegrityReview } = await import('./storage.js');
    await addIntegrityReview(String(caseId), String(pairTgIdA), String(pairTgIdB), 'dismissed');
    res.json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// Відкотити рішення по парі (повертає її в список).
router.post('/admin/integrity/reopen', async (req, res) => {
  const { caseId, pairTgIdA, pairTgIdB } = req.body || {};
  if (!caseId || !pairTgIdA || !pairTgIdB) {
    return res.status(400).json({ error: 'caseId, pairTgIdA, pairTgIdB обовʼязкові' });
  }
  try {
    const { db, T, integrityPairKey } = await import('./storage.js');
    const { first, second } = integrityPairKey(String(pairTgIdA), String(pairTgIdB));
    const { error } = await db()
      .from(T.integrityReviews)
      .delete()
      .eq('case_id', String(caseId))
      .eq('first_tg_id', first)
      .eq('second_tg_id', second);
    if (error) throw error;
    res.json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// Заблокувати користувача (перевірка доброчесності): після цього він не може
// виконати жодну дію — бот і веб повертають texts.bannedNotice. Бан за tg_id;
// для web-юзера (tg_id="web:…") це водночас банить його унікальний нік.
router.post('/admin/integrity/ban', async (req, res) => {
  const { tgId, reason, caseId, pairTgIdA, pairTgIdB } = req.body || {};
  if (!tgId) return res.status(400).json({ error: 'tgId обовʼязковий' });
  try {
    const { getUser, setUserBanned, addIntegrityReview } = await import('./storage.js');
    const { isWebUserId } = await import('../_core/webUsers.js');
    const user = await getUser(String(tgId));
    if (!user) return res.status(404).json({ error: 'Користувача не знайдено' });
    await setUserBanned(String(tgId), true, String(reason || ''), req.admin!.login);

    // Якщо передано пару — прибираємо її зі списку «Перевірка доброчесності».
    if (caseId && pairTgIdA && pairTgIdB) {
      try {
        await addIntegrityReview(String(caseId), String(pairTgIdA), String(pairTgIdB), 'dismissed');
      } catch (e) {
        console.error('addIntegrityReview (ban) failed', e);
      }
    }

    // Повідомляємо лише TG-юзерів (web:… не мають приватного чату з ботом).
    if (!isWebUserId(String(tgId))) {
      try {
        const { sendMessage } = await import('./tg-api.js');
        await sendMessage(String(tgId), telegramBotConfig.texts.bannedNotice);
      } catch (e: any) {
        return res.json({ ok: true, warning: `Заблоковано, але повідомлення не доставлено: ${e?.message || e}` });
      }
    }
    res.json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// Список заблокованих користувачів (для адмінки).
router.get('/admin/banned-users', async (req, res) => {
  try {
    const { getBannedUsers } = await import('./storage.js');
    res.json({ ok: true, users: await getBannedUsers() });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// Розблокувати користувача (відкат бана).
router.post('/admin/integrity/unban', async (req, res) => {
  const { tgId } = req.body || {};
  if (!tgId) return res.status(400).json({ error: 'tgId обовʼязковий' });
  try {
    const { setUserBanned } = await import('./storage.js');
    await setUserBanned(String(tgId), false);
    res.json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ----- Бонусні бали / штрафи від адміністратора -----
// Адмін зазначає кількість і причину; користувач отримує повідомлення в Telegram.
// kind='bonus' (деф.) — нарахування, kind='penalty' — списання. Зміна йде і в
// lifetime-total, і в місячний рейтинг поточного місяця, атомарними RPC.
router.post('/admin/grant-bonus', async (req, res) => {
  const { tgId, points, reason } = req.body || {};
  const isPenalty = req.body?.kind === 'penalty';
  const pts = Math.round(Number(points) * 100) / 100;
  if (!tgId || !Number.isFinite(pts) || pts <= 0) {
    return res.status(400).json({ error: 'tgId і додатній points обовʼязкові' });
  }
  if (!reason || !String(reason).trim()) {
    return res.status(400).json({ error: isPenalty ? 'Вкажіть причину штрафу' : 'Вкажіть причину нарахування' });
  }
  const delta = isPenalty ? -pts : pts;
  try {
    const { getUser, incTotalPoints, incMonthlyPoints } = await import('./storage.js');
    const { kyivMonthString } = await import('./scheduler.js');
    const { isWebUserId } = await import('../_core/webUsers.js');
    const user = await getUser(String(tgId));
    if (!user) return res.status(404).json({ error: 'Користувача не знайдено' });

    const [newTotal] = await Promise.all([
      incTotalPoints(user.tgId, delta),
      incMonthlyPoints(kyivMonthString(), user.tgId, delta, user.displayName),
    ]);

    // Повідомляємо лише TG-юзерів (web:… не мають приватного чату з ботом).
    if (!isWebUserId(String(tgId))) {
      const esc = (s: string) => s.replace(/[&<>]/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[ch] as string));
      const tpl = isPenalty ? telegramBotConfig.texts.penaltyApplied : telegramBotConfig.texts.bonusGranted;
      const text = tpl
        .replace('{points}', String(pts))
        .replace('{reason}', esc(String(reason).trim()))
        .replace('{total}', String(Math.round(newTotal * 100) / 100));
      try {
        const { sendMessage } = await import('./tg-api.js');
        await sendMessage(user.tgId, text);
      } catch (e: any) {
        const what = isPenalty ? 'Бали знято' : 'Бали нараховано';
        return res.json({ ok: true, newTotal, warning: `${what}, але повідомлення не доставлено: ${e?.message || e}` });
      }
    }
    res.json({ ok: true, newTotal });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ===================== АДМІН-РОЗСИЛКИ (broadcast) =====================

// Нормалізує вхідну межу періоду. date-only (YYYY-MM-DD) трактуємо як UTC-північ;
// `to` лишаємо як є (фронт надсилає вже-ексклюзивну межу = наступна доба).
function normBound(v: any): string | null {
  const s = String(v || '').trim();
  if (!s) return null;
  const iso = s.length <= 10 ? `${s}T00:00:00.000Z` : s;
  const t = Date.parse(iso);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

// Список доступних кнопок (для UI). Береться зі спільного каталогу.
router.get('/admin/broadcast/buttons', async (req, res) => {
  const { BROADCAST_BUTTONS } = await import('../../src/telegram-bot/config.js');
  res.json({ buttons: BROADCAST_BUTTONS.map(b => ({ action: b.action, label: b.label })) });
});

// Прев'ю кількості отримувачів за критеріями (RPC, egress = одне число).
router.post('/admin/broadcast/preview', async (req, res) => {
  const { from, to, maxCases } = req.body || {};
  const fromIso = normBound(from);
  const toIso = normBound(to);
  const max = parseInt(String(maxCases), 10);
  if (!fromIso || !toIso) return res.status(400).json({ error: 'Невірний період (from/to)' });
  if (!Number.isFinite(max) || max < 1) return res.status(400).json({ error: 'maxCases має бути ≥ 1' });
  if (Date.parse(toIso) <= Date.parse(fromIso)) return res.status(400).json({ error: '"to" має бути пізніше "from"' });
  try {
    const { broadcastPreviewCount } = await import('./storage.js');
    const count = await broadcastPreviewCount(fromIso, toIso, max);
    res.json({ count, from: fromIso, to: toIso, maxCases: max });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// Створення кампанії: формуємо вибірку (RPC), наповнюємо recipients і одразу
// домелюємо перший шматок у межах HTTP-бюджету (решту добʼє cron-tick).
router.post('/admin/broadcast', async (req, res) => {
  const { title, body, buttons, from, to, maxCases } = req.body || {};
  const fromIso = normBound(from);
  const toIso = normBound(to);
  const max = parseInt(String(maxCases), 10);
  const text = String(body || '').trim();
  if (!text) return res.status(400).json({ error: 'Текст повідомлення обовʼязковий' });
  if (!fromIso || !toIso) return res.status(400).json({ error: 'Невірний період (from/to)' });
  if (!Number.isFinite(max) || max < 1) return res.status(400).json({ error: 'maxCases має бути ≥ 1' });
  try {
    const { BROADCAST_BUTTONS } = await import('../../src/telegram-bot/config.js');
    const allowed = new Set(BROADCAST_BUTTONS.map(b => b.action));
    const btns: string[] = Array.isArray(buttons) ? buttons.filter((b: any) => allowed.has(b)) : [];

    const { broadcastSelectRecipients, createBroadcast } = await import('./storage.js');
    const recipients = await broadcastSelectRecipients(fromIso, toIso, max);
    if (recipients.length === 0) return res.status(400).json({ error: 'Вибірка порожня — нікому надсилати' });

    const broadcast = await createBroadcast({
      title: String(title || '').trim(),
      body: text,
      buttons: btns,
      critFrom: fromIso,
      critTo: toIso,
      critMax: max,
      createdBy: req.admin!.login,
      recipients,
    });

    // Стартуємо доставку одразу, але з коротким бюджетом, щоб HTTP не висів.
    const { drainBroadcast } = await import('./broadcast.js');
    const result = await drainBroadcast(broadcast.id, 20_000).catch(e => {
      console.error('initial drainBroadcast failed', e);
      return null;
    });
    const fresh = await (await import('./storage.js')).getBroadcast(broadcast.id);
    res.json({ broadcast: fresh || broadcast, drain: result });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/admin/broadcasts', async (req, res) => {
  try {
    const { listBroadcasts } = await import('./storage.js');
    res.json({ broadcasts: await listBroadcasts(50) });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/admin/broadcast/:id', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad id' });
  try {
    const { getBroadcast } = await import('./storage.js');
    const broadcast = await getBroadcast(id);
    if (!broadcast) return res.status(404).json({ error: 'not found' });
    res.json({ broadcast });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// Ручне «продовжити надсилання» — щоб не чекати cron-tick на хвості великої розсилки.
router.post('/admin/broadcast/:id/drain', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad id' });
  try {
    const { drainBroadcast } = await import('./broadcast.js');
    const result = await drainBroadcast(id, 45_000);
    const broadcast = await (await import('./storage.js')).getBroadcast(id);
    res.json({ result, broadcast });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

router.post('/admin/broadcast/:id/cancel', async (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!Number.isFinite(id)) return res.status(400).json({ error: 'bad id' });
  try {
    const { getBroadcast, setBroadcastStatus } = await import('./storage.js');
    const bc = await getBroadcast(id);
    if (!bc) return res.status(404).json({ error: 'not found' });
    if (bc.status === 'done') return res.status(400).json({ error: 'Кампанію вже завершено' });
    await setBroadcastStatus(id, 'canceled', { finishedAt: true });
    res.json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ----- Профіль юзера: повна інформація (вкл. приватні поля), для адмін-UI -----
router.get('/admin/user-profile/:tgId', async (req, res) => {
  try {
    const { getUser, getUserBanInfo } = await import('./storage.js');
    const u = await getUser(req.params.tgId);
    if (!u) return res.status(404).json({ error: 'not found' });
    // Окремий точковий запит, а не u.banned: getUser може віддати закешований рядок,
    // і після бана/розбана з картки статус показувався б застарілим.
    const ban = await getUserBanInfo(u.tgId);
    const tgLink = u.tgUsername
      ? `https://t.me/${u.tgUsername}`
      : `tg://user?id=${u.tgId}`;
    res.json({
      tgId: u.tgId,
      displayName: u.displayName,
      totalPoints: u.totalPoints,
      status: u.status,
      source: u.source,
      partnerId: u.partnerId,
      createdAt: u.createdAt,
      // публічні
      city: u.city,
      region: u.region,
      photoFileId: u.photoFileId,
      hasPhoto: !!u.photoFileId,
      // приватні
      tgUsername: u.tgUsername,
      tgLink,
      phoneNumber: u.phoneNumber,
      facebookUrl: u.facebookUrl,
      photoMessageId: u.photoMessageId,
      banned: !!ban,
      banReason: ban?.banReason || '',
      bannedAt: ban?.bannedAt || '',
      bannedBy: ban?.bannedBy || '',
    });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'internal' });
  }
});

// Проксі аватара юзера. Авторизація — той самий cron-secret (як решта /admin/*).
router.get('/admin/user-photo/:tgId', async (req, res) => {
  try {
    const { getUser } = await import('./storage.js');
    const u = await getUser(req.params.tgId);
    const { tg } = await import('./tg-api.js');
    // Пріоритет — фото, завантажене в профіль бота. Якщо його немає, беремо
    // аватар з Telegram (для стендапу важливо показати бодай якесь обличчя).
    let fileId = u?.photoFileId || '';
    if (!fileId) {
      try {
        const photos = await tg('getUserProfilePhotos', { user_id: req.params.tgId, limit: 1 });
        const sizes = photos?.photos?.[0];
        if (Array.isArray(sizes) && sizes.length) fileId = sizes[sizes.length - 1]?.file_id || '';
      } catch (e: any) {
        console.error('getUserProfilePhotos failed', e?.message || e);
      }
    }
    if (!fileId) return res.status(404).send('no photo');
    const info = await tg('getFile', { file_id: fileId });
    const filePath = info?.file_path;
    if (!filePath) return res.status(410).send('telegram file expired');
    const botToken = process.env[telegramBotConfig.tg.botTokenEnv];
    if (!botToken) return res.status(500).send('bot token missing');
    const axios = (await import('axios')).default;
    const upstream = await axios.get(
      `https://api.telegram.org/file/bot${botToken}/${filePath}`,
      { responseType: 'arraybuffer', timeout: 15000 }
    );
    res.setHeader('Content-Type', upstream.headers['content-type'] || 'image/jpeg');
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.send(Buffer.from(upstream.data));
  } catch (e: any) {
    console.error('user-photo failed', e?.message || e);
    res.status(502).send('download error');
  }
});

router.get('/admin/overview', async (req, res) => {
  // Кеш 5 хв. Раніше тут тягнули getAllUsers + getAllCases (повний скан з JSONB) —
  // це був головний винуватець egress адмінки. Тепер: компактний select юзерів
  // (5 полів) + getDescriptionProgressViaRpc (агрегати, без рядків кейсів).
  if (req.query.nocache !== '1') {
    const cached = cacheGet('overview');
    if (cached) return res.json({ ...cached, cached: true });
  }
  const target = telegramBotConfig.cases.targetSubmissions;
  const { getCompactUsersForOverview, getDescriptionProgressViaRpc } = await import('./storage.js');
  const { getPurgedKeys } = await import('../_core/descriptions.js');
  const [purged, compactUsers, tgDescRaw] = await Promise.all([
    getPurgedKeys(),
    getCompactUsersForOverview(),
    getDescriptionProgressViaRpc(target),
  ]);
  const tgDescriptions = tgDescRaw.map(d => ({
    key: `${d.archive}|${d.fund}|${d.opys}`,
    name: `${d.archive} ${d.fund}-${d.opys}`,
    earliestCreatedAt: d.earliestCreatedAt,
    totalCases: d.totalCases,
    doneCases: d.doneCases,
    donePct: d.totalCases > 0 ? Math.round((d.doneCases / d.totalCases) * 1000) / 10 : 0,
    source: 'telegram' as const,
    purged: purged.has(`${d.archive}|${d.fund}|${d.opys}`),
  }));
  // Веб-описи (окремі таблиці) — тегаємо source='web'.
  let webDescriptions: any[] = [];
  try {
    const { getVerifDescriptions } = await import('../_core/verifCases.js');
    webDescriptions = (await getVerifDescriptions()).map(d => ({ ...d, earliestCreatedAt: '', source: 'web' as const }));
  } catch (e: any) {
    console.warn('overview: web descriptions skipped:', e?.message || e);
  }
  const descriptions = [...tgDescriptions, ...webDescriptions];
  const fullyDoneDescriptions = descriptions.filter(d => d.totalCases > 0 && d.doneCases >= d.totalCases).length;
  // Загальні лічильники кейсів — сума агрегатів по описах (без повного скану).
  const totalCases = tgDescriptions.reduce((s, d) => s + d.totalCases, 0);
  const doneCases = tgDescriptions.reduce((s, d) => s + d.doneCases, 0);
  const donePct = totalCases > 0 ? Math.round((doneCases / totalCases) * 1000) / 10 : 0;
  const payload = {
    users: compactUsers.sort((a, b) => b.totalPoints - a.totalPoints),
    cases: totalCases,
    progress: { totalCases, doneCases, donePct },
    descriptions,
    fullyDoneDescriptions,
  };
  cacheSet('overview', payload, 5 * 60_000);
  res.json(payload);
});

router.get('/admin/today-stats', async (req, res) => {
  // Кеш 2 хв — частий refresh адмінкою + 2 повних скани таблиць activity.
  if (req.query.nocache !== '1') {
    const cached = cacheGet('today-stats');
    if (cached) return res.json({ ...cached, cached: true });
  }
  const tz = telegramBotConfig.dispatch.timezone || 'Europe/Kyiv';
  const stats = await getTodayActivity(tz);
  const payload = { ...stats, timezone: tz };
  cacheSet('today-stats', payload, 2 * 60_000);
  res.json(payload);
});

// Місячний рейтинг: список доступних місяців + лідерборд обраного місяця.
// month='' (або не передано) → поточний/найновіший. Бали спільні (TG + web).
router.get('/admin/monthly', async (req, res) => {
  try {
    const { getMonthlyMonths, getMonthlyLeaderboard } = await import('./storage.js');
    const months = await getMonthlyMonths();
    const month = String(req.query.month || '') || months[0] || '';
    const leaderboard = month ? await getMonthlyLeaderboard(month) : [];
    res.json({ months, month, leaderboard });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// Прогноз завершення фонду: бот (живі агрегати) + ШІ поза ботом (контрольні
// точки конфіга). Формула — у computeFundEtaFromStats (scheduler.ts).
router.get('/admin/fund-eta', async (_req, res) => {
  const target = telegramBotConfig.cases.targetSubmissions;
  const { short, long } = telegramBotConfig.fund.rateWindowsDays;
  const { getFundEtaStats } = await import('./storage.js');
  const stats = await getFundEtaStats(target, short, long);
  res.json(computeFundEtaFromStats(stats));
});

router.get('/admin/daily-activity', async (req, res) => {
  const tz = telegramBotConfig.dispatch.timezone || 'Europe/Kyiv';
  const days = Math.max(1, Math.min(365, parseInt(String(req.query.days || '30'), 10) || 30));
  const sourceRaw = String(req.query.source || 'all');
  const source = (sourceRaw === 'telegram' || sourceRaw === 'web') ? sourceRaw : 'all';
  // Дуже важкий: пагінація 3-х таблиць за N днів. Кешуємо 10 хв за ключем (days, source).
  const cacheKey = `daily-${days}-${source}`;
  if (req.query.nocache !== '1') {
    const cached = cacheGet(cacheKey);
    if (cached) return res.json({ ...cached, cached: true });
  }
  const series = await getDailyActivity(tz, days, source);
  const payload = { timezone: tz, days: series, source };
  cacheSet(cacheKey, payload, 10 * 60_000);
  res.json(payload);
});

router.post('/admin/recompute-case', async (req, res) => {
  const { caseId } = req.body || {};
  const count = await recomputeCaseSubmissionCount(caseId);
  res.json({ ok: true, count });
});

// ===================== ОПИСОВИЙ ПАЗЛ =====================
// Корпус нормалізованих слів із розпізнаних колаб-заголовків — для визначення
// «виданих» слів (тих, яких у базі ще немає на момент збереження фрази).
async function buildRecognizedWordCorpus(): Promise<{ corpus: Set<string>; titleConfigured: boolean }> {
  const { getRecognizedCollabAnswers } = await import('./storage.js');
  const { titleFieldIndex, wordsInText } = await import('./puzzle.js');
  const qRaw = await getMeta('questions');
  let questions: any[] = [];
  try {
    questions = qRaw ? JSON.parse(qRaw) : [];
    if (!Array.isArray(questions)) questions = [];
  } catch {
    questions = [];
  }
  const titleIdx = titleFieldIndex(questions);
  const corpus = new Set<string>();
  if (titleIdx >= 0) {
    const answersList = await getRecognizedCollabAnswers(3000);
    for (const ans of answersList) {
      const title = String(ans[titleIdx] ?? '');
      if (!title) continue;
      for (const w of wordsInText(title)) corpus.add(w);
    }
  }
  return { corpus, titleConfigured: titleIdx >= 0 };
}

// «Видані» слова фрази: collectible-слова, яких немає в корпусі. Якщо поле title
// не налаштоване — нічого не видаємо (визначити неможливо).
async function computeGivenForSentence(
  sentence: string,
  ctx: { corpus: Set<string>; titleConfigured: boolean }
): Promise<string[]> {
  if (!ctx.titleConfigured) return [];
  const { collectibleWords } = await import('./puzzle.js');
  return collectibleWords(sentence, telegramBotConfig.puzzle.stopwords).filter(
    w => !ctx.corpus.has(w)
  );
}

// Речення дня (read).
router.get('/admin/puzzle', async (req, res) => {
  const date = String(req.query.date || '') || kyivDateString();
  try {
    const { getPuzzle } = await import('./storage.js');
    const p = await getPuzzle(date);
    res.json({ date, sentence: p?.sentence || '' });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// Зберегти речення дня.
router.post('/admin/puzzle', async (req, res) => {
  const { date, sentence } = req.body || {};
  const d = String(date || '') || kyivDateString();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) {
    return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
  }
  try {
    const { upsertPuzzle } = await import('./storage.js');
    const ctx = await buildRecognizedWordCorpus();
    const given = await computeGivenForSentence(String(sentence || ''), ctx);
    await upsertPuzzle(d, String(sentence || ''), given);
    res.json({ ok: true, date: d, given });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// Індикатор наявності: скільки вже розпізнаних колаб-заголовків містять кожне
// слово речення. Це орієнтир (слова реально трапляються в архіві), НЕ гарантія,
// що слово збереться саме сьогодні.
router.get('/admin/puzzle/word-availability', async (req, res) => {
  const sentence = String(req.query.sentence || '');
  try {
    const { getRecognizedCollabAnswers } = await import('./storage.js');
    const { collectibleWords, titleFieldIndex, wordsInText } = await import('./puzzle.js');
    const qRaw = await getMeta('questions');
    let questions: any[] = [];
    try {
      questions = qRaw ? JSON.parse(qRaw) : [];
      if (!Array.isArray(questions)) questions = [];
    } catch {
      questions = [];
    }
    const titleIdx = titleFieldIndex(questions);
    const words = collectibleWords(sentence, telegramBotConfig.puzzle.stopwords);
    const counts = new Map<string, number>(words.map(w => [w, 0]));
    if (titleIdx >= 0 && words.length > 0) {
      const answersList = await getRecognizedCollabAnswers(3000);
      for (const ans of answersList) {
        const title = String(ans[titleIdx] ?? '');
        if (!title) continue;
        const tw = wordsInText(title);
        for (const w of words) if (tw.has(w)) counts.set(w, (counts.get(w) || 0) + 1);
      }
    }
    res.json({
      sentence,
      titleConfigured: titleIdx >= 0,
      words: words.map(w => ({ word: w, count: counts.get(w) || 0 })),
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// Зведення дня: фраза + учасники (нік, зібрано/підтверджено) відсортовані за
// підтвердженими, потім зібраними + переможці.
router.get('/admin/puzzle/progress', async (req, res) => {
  const date = String(req.query.date || '') || kyivDateString();
  try {
    const {
      getPuzzle,
      getPuzzleProgressForDate,
      getPuzzleWinners,
      getDisplayNamesMap,
    } = await import('./storage.js');
    const { collectibleWords } = await import('./puzzle.js');
    const [puzzle, rows, winners] = await Promise.all([
      getPuzzle(date),
      getPuzzleProgressForDate(date),
      getPuzzleWinners(date),
    ]);
    const targets = puzzle
      ? collectibleWords(puzzle.sentence, telegramBotConfig.puzzle.stopwords)
      : [];
    const targetSet = new Set(targets);
    const givenWords = (puzzle?.givenWords || []).filter(w => targetSet.has(w));
    const givenSet = new Set(givenWords);
    // «Ціль» = слова, які треба зібрати (без виданих).
    const mustSet = new Set(targets.filter(w => !givenSet.has(w)));
    const total = mustSet.size;
    const agg = new Map<string, { collected: number; confirmed: number }>();
    // Статус кожного слова фрази по кожному учаснику (для детальної таблиці).
    const wordMap = new Map<string, Record<string, 'confirmed' | 'unconfirmed'>>();
    for (const r of rows) {
      const a = agg.get(r.tgId) || { collected: 0, confirmed: 0 };
      // Лічильники — лише по словах, які треба зібрати (видані не рахуємо).
      if (mustSet.has(r.word)) {
        a.collected++;
        if (r.status === 'confirmed') a.confirmed++;
      }
      agg.set(r.tgId, a);
      if (targetSet.has(r.word)) {
        const m = wordMap.get(r.tgId) || {};
        m[r.word] = r.status as 'confirmed' | 'unconfirmed';
        wordMap.set(r.tgId, m);
      }
    }
    const tgIds = [...agg.keys()];
    const names = await getDisplayNamesMap(tgIds);
    const placeByTg = new Map(winners.map(w => [w.tgId, w.place]));
    const participants = tgIds
      .map(tgId => ({
        tgId,
        displayName: names[tgId] || '',
        collected: agg.get(tgId)!.collected,
        confirmed: agg.get(tgId)!.confirmed,
        place: placeByTg.get(tgId) ?? null,
        words: wordMap.get(tgId) || {},
      }))
      .sort((a, b) => b.confirmed - a.confirmed || b.collected - a.collected);
    res.json({
      date,
      sentence: puzzle?.sentence || '',
      total,
      words: targets,
      givenWords,
      participants,
      winners: winners.map(w => ({ ...w, displayName: names[w.tgId] || '' })),
    });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// Усі пазли (минулі й майбутні), за зростанням дати.
router.get('/admin/puzzles', async (req, res) => {
  try {
    const { getAllPuzzles } = await import('./storage.js');
    const puzzles = await getAllPuzzles();
    res.json({ puzzles: puzzles.map(p => ({ date: p.dateKyiv, sentence: p.sentence })) });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// Масове заповнення: кожна фраза — на найближчий ПОРОЖНІЙ день, починаючи зі
// startDate (за замовч. сьогодні, Київ), не перезаписуючи вже задані дні.
// dryRun=true — лише прев'ю (нічого не зберігаємо).
function addDaysIso(dateStr: string, n: number): string {
  const [y, m, d] = dateStr.split('-').map(Number);
  const t = Date.UTC(y, m - 1, d) + n * 86_400_000;
  const dt = new Date(t);
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${dt.getUTCFullYear()}-${mm}-${dd}`;
}

router.post('/admin/puzzle/bulk', async (req, res) => {
  const body = req.body || {};
  const dryRun = body.dryRun === true;
  const phrases = Array.isArray(body.phrases)
    ? body.phrases.map((s: any) => String(s).trim()).filter(Boolean)
    : [];
  const startDate = String(body.startDate || '') || kyivDateString();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(startDate)) {
    return res.status(400).json({ error: 'startDate must be YYYY-MM-DD' });
  }
  if (phrases.length === 0) {
    return res.status(400).json({ error: 'phrases required' });
  }
  try {
    const { getAllPuzzles, upsertPuzzle } = await import('./storage.js');
    const all = await getAllPuzzles();
    const filled = new Set(all.filter(p => p.sentence.trim()).map(p => p.dateKyiv));
    const assignments: Array<{ date: string; sentence: string }> = [];
    let cursor = startDate;
    for (const sentence of phrases) {
      while (filled.has(cursor)) cursor = addDaysIso(cursor, 1);
      assignments.push({ date: cursor, sentence });
      filled.add(cursor);
      cursor = addDaysIso(cursor, 1);
    }
    if (!dryRun) {
      const ctx = await buildRecognizedWordCorpus();
      for (const a of assignments) {
        const given = await computeGivenForSentence(a.sentence, ctx);
        await upsertPuzzle(a.date, a.sentence, given);
      }
    }
    res.json({ ok: true, dryRun, assignments });
  } catch (e: any) {
    res.status(500).json({ error: e.message });
  }
});

// ===================== WIDGET PARTNERS CRUD =====================
// Реєстрація партнерських сайтів, які встановлюють віджет blukach. Ключ
// показується ОДИН РАЗ на створення — далі тільки sha256 у БД.
router.get('/admin/partners', async (req, res) => {
  try {
    const { listPartners } = await import('../_core/partners.js');
    res.json({ partners: await listPartners() });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'internal' });
  }
});

// Статистика партнерів за період [from, to). За замовчуванням — останні 30 днів.
router.get('/admin/partners/stats', async (req, res) => {
  const now = new Date();
  const defaultFrom = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
  const from = String(req.query.from || defaultFrom.toISOString());
  const to = String(req.query.to || now.toISOString());
  try {
    const { getPartnerStats } = await import('../_core/partners.js');
    res.json({ stats: await getPartnerStats(from, to), from, to });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'internal' });
  }
});

router.post('/admin/partners', async (req, res) => {
  const { partnerId, name, nicknamePrefix, allowedOrigins, customization } = req.body || {};
  if (!partnerId || !name || !nicknamePrefix) {
    return res.status(400).json({ error: 'partnerId, name, nicknamePrefix required' });
  }
  if (!/^[a-z0-9-]{2,40}$/.test(partnerId)) {
    return res.status(400).json({ error: 'partnerId: lowercase letters, digits, hyphens, 2-40 chars' });
  }
  const origins = Array.isArray(allowedOrigins) ? allowedOrigins.map(String).filter(Boolean) : [];
  try {
    const { createPartner } = await import('../_core/partners.js');
    const result = await createPartner({ partnerId, name, nicknamePrefix, allowedOrigins: origins, customization });
    res.json({ partner: result.partner, apiKey: result.apiKey });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'internal' });
  }
});

router.patch('/admin/partners/:id', async (req, res) => {
  const { name, nicknamePrefix, allowedOrigins, active, customization } = req.body || {};
  try {
    const { updatePartner } = await import('../_core/partners.js');
    await updatePartner(req.params.id, {
      name,
      nicknamePrefix,
      allowedOrigins,
      active,
      customization,
    });
    res.json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'internal' });
  }
});

router.delete('/admin/partners/:id', async (req, res) => {
  try {
    const { deletePartner } = await import('../_core/partners.js');
    await deletePartner(req.params.id);
    res.json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'internal' });
  }
});

// ----------- Вікторина (стрімова гра) -----------
// Керування зі сторінки /quiz (адмін-логін). Питання — з конфігу; у Telegram
// вони НЕ надсилаються, бот лише приймає відповіді учасників.

// Живий стан для сторінки ведучого. `since` — курсор по id відповідей, щоб
// щосекундний polling добирав лише нові рядки (а не всю стрічку).
router.get('/admin/quiz/live', async (req, res) => {
  const since = Number(req.query.since || 0) || 0;
  try {
    const { getQuizState, listQuizAnswers, getQuizLeaderboard } = await import('./storage.js');
    const { publicState, quizQuestions } = await import('./quiz.js');
    const state = await getQuizState();
    const pub = publicState(state);
    const questions = quizQuestions();
    const q = pub.status === 'idle' ? undefined : questions[state.qIndex];
    const answers = state.sessionId ? await listQuizAnswers(state.sessionId, since) : [];
    // Рейтинг тягнемо лише коли він міг змінитись (перше завантаження або
    // зʼявився новий переможець) — інакше null і сторінка лишає попередній.
    // Це знімає ~3600 зайвих запитів за годину стріму (polling 1/с).
    const needScores = since === 0 || answers.some(a => a.isWinner);
    const leaderboard = needScores ? await getQuizLeaderboard(15) : null;
    res.json({
      state: pub,
      // Еталонну відповідь віддаємо: сторінка показує її на екрані, коли час вийшов.
      // note з конфігу НЕ віддаємо — /quiz бачать усі глядачі стріму.
      question: q
        ? { index: state.qIndex, text: q.text, answer: (q.answers || [])[0] || '' }
        : null,
      answers,
      leaderboard,
      config: {
        answerSeconds: telegramBotConfig.quiz.answerSeconds,
        pointsPerWin: telegramBotConfig.quiz.pointsPerWin,
        total: questions.length,
      },
    });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'internal' });
  }
});

// Перелік питань (для попереднього перегляду сценарію стріму).
router.get('/admin/quiz/questions', async (req, res) => {
  const { quizQuestions } = await import('./quiz.js');
  res.json({
    questions: quizQuestions().map((q, i) => ({
      index: i,
      text: q.text,
      answer: (q.answers || [])[0] || '',
    })),
  });
});

router.post('/admin/quiz/start', async (req, res) => {
  try {
    const { startQuiz, publicState } = await import('./quiz.js');
    res.json({ ok: true, state: publicState(await startQuiz()) });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'internal' });
  }
});

router.post('/admin/quiz/next', async (req, res) => {
  try {
    const { nextQuestion, publicState } = await import('./quiz.js');
    res.json({ ok: true, state: publicState(await nextQuestion()) });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'internal' });
  }
});

// Перезапустити таймер поточного питання (дати учасникам ще часу).
router.post('/admin/quiz/restart-timer', async (req, res) => {
  try {
    const { restartTimer, publicState } = await import('./quiz.js');
    res.json({ ok: true, state: publicState(await restartTimer()) });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'internal' });
  }
});

router.post('/admin/quiz/stop', async (req, res) => {
  try {
    const { stopQuiz, publicState } = await import('./quiz.js');
    res.json({ ok: true, state: publicState(await stopQuiz()) });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'internal' });
  }
});

// Повне скидання: бали + усі відповіді + стан (вікторина зупиняється).
router.post('/admin/quiz/reset', async (req, res) => {
  try {
    const { resetQuiz } = await import('./storage.js');
    await resetQuiz();
    res.json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'internal' });
  }
});

// ----------- Архівний стендап -----------
// Друга вкладка сторінки /quiz. Бали спільні з вікториною (bot_quiz_scores).

router.get('/admin/standup/live', async (req, res) => {
  try {
    const { getStandupState, listStandupSignups, countStandupVotes, listStandupRounds, getQuizLeaderboard } =
      await import('./storage.js');
    const { publicState, standupQuestions } = await import('./standup.js');
    const state = await getStandupState();
    const pub = publicState(state);
    const questions = standupQuestions();
    const q = pub.status === 'idle' ? undefined : questions[state.qIndex];

    const [signups, votes, rounds, leaderboard] = await Promise.all([
      state.sessionId ? listStandupSignups(state.sessionId, state.qIndex) : Promise.resolve([]),
      state.sessionId ? countStandupVotes(state.sessionId, state.qIndex) : Promise.resolve({}),
      state.sessionId ? listStandupRounds(state.sessionId) : Promise.resolve([]),
      getQuizLeaderboard(15),
    ]);

    res.json({
      state: pub,
      question: q ? { index: state.qIndex, text: q.text } : null,
      // Черга з лічильником лайків — картки на сторінці ведучого.
      signups: signups.map(s => ({ ...s, likes: (votes as Record<string, number>)[s.tgId] || 0 })),
      rounds,
      leaderboard,
      config: {
        thinkSeconds: telegramBotConfig.standup.thinkSeconds,
        voteSeconds: telegramBotConfig.standup.voteSeconds,
        pointsPerWin: telegramBotConfig.standup.pointsPerWin,
        total: questions.length,
      },
    });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'internal' });
  }
});

router.post('/admin/standup/start', async (req, res) => {
  try {
    const { startStandup, publicState } = await import('./standup.js');
    res.json({ ok: true, state: publicState(await startStandup()) });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'internal' });
  }
});

// Викликати учасника на сцену (клік по картці в черзі).
router.post('/admin/standup/call', async (req, res) => {
  const tgId = String((req.body || {}).tg_id || '').trim();
  if (!tgId) return res.status(400).json({ error: 'tg_id required' });
  try {
    const { callPerformer, publicState } = await import('./standup.js');
    res.json({ ok: true, state: publicState(await callPerformer(tgId)) });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'internal' });
  }
});

// Запустити хвилинний лічильник голосування за поточний виступ.
router.post('/admin/standup/vote-timer', async (req, res) => {
  try {
    const { startVoteTimer, publicState } = await import('./standup.js');
    res.json({ ok: true, state: publicState(await startVoteTimer()) });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'internal' });
  }
});

// Повернутись до фази обдумування (перезапустити хвилину на жарт).
router.post('/admin/standup/restart-thinking', async (req, res) => {
  try {
    const { restartThinking, publicState } = await import('./standup.js');
    res.json({ ok: true, state: publicState(await restartThinking()) });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'internal' });
  }
});

// Наступна тема: закриває раунд (нарахування переможцям) і йде далі.
router.post('/admin/standup/next', async (req, res) => {
  try {
    const { nextRound, publicState } = await import('./standup.js');
    const { state, winners } = await nextRound();
    res.json({ ok: true, state: publicState(state), winners });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'internal' });
  }
});

router.post('/admin/standup/stop', async (req, res) => {
  try {
    const { stopStandup, publicState } = await import('./standup.js');
    const { state, winners } = await stopStandup();
    res.json({ ok: true, state: publicState(state), winners });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'internal' });
  }
});

// Скидання стендапу: черги, лайки, підсумки раундів. Бали не чіпає — вони
// спільні з вікториною (для них окрема кнопка на вкладці «Вікторина»).
router.post('/admin/standup/reset', async (req, res) => {
  try {
    const { resetStandup } = await import('./storage.js');
    await resetStandup();
    res.json({ ok: true });
  } catch (e: any) {
    res.status(500).json({ error: e?.message || 'internal' });
  }
});

export default router;
