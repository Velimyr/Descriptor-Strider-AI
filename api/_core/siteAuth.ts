// Вхід на сайт — лише через нашого бота, двома шляхами:
//   • браузер: сайт створює одноразовий код → людина відкриває бота (/start login_<код>)
//     → бот питає, чи збігається число на екрані → сайт отримує сесію;
//   • Mini App (сайт усередині Telegram): підписані дані initData, входити не треба.
//
// Код видно в посиланні, тому сам по собі він сесії не дає: сайт має ще й секрет,
// відомий лише браузеру, який почав вхід. Код спрацьовує один раз.
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { telegramBotConfig } from '../../src/telegram-bot/config.js';
import { db } from '../_telegram/storage.js';

const T_CODES = `${process.env.TABLE_PREFIX ?? 'bot_'}verif_login_codes`;
const CODE_TTL_MS = 10 * 60_000;
const INIT_DATA_TTL_SEC = 24 * 60 * 60;

// «Партнер» у токені сесії: сайт приймає лише власні токени.
export const SITE_SESSION = 'site';

function mac(purpose: string, value: string): Buffer {
  const secret = process.env.WEB_SESSION_SECRET;
  if (!secret) throw new Error('Missing env WEB_SESSION_SECRET');
  return createHmac('sha256', secret).update(`${purpose}:${value}`).digest();
}

function same(expected: Buffer, given: string, enc: 'hex' | 'base64url'): boolean {
  const b = Buffer.from(given, enc);
  return b.length === expected.length && timingSafeEqual(b, expected);
}

// ---------- код входу ----------

export async function createSiteLogin(): Promise<{ code: string; secret: string; number: number }> {
  const code = randomBytes(12).toString('hex');
  const now = Date.now();
  const { error } = await db().from(T_CODES).insert({ code, expires_at: new Date(now + CODE_TTL_MS).toISOString() });
  if (error) throw error;
  // Прибираємо покинуті коди; невдача тут входу не заважає.
  await db().from(T_CODES).delete().lt('expires_at', new Date(now - 86_400_000).toISOString());
  return { code, secret: mac('login-secret', code).toString('base64url'), number: loginNumber(code) };
}

// Число, яке людина звіряє на сайті й у боті (10–99). Рахується з коду, тож у базі
// його не тримаємо.
export function loginNumber(code: string): number {
  return 10 + (mac('login-number', code).readUInt32BE(0) % 90);
}

export const isLoginCode = (s: string) => /^[0-9a-f]{24}$/.test(s);

// Викликає бот, коли людина підтвердила вхід. false — код чужий, старий чи зайнятий.
export async function confirmSiteLogin(code: string, tgId: string): Promise<boolean> {
  const { data, error } = await db()
    .from(T_CODES)
    .update({ tg_id: tgId, used_at: new Date().toISOString() })
    .eq('code', code)
    .is('used_at', null)
    .gt('expires_at', new Date().toISOString())
    .select('code');
  if (error) throw error;
  return (data || []).length > 0;
}

export async function finishSiteLogin(
  code: string,
  secret: string
): Promise<{ status: 'pending' | 'expired' } | { status: 'ok'; tgId: string }> {
  if (!isLoginCode(code) || !same(mac('login-secret', code), secret, 'base64url')) return { status: 'expired' };
  const { data, error } = await db().from(T_CODES).select('tg_id, expires_at').eq('code', code).maybeSingle();
  if (error) throw error;
  if (!data || new Date(data.expires_at).getTime() < Date.now()) return { status: 'expired' };
  if (!data.tg_id) return { status: 'pending' };
  // Видаляємо код: другої сесії за ним не отримати.
  const del = await db().from(T_CODES).delete().eq('code', code).select('tg_id');
  if (del.error) throw del.error;
  const tgId = String(del.data?.[0]?.tg_id || '');
  return tgId ? { status: 'ok', tgId } : { status: 'expired' };
}

// ---------- Mini App ----------

// Перевірка initData за документацією Telegram: ключ = HMAC("WebAppData", токен бота).
// Повертає tg_id або null.
export function verifyInitData(initData: string, now = Date.now()): string | null {
  const token = process.env[telegramBotConfig.tg.botTokenEnv];
  if (!token) throw new Error('bot token missing');
  const params = new URLSearchParams(initData);
  const hash = params.get('hash') || '';
  params.delete('hash');
  const check = [...params].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const key = createHmac('sha256', 'WebAppData').update(token).digest();
  if (!same(createHmac('sha256', key).update(check).digest(), hash, 'hex')) return null;
  const age = Math.floor(now / 1000) - Number(params.get('auth_date'));
  if (!(age < INIT_DATA_TTL_SEC)) return null;
  try {
    const id = JSON.parse(params.get('user') || '{}').id;
    return Number.isSafeInteger(id) ? String(id) : null;
  } catch {
    return null;
  }
}

// ---------- картинки ----------

// file_id несе саме посилання, тож картинка не потребує запиту до бази. Підпис не дає
// тягнути через нас довільні файли бота.
export const imagePath = (fileId: string) =>
  fileId ? `/api/site/image/${encodeURIComponent(fileId)}?s=${mac('image', fileId).toString('base64url')}` : '';

export const imageSigned = (fileId: string, sig: string) => same(mac('image', fileId), sig, 'base64url');
