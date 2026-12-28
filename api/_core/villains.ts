// Архівні поганці й бонуси: виклики SQL-функцій (розділ «Архівні поганці й бонуси»
// у supabase/schema.sql). Шкоду й заряди рахує база разом із відповіддю на справу,
// тож додаткових запитів на перевірку це не додає.
import { db } from '../_telegram/storage.js';
import { SIGNS } from '../../src/lib/villains.js';

const PREFIX = process.env.TABLE_PREFIX ?? 'bot_';

async function rpc<T = any>(name: string, args: Record<string, any> = {}): Promise<T> {
  const { data, error } = await db().rpc(`${PREFIX}${name}`, args);
  if (error) throw error;
  return data as T;
}

export interface UserBonus {
  id: number; kind: string; name: string; description: string;
  charges: number | null; hours: number | null; active: boolean; expires_at: string | null;
  progress: number; choice: string | null;
}

export type BonusInfo = Pick<UserBonus, 'kind' | 'name' | 'description' | 'charges' | 'hours'>;

export interface VillainState {
  villain: { name: string; description: string; photo: string; hp: number; max_hp: number } | null;
  fighters: number;
  top: Array<{ name: string; damage: number }>;
  my: { damage: number; place: number } | null;
  charging: number;
  my_charging: number;
  rewards: Array<{ from: number; to: number | null; bonuses: string[] }>;
  defeated: Array<{ name: string; photo: string; at: string; winner: string | null; my_place: number | null }>;
  bonuses: UserBonus[];
  catalog?: BonusInfo[];   // немає, доки не виконано міграцію
}

// Удар поганцю, що стався під час закриття опису (поле strike у відповіді ai_submit).
export interface Strike {
  id: number; name: string; damage: number; hp: number; max_hp: number; defeated: boolean;
  top: Array<{ name: string; damage: number }> | null;
  next: { name: string; max_hp: number } | null;
}

export const getVillainState = (tgId: string) => rpc<VillainState>('villain_state', { p_tg_id: tgId });

export const getPartners = (tgId: string) =>
  rpc<Array<{ tg_id: string; name: string }>>('bonus_partners', { p_tg_id: tgId });

export const BONUS_ERRORS: Record<string, string> = {
  not_found: 'Такого бонусу у вас немає.',
  already: 'Цей бонус уже ввімкнено.',
  same_kind: 'Такий самий бонус уже діє. Увімкніть цей, коли той скінчиться.',
  choice: 'Спершу зробіть вибір.',
  bad_partner: 'Цю людину не можна взяти в напарники.',
  partner_busy: 'У цієї людини вже є напарник. Оберіть іншу.',
};

export interface Activation {
  ok: boolean; error?: string; kind: string; name: string; power: number | null; expires_at: string | null;
  partner: string | null; me: string | null;
}

export async function activateBonus(tgId: string, id: number, choice = ''): Promise<Activation> {
  const r = await rpc<Activation>('bonus_activate', { p_tg_id: tgId, p_id: id, p_choice: choice });
  if (r.ok) marks = null;
  return r;
}

export const isSign = (s: string) => SIGNS.includes(s);

// Відзнаки для рейтингу. Кеш: рейтинг відкривають часто, а відзнаки міняються рідко.
type Marks = Map<string, { title: string | null; sign: string | null }>;
let marks: { at: number; map: Marks } | null = null;

export async function getMarks(): Promise<Marks> {
  if (marks && Date.now() - marks.at < 120_000) return marks.map;
  try {
    const rows = await rpc<Array<{ tg_id: string; title: string | null; sign: string | null }>>('bonus_marks');
    marks = { at: Date.now(), map: new Map(rows.map(r => [r.tg_id, { title: r.title, sign: r.sign }])) };
    return marks.map;
  } catch (e: any) {
    // Рейтинг важливіший за значки.
    console.error('bonus_marks failed', e?.message || e);
    return new Map();
  }
}

export interface VictoryNotice { tg_id: string; villain: string; damage: number; place: number; bonuses: string[] }
export const claimVictoryNotices = (limit: number) =>
  rpc<VictoryNotice[]>('villain_notices', { p_limit: limit });

// ---------- адмінка ----------

export const getVillainAdmin = () => rpc('villain_admin');
export const saveVillain = (p: Record<string, any>) => rpc('villain_save', { p });
export const startVillain = (id: number) => rpc('villain_start', { p_id: id });
export const orderVillains = (ids: number[]) => rpc('villain_order', { p_ids: ids });
export const deleteVillain = (id: number) => rpc('villain_delete', { p_id: id });
export const saveBonus = (p: Record<string, any>) => rpc('bonus_save', { p });
export const deleteBonus = (id: number) => rpc('bonus_delete', { p_id: id });
