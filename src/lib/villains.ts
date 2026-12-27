// Архівні поганці й бонуси: спільне для бота, сайту й адмінки.
// Самі правила (шкода, заряди, множники) — у SQL, розділ «Архівні поганці й бонуси».

export type BonusKind =
  | 'double_ink' | 'critical_hit' | 'shield' | 'finish_line' | 'hunter' | 'title' | 'sharp_eye'
  | 'first_trace' | 'night_watch' | 'loot_chest' | 'streak' | 'partner' | 'sign';

// Що робить кожен вид бонусу. power — як зветься його сила; без power сили немає.
export const BONUS_KINDS: Record<BonusKind, { label: string; power?: string; multiplier?: boolean }> = {
  double_ink: { label: 'Множник шкоди за кожну справу', power: 'Множник', multiplier: true },
  first_trace: { label: 'Множник за справи, перевірені першим', power: 'Множник', multiplier: true },
  finish_line: { label: 'Множник за майже готові описи (90%)', power: 'Множник', multiplier: true },
  night_watch: { label: 'Множник за нічні справи (20:00–8:00)', power: 'Множник', multiplier: true },
  partner: { label: 'Множник для двох напарників', power: 'Множник', multiplier: true },
  critical_hit: { label: 'Додаткова шкода за 5+ виправлень у справі', power: 'Шкода' },
  sharp_eye: { label: 'Додаткова шкода за помилку після «Усе вірно»', power: 'Шкода' },
  loot_chest: { label: 'Випадкова додаткова шкода', power: 'Шкода, до' },
  streak: { label: 'Додаткова шкода за 5 справ поспіль без мінусів', power: 'Шкода' },
  shield: { label: 'Прикриває мінус-бали за невдале виправлення', power: 'Балів, до' },
  hunter: { label: 'Першими йдуть справи з найдовшим текстом' },
  title: { label: 'Титул біля імені в рейтингу' },
  sign: { label: 'Значок на вибір біля імені в рейтингу' },
};

// Значки для «Власного знака».
export const SIGNS = ['🦉', '🪶', '🔍', '🕯', '🗝', '📜', '🐈', '🦊', '🐝', '🌻', '⭐', '🔥', '🛡', '⚔️', '🎩', '☕'];

export const ukNum = (n: number) => String(Math.round(Number(n) * 100) / 100).replace('.', ',');

export function placeLabel(from: number, to: number | null): string {
  if (to === null) return from === 1 ? 'усі, хто завдав шкоди' : `від ${from} місця`;
  return from === to ? `${from} місце` : `${from}–${to} місця`;
}

export function hoursLabel(h: number | null): string {
  if (h === null) return 'до наступної перемоги';
  return h >= 24 && h % 24 === 0 ? `${h / 24} дн.` : `${h} год`;
}

// «ще 5 год» / «ще 2 дн.» до кінця дії.
export function leftLabel(expiresAt: string | null, now = Date.now()): string {
  if (!expiresAt) return 'до наступної перемоги';
  const h = Math.max(0, (new Date(expiresAt).getTime() - now) / 3_600_000);
  if (h < 1) return 'менше години';
  return h < 48 ? `ще ${Math.floor(h)} год` : `ще ${Math.floor(h / 24)} дн.`;
}
