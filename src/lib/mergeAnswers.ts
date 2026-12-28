// Текст справи зі шматків: зон на PDF або рядків файлу.

// У справи один номер і одна кількість аркушів: другий такий — шматок сусіда або
// помилка ШІ. Решту полів з'єднуємо, щоб нічого не загубити.
const SINGLE = new Set(['order_no', 'case_no', 'page_count']);

function joinValues(role: string, values: string[]): string {
  const all = values.map(v => v.trim()).filter(Boolean);
  // Дату на продовженні справи часто повторюють: лишаємо повнішу.
  const words = (v: string) => v.toLowerCase().split(/[\s-]+/).filter(Boolean);
  const vals = role !== 'year_range' ? all : all.filter((v, i) =>
    !all.some((o, j) => j !== i && words(v).every(w => words(o).includes(w)) && (words(o).length > words(v).length || j < i)));
  if (SINGLE.has(role)) return vals[0] || '';
  const seen = new Set<string>();
  let out = '';
  for (const v of vals) {
    const k = v.toLowerCase();
    if (seen.has(k)) continue;
    seen.add(k);
    // Слово, розірване переносом між зонами: «дворян-» + «ства».
    if (/\p{L}[-‐¬]$/u.test(out) && /^\p{Ll}/u.test(v)) out = out.slice(0, -1) + v;
    else out = out ? `${out} ${v}` : v;
  }
  return out;
}

export const mergeAnswers = (roles: string[], list: string[][]): string[] =>
  roles.map((role, i) => joinValues(role, list.map(a => a[i] || '')));
