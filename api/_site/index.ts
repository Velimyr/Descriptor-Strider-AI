// API сайту (/api/site). Сайт рівнозначний боту: ті самі справи, бали й правила —
// усе рахує та сама SQL-логіка, тут лише обгортка.
//
// Економія лімітів: одна дія = 1 запит до бази (+1 на перевірку людини раз на хвилину);
// рейтинг і прогрес однакові для всіх, тому їх віддає CDN, а не функція.
import express, { NextFunction, Request, Response } from 'express';
import axios from 'axios';
import { telegramBotConfig } from '../../src/telegram-bot/config.js';
import {
  AiAction, AiCase, getAiMy, nextAiCase, submitAiCase,
} from '../_core/aiDescriptions.js';
import { isCommentField, getUnconfirmedTotal } from '../_core/pendingPoints.js';
import { mergeWebUserIntoTelegram } from '../_core/linking.js';
import { getProgress } from '../_core/progress.js';
import { BONUS_ERRORS, getMarks, getPartners, getVillainState } from '../_core/villains.js';
import { SIGNS } from '../../src/lib/villains.js';
import { unmark } from '../../src/lib/emptyField.js';
import { issueSessionToken, verifySessionToken } from '../_core/sessionToken.js';
import {
  SITE_SESSION, createSiteLogin, finishSiteLogin, imagePath, imageSigned, verifyInitData,
} from '../_core/siteAuth.js';
import { afterClose, recentDiffs } from '../_telegram/aiCheck.js';
import { buildOpysUrl } from '../_telegram/bot.js';
import { activate } from '../_telegram/villain.js';
import {
  KeywordValidationError, MAX_VARIANTS, createKeywordBlock, listKeywordBlocksWithStatus, removeKeywordBlock,
} from '../_telegram/keywords.js';
import { kyivMonthString } from '../_telegram/scheduler.js';
import {
  BotUser, db, getMonthlyLeaderboard, getMonthlyMonths, getUser, patchUser, userExistsByDisplayNameCi,
} from '../_telegram/storage.js';
import { tg } from '../_telegram/tg-api.js';

const PREFIX = process.env.TABLE_PREFIX ?? 'bot_';
const BOT_USERNAME = process.env.TELEGRAM_BOT_USERNAME || 'descriptorstriderbot';

const router = express.Router();

class SiteError extends Error {
  constructor(public status: number, public code: string, message = code) {
    super(message);
  }
}

type Handler = (req: Request, res: Response) => Promise<unknown>;
const route = (fn: Handler) => async (req: Request, res: Response) => {
  try {
    await fn(req, res);
  } catch (e: any) {
    if (e instanceof SiteError) return void res.status(e.status).json({ error: e.code, message: e.message });
    console.error(`site ${req.method} ${req.path} failed`, e?.message || e);
    if (!res.headersSent) res.status(500).json({ error: 'internal' });
  }
};

// ---------- сесія ----------

// Людину перечитуємо з бази не частіше ніж раз на хвилину: бан діє із затримкою до 60 с,
// зате кожна відповідь — на один запит дешевша.
const USER_TTL_MS = 60_000;
const users = new Map<string, { user: BotUser; until: number }>();

async function siteUser(tgId: string, fresh = false): Promise<BotUser | null> {
  const hit = users.get(tgId);
  if (!fresh && hit && hit.until > Date.now()) return hit.user;
  const user = await getUser(tgId);
  if (users.size > 500) users.clear();
  if (user) users.set(tgId, { user, until: Date.now() + USER_TTL_MS });
  else users.delete(tgId);
  return user;
}

function tokenUserId(req: Request): string {
  const m = /^Bearer\s+(.+)$/.exec(req.header('Authorization') || '');
  const p = m && verifySessionToken(m[1]);
  // Старі сесії «ніком» і сесії віджета сюди не підходять: вхід лише через бота.
  if (!p || p.partnerId !== SITE_SESSION) throw new SiteError(401, 'no_session');
  return p.tgId;
}

const BANNED = () => new SiteError(403, 'banned', telegramBotConfig.texts.bannedNotice);

function authed(fn: (req: Request, res: Response, user: BotUser) => Promise<unknown>, fresh = false) {
  return route(async (req, res) => {
    const user = await siteUser(tokenUserId(req), fresh);
    if (!user) throw new SiteError(401, 'no_session');
    if (user.banned) throw BANNED();
    await fn(req, res, user);
  });
}

// Відповіді з особистими даними не має зберігати жоден кеш.
router.use((_req: Request, res: Response, next: NextFunction) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

// ---------- вхід ----------

router.post('/auth/start', route(async (_req, res) => {
  const { code, secret, number } = await createSiteLogin();
  res.json({ code, secret, number, link: `https://t.me/${BOT_USERNAME}?start=login_${code}` });
}));

router.post('/auth/status', route(async (req, res) => {
  const b = req.body || {};
  const r = await finishSiteLogin(String(b.code || ''), String(b.secret || ''));
  if (r.status !== 'ok') return res.json({ status: r.status });
  // Бали старої веб-сесії «ніком», якщо вона була в цьому браузері, переходять людині.
  const old = b.old_token ? verifySessionToken(String(b.old_token)) : null;
  if (old?.tgId.startsWith('web:')) {
    await mergeWebUserIntoTelegram(old.tgId, r.tgId).catch(e =>
      console.error('site: old web session merge failed', e?.message || e)
    );
  }
  res.json({ status: 'ok', token: issueSessionToken(r.tgId, SITE_SESSION) });
}));

router.post('/auth/webapp', route(async (req, res) => {
  const tgId = verifyInitData(String((req.body || {}).init_data || ''));
  if (!tgId) throw new SiteError(401, 'bad_init_data');
  if (!(await siteUser(tgId))) throw new SiteError(404, 'start_bot');
  res.json({ token: issueSessionToken(tgId, SITE_SESSION) });
}));

// ---------- людина ----------

router.get('/me', route(async (req, res) => {
  const { data, error } = await db().rpc(`${PREFIX}site_me`, { p_tg_id: tokenUserId(req) });
  if (error) throw error;
  if (!data) throw new SiteError(401, 'no_session');
  const { banned, ...me } = data as any;
  if (banned) throw BANNED();
  res.json(me);
}));

router.get('/profile', authed(async (_req, res, u) => {
  res.json({
    name: u.displayName, city: u.city, region: u.region, facebook: u.facebookUrl, paused: u.status === 'paused',
    // Фото й контакт додаються лише в боті.
    has_photo: !!u.photoFileId, has_contact: !!(u.phoneNumber || u.tgUsername),
  });
}, true));

router.post('/profile', authed(async (req, res, u) => {
  const b = req.body || {};
  const patch: Partial<BotUser> = {};
  if (b.name !== undefined) {
    const name = String(b.name).trim().replace(/\s+/g, ' ').slice(0, 32);
    if (!name || name.startsWith('/')) throw new SiteError(400, 'bad_name', 'Введіть ім’я для рейтингу.');
    if (name !== u.displayName) {
      if (await userExistsByDisplayNameCi(name, u.tgId)) {
        throw new SiteError(409, 'name_taken', `Ім’я «${name}» уже зайняте, оберіть інше.`);
      }
      patch.displayName = name;
    }
  }
  if (b.city !== undefined) patch.city = String(b.city).trim().slice(0, 80);
  if (b.region !== undefined) patch.region = String(b.region).trim().slice(0, 80);
  if (b.facebook !== undefined) {
    let url = String(b.facebook).trim().slice(0, 256);
    if (url && !/^https?:\/\//i.test(url)) url = `https://${url}`;
    if (url && !/^https:\/\/(www\.|m\.)?(facebook|fb)\.com\/.+/i.test(url)) {
      throw new SiteError(400, 'bad_facebook', 'Посилання має вести на facebook.com.');
    }
    patch.facebookUrl = url;
  }
  if (b.paused !== undefined) {
    patch.status = b.paused ? 'paused' : 'active';
    if (!b.paused) patch.consecutiveMisses = 0;
  }
  if (Object.keys(patch).length) {
    await patchUser(u.tgId, patch);
    users.delete(u.tgId);
  }
  res.json({ ok: true });
}, true));

// ---------- справи ----------

// Лише те, що потрібно екрану: службові поля справи назовні не йдуть.
function caseView(c: AiCase | null) {
  if (!c) return null;
  return {
    id: c.case_id,
    version: c.version,
    title: `${c.archive} ${c.fund}-${c.opys}`,
    page: (String(c.page || '').match(/\d+/) || [''])[0],
    image: imagePath(c.tg_file_id),
    opys_url: buildOpysUrl({ tgFileId: c.tg_file_id, sourcePdf: c.source_pdf, page: c.page }),
    fields: c.questions.map((q, i) => ({
      label: q.label, role: q.role || '', comment: isCommentField(q), value: c.answers[i],
      // Текст до виправлень, які людина почала в боті й не зберегла.
      ...(c.edited ? { orig: c.orig?.[i] ?? '' } : {}),
    })),
    first: !!c.first,
  };
}

router.post('/next', authed(async (_req, res, u) => {
  res.json({ case: caseView(await nextAiCase(u.tgId, 'site')) });
}));

const KINDS = new Set<AiAction>(['ok', 'edit', 'no_case', 'skip']);
const MAX_ANSWER = 2000;

router.post('/answer', authed(async (req, res, u) => {
  const b = req.body || {};
  const kind = b.kind as AiAction;
  if (!KINDS.has(kind) || !/^\w{1,64}$/.test(String(b.case_id || '')) || !Number.isInteger(b.version)) {
    throw new SiteError(400, 'bad_request');
  }
  if (!u.displayName) throw new SiteError(409, 'name_required');
  let answers: string[] | undefined;
  if (kind === 'edit') {
    if (!Array.isArray(b.answers) || b.answers.length > 50) throw new SiteError(400, 'bad_request');
    // Як і в боті: значення поля — один рядок без зайвих пробілів.
    answers = b.answers.map((a: unknown) => String(a ?? '').trim().replace(/\s+/g, ' '));
    if (answers!.some(a => a.length > MAX_ANSWER)) {
      throw new SiteError(400, 'too_long', `У полі може бути щонайбільше ${MAX_ANSWER} символів.`);
    }
  }
  const r = await submitAiCase({
    caseId: b.case_id, tgId: u.tgId, kind, version: b.version, answers, next: true, source: 'site',
  });
  // Сповіщення про закриту справу — до відповіді: після неї Vercel зупиняє функцію.
  await afterClose(r);
  res.json({ result: r.result, kind: r.kind, case: caseView(r.next) });
}));

// ---------- бали ----------

router.get('/points', authed(async (_req, res, u) => {
  const [my, old] = await Promise.all([getAiMy(u.tgId), getUnconfirmedTotal(u.tgId)]);
  res.json({
    // Зберігаються окремо, показуємо разом.
    pending_cases: my.pending_cases + old.cases,
    pending_points: Math.round((Number(my.pending_points) + old.points) * 100) / 100,
    recent: my.recent.map(r => {
      const no = r.questions.findIndex(q => q.role === 'order_no' || q.role === 'case_no');
      return {
        title: `${r.archive} ${r.fund}-${r.opys}`,
        number: no >= 0 ? unmark(r.final[no] || '').trim() : '',
        kind: r.kind,
        points: Number(r.points),
        damage: r.damage === null ? null : Number(r.damage),
        is_case: r.is_case,
        diffs: recentDiffs(r),
      };
    }),
  });
}));

// ---------- поганець і бонуси ----------

async function villainView(tgId: string) {
  const s = await getVillainState(tgId);
  return {
    ...s,
    villain: s.villain && { ...s.villain, photo: imagePath(s.villain.photo) },
    defeated: s.defeated.map(d => ({ ...d, photo: imagePath(d.photo) })),
  };
}

router.get('/villain', authed(async (_req, res, u) => {
  res.json(await villainView(u.tgId));
}));

router.get('/partners', authed(async (_req, res, u) => {
  res.json({ people: (await getPartners(u.tgId)).map(p => ({ id: p.tg_id, name: p.name })) });
}));

router.post('/bonuses/:id', authed(async (req, res, u) => {
  const id = Number(req.params.id);
  const choice = String(req.body?.choice || '');
  // Напарник — це tg_id, знак — один зі списку.
  if (!Number.isInteger(id) || (choice && !/^\d{1,20}$/.test(choice) && !SIGNS.includes(choice))) {
    throw new SiteError(400, 'bad_request');
  }
  const r = await activate(u.tgId, id, choice);
  if (!r.ok) throw new SiteError(409, r.error!, BONUS_ERRORS[r.error!]);
  res.json(await villainView(u.tgId));
}));

// ---------- ключові слова ----------

const keywordList = async (tgId: string) =>
  (await listKeywordBlocksWithStatus(tgId)).map(b => ({ id: b.id, variants: b.variants, active: b.active }));

router.get('/keywords', authed(async (_req, res, u) => {
  res.json({ blocks: await keywordList(u.tgId), max: MAX_VARIANTS });
}));

router.post('/keywords', authed(async (req, res, u) => {
  const variants = Array.isArray(req.body?.variants) ? req.body.variants.map((v: unknown) => String(v).slice(0, 100)) : [];
  try {
    const r = await createKeywordBlock(u.tgId, variants);
    res.json({ blocks: await keywordList(u.tgId), max: MAX_VARIANTS, active: r.active, matched: r.matchedCount });
  } catch (e) {
    if (!(e instanceof KeywordValidationError)) throw e;
    const text = {
      empty: 'Введіть хоча б одне слово.',
      too_many: `Щонайбільше ${MAX_VARIANTS} варіантів одного слова.`,
      too_different: `«${e.details.a}» і «${e.details.b}» надто різні. Додайте їх окремими блоками.`,
    }[e.code];
    throw new SiteError(400, 'bad_keywords', text);
  }
}));

router.delete('/keywords/:id', authed(async (req, res, u) => {
  await removeKeywordBlock(Number(req.params.id) || 0, u.tgId);
  res.json({ blocks: await keywordList(u.tgId), max: MAX_VARIANTS });
}));

// ---------- спільне для всіх (кешує CDN) ----------

router.get('/rating', route(async (req, res) => {
  const now = kyivMonthString();
  const q = String(req.query.month || '');
  const month = /^\d{4}-\d{2}$/.test(q) && q < now ? q : now;
  const [rows, months, marks] = await Promise.all([getMonthlyLeaderboard(month), getMonthlyMonths(), getMarks()]);
  // Минулі місяці вже не зміняться, поточний оновлюємо раз на 5 хв.
  res.setHeader('Cache-Control', `public, max-age=60, s-maxage=${month === now ? 300 : 86400}, stale-while-revalidate=600`);
  res.json({
    month,
    months: months.slice(0, 24),
    total: rows.length,
    // Без tg_id: список бачить будь-хто.
    top: rows.slice(0, 100).map(r => ({
      name: r.displayName || '—', points: Math.round(r.points * 100) / 100,
      sign: marks.get(r.tgId)?.sign || '', title: marks.get(r.tgId)?.title || '',
    })),
  });
}));

router.get('/progress', route(async (_req, res) => {
  const { eta, doneCount, open } = await getProgress();
  res.setHeader('Cache-Control', 'public, max-age=60, s-maxage=600, stale-while-revalidate=1800');
  res.json({
    fund: {
      number: eta.fundNumber, total: eta.totalDescriptions, done: eta.totalDone, remaining: eta.remaining,
      eta_from: eta.etaFromLocal, eta_to: eta.etaToLocal,
    },
    done_count: doneCount,
    open,
  });
}));

router.get('/image/:file', route(async (req, res) => {
  const fileId = req.params.file;
  if (!imageSigned(fileId, String(req.query.s || ''))) throw new SiteError(403, 'bad_signature');
  const path = (await tg('getFile', { file_id: fileId }))?.file_path;
  if (!path) throw new SiteError(410, 'image_gone');
  const img = await axios.get(
    `https://api.telegram.org/file/bot${process.env[telegramBotConfig.tg.botTokenEnv]}/${path}`,
    { responseType: 'arraybuffer', timeout: 15_000 }
  );
  // Файл за file_id незмінний: перше відкриття йде через функцію, решта — з CDN.
  res.setHeader('Content-Type', /\.png$/i.test(path) ? 'image/png' : 'image/jpeg');
  res.setHeader('Cache-Control', 'public, max-age=604800, s-maxage=31536000, immutable');
  res.send(Buffer.from(img.data));
}));

export default router;
