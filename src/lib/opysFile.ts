// Файл машинного розпізнавання опису: { opys, spravy[], storinky[] } — рядки з координатами
// і справи, складені з них. Справи беремо звідти, а поля збираємо з рядків наново: у файлі
// дати часто лежать в «аркушах», аркуші лівих сторінок не прив'язані до справ, а рамка
// справи обрізає ту саму колонку. Чистий модуль без React і мережі.
import type { AiFileText, AiTextFile } from './aiTextFile';
import { layoutFields, sideOf, sorted, type ColumnField, type ColumnLayout, type SideColumns } from './opysColumns';

interface Row {
  id: string;
  text: string;
  conf: number;
  x0: number; y0: number; x1: number; y1: number;
  cx: number; cy: number;
  col: string;       // «номер», «назва», «дата», «аркуші» або порожньо
}

interface Piece {
  k: number;         // яка справа (індекс у spravy)
  part: number;      // котрий її шматок
  half: string;      // «сторінка|бік»
  page: number;
  x0: number; y0: number; x1: number; y1: number;
  slope: number;     // нахил рядків: на скільки зсувається y на одиницю x
  own: Set<string>;
  lost: boolean;     // розпізнавання її пропустило, склали самі
  titleX: number;    // де починається колонка назв
  title: Row[]; date: Row[]; sheets: Row[]; num: Row[];
  cells?: Array<{ field: ColumnField; rows: Row[] }>;   // коли колонки опису вказано
}

interface Columns { date: number; sheets: number; sheetsEnd: number; bottom: number }   // bottom — низ шапки

const COLUMNS = [
  { label: 'Порядковий номер справи', role: 'order_no' },
  { label: 'Номер справи (додатковий)', role: 'case_no' },
  { label: 'Назва справи', role: 'title' },
  { label: 'Дата початку і закінчення справи', role: 'year_range' },
  { label: 'Кількість сторінок', role: 'page_count' },
  { label: 'Примітки', role: 'notes' },
];

// ---------- Символи ----------

const LAT = 'aAcCeEoOpPxXyYkKMHTBrRnuNg';
const CYR = 'аАсСеЕоОрРхХуУкКМНТВгЯпиИд';
const toCyr = (s: string) => s.replace(/[A-Za-z]/g, c => (LAT.includes(c) ? CYR[LAT.indexOf(c)] : c));
const letters = (s: string) => (s.match(/\p{L}/gu) || []).length;

// «I863», «18бЗ» → «1863». Лише там, де це точно число.
const toDigits = (s: string) =>
  s.replace(/[IІl|]/g, '1').replace(/[OОoо]/g, '0').replace(/[ЗзЗ]/g, '3').replace(/[бb]/g, '6').replace(/[S$]/g, '5');
const NUMBERISH = /^[\dIІl|OОoоЗзбb]+$/;

function fixNumber(token: string): string {
  const m = /^([^\p{L}\p{N}|]*)([\dIІl|OОoоЗзбb]+)(.*)$/u.exec(token);
  if (!m) return token;
  const [, pre, body, post] = m;
  // «I» саме по собі — у датах і назвах це «1» або римська цифра: чіпаємо лише з цифрою поруч.
  if (!/\d/.test(body)) return token;
  if (/^\p{L}{2,}/u.test(post) || (letters(body) > 2 && !/^[IІ1l]?8/.test(body))) return token;
  return pre + toDigits(body) + post.replace(/^r(?=\P{L}|$)/u, 'г');
}

function fixWord(token: string): string {
  if (letters(token) < 2 || !/\p{L}/u.test(token)) return token;
  if (/^[IVXLCІХ]+[.,)]?$/.test(token)) return token;   // римське число
  let t = toCyr(token);
  if (/[A-Za-z]/.test(t)) return token;   // не все вдалося — хай лишиться як прочитано
  if (/^\p{L}/u.test(t)) {
    t = t.replace(/(?<=\p{Ll})[063](?=\p{Ll}|\P{L}|$)/gu, d => ({ '0': 'о', '6': 'б', '3': 'з' })[d]!);
  }
  return t;
}

export const cleanText = (s: string): string =>
  s
    .split(/\s+/)
    .map(t => t.split(/(-)/).map(p => (/^[^\p{L}]*[\dIІl|]/u.test(p) && /\d/.test(p) ? fixNumber(p) : fixWord(p))).join(''))
    .join(' ')
    .trim();

// ---------- Дати ----------

const MONTHS = [
  'января', 'февраля', 'марта', 'апреля', 'мая', 'июня', 'июля', 'августа', 'сентября', 'октября', 'ноября', 'декабря',
  'январь', 'февраль', 'март', 'апрель', 'май', 'июнь', 'июль', 'август', 'сентябрь', 'октябрь', 'ноябрь', 'декабрь',
];

function distance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(next[j - 1] + 1, row[j] + 1, row[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    row = next;
  }
  return row[b.length];
}

const plain = (word: string) =>
  toCyr(word).toLowerCase()
    .replace(/6/g, 'б').replace(/0/g, 'о').replace(/3/g, 'з').replace(/4/g, 'ч')
    .replace(/[^а-яіїєґ]/g, '');

// Місяць, прочитаний з помилками: «aBrycтa», «февралф». null — не місяць або не ясно який.
// afterDay — перед ним стоїть число: тоді це «августа», а не «август».
export function monthOf(word: string, afterDay = false): string | null {
  const w = plain(word);
  if (w.length < 3) return null;
  let min = 99;
  let best: number[] = [];
  MONTHS.forEach((m, i) => {
    const d = distance(w, m);
    if (d < min) [min, best] = [d, [i]];
    else if (d === min) best.push(i);
  });
  const limit = w.length <= 3 ? 0 : w.length <= 5 ? 1 : 2;
  // «июня» і «июля» відрізняються літерою: якщо підходять обидва, не вгадуємо.
  if (min > limit || new Set(best.map(i => i % 12)).size > 1) return null;
  return MONTHS[afterDay || best.length > 1 ? best[0] % 12 : best[0]];
}

// Початок місяця перед переносом: «авгу-», «сентяо-».
const monthStart = (word: string): string | null => {
  const w = plain(word);
  if (w.length < 3) return null;
  const hits = MONTHS.slice(0, 12).filter(m => m.length > w.length && distance(w, m.slice(0, w.length)) <= (w.length > 3 ? 1 : 0));
  return hits.length === 1 ? hits[0] : null;
};

// «18бзг», «и863г.», «ф8бЗг.-» → 1863. Лише коли всі знаки зрозумілі.
const YEAR_LIKE = /^\S?8\s?[\p{L}\d]{2}\s?[гrт]\.?[-–]*$/u;
function yearOf(token: string): string | null {
  const m = /^[^\p{L}\p{N}|]*[1IІl|иИтТфгz]?([5-9вб])\s?([\dбёЗзOОо])\s?([\dбёЗзOОо])(?!\d)/u.exec(token);
  if (!m || (m[1] !== '8' && !/^[1IІ]/.test(token))) return null;
  const y = '1' + (m[1] === 'в' ? '8' : toDigits(m[1])) + toDigits(m[2] + m[3]).replace(/ё/g, '6');
  return /^1[5-9]\d\d$/.test(y) ? y : null;
}

// «сентяб-» / «ря 1863г.»: шматок місяця, що стоїть окремо.
const MONTH_END = /^(ря|бря|ста|та|раля|ля|ня)$/;

function joinDate(rows: string[]): string {
  let out = '';
  for (const raw of rows) {
    const s = raw.trim();
    if (!s) continue;
    // «сентяб-» + «ря 1863г.»: перенос усередині місяця, а не тире між датами.
    const tail = /(\S+)[-‐]$/.exec(out)?.[1];
    const head = /^\S+/.exec(s)![0];
    if (tail && monthStart(tail) && (MONTH_END.test(plain(head)) || (!monthOf(tail) && monthOf(tail + head)))) out = out.replace(/[-‐]$/, '') + s;
    else out = out ? `${out} ${s}` : s;
  }
  return out;
}

const DAY = /^[иИтТгз]?[\dIІl|OОoоЗзб]{1,2}([-–][\dIІl|OОoоЗзб]{1,2})?$/;

export function cleanDate(rows: string[]): string {
  const out: string[] = [];
  const tokens = joinDate(rows)
    // «2февраля» → «2 февраля», «1863г.-15» → «1863г.- 15», «1863 r.» → «1863r.»
    .replace(/(^|\s|-)([\dIІ]{1,2})(\p{L}{4,})/gu, (m, a, b, c) => (monthOf(c) ? `${a}${b} ${c}` : m))
    .replace(/(\d\S?)\s+([гrF]\.?[-–]*)(?=\s|$)/gu, '$1$2')
    .replace(/([гr]\.?)[-–—](?=[\dIІ])/gu, '$1- ')
    .replace(/_/g, ' ')
    .split(/\s+/)
    .filter(Boolean);
  for (const t of tokens) {
    const bare = t.replace(/[-–—.,+]+$/, '').replace(/^[-–—.,+*?[]+(?=.)/, '');
    const dash = /[-–—+]$/.test(t) ? ' -' : '';
    const afterDay = /^\d{1,2}(-\d{1,2})?$/.test(out[out.length - 1] || '');
    if (MONTH_END.test(plain(bare)) && /\p{L}( -)?$/u.test(out[out.length - 1] || '')) continue;
    const month = monthOf(bare, afterDay) || (dash ? monthStart(bare) : null);
    const year = month ? null : yearOf(bare);
    if (month) out.push(month + dash);
    else if (year) out.push(`${year}${/\p{L}$/u.test(bare) || /\.[-–—+]*$/.test(t) ? ' г.' : ''}${dash}`);
    else if (DAY.test(bare) && /[\dIІ]/.test(bare)) out.push(toDigits(bare.replace(/^[иИтТг](?=.)/, '1').replace(/^з(?=.)/, '3')) + dash);
    else if (/[\p{L}\p{N}]/u.test(t)) out.push(fixWord(t));
  }
  return out.join(' ').replace(/^г\.?\s+/, '').replace(/г\.(\s-)?\s+г\.?(?=\s|$)/gu, 'г.').replace(/\s+-$/, '').trim();
}

// Рядок назви, до якого причепилася дата із сусідньої колонки: «Харьков-2I марта»,
// «уча- 1863г.-». at — на якому знаку, судячи з ширини рядка, починається колонка дат:
// текст машинописний, усі знаки однакової ширини.
export function splitDateTail(text: string, at: number): [title: string, date: string] {
  const s = text.trimEnd();
  const month = /^(.*?)(\p{L}[\p{L}\d]{2,})([-–]?\s?[-–]?)$/u.exec(s);
  if (month && (monthOf(month[2]) || (month[3].trim() && s.length - at < 12 && monthStart(month[2])))) {
    const day = /^(.*?)((?:(?<=[\s-])[тТгз]|[иИ]|[\dIІ])?[\dIІ](?:-[\dIІг][\dIІ]?)?)[\s_]*$/u.exec(month[1]);
    if (day && day[1].trim()) return [day[1].trimEnd(), `${day[2]} ${month[2]}${month[3]}`];
    // Число не прочиталося: «Антошев-тф февраля». Обривок лишаємо даті — його видно на картинці.
    const junk = /^(.*[-+])\s?(\S{0,2})\s*$/u.exec(month[1]);
    if (junk) return [junk[1], `${junk[2]} ${month[2]}${month[3]}`.trim()];
  }
  const year = /^(.*?)\s*(\S?8\s?[\p{L}\d]{2}\s?[гrт]\.?[-–]*)$/u.exec(s);
  if (year && year[1] && YEAR_LIKE.test(year[2])) {
    // «укра- ста 1863г.»: кінець місяця з попереднього рядка дати.
    const end = /^(.*[\p{L}-])\s+(ря|бря|ста|та|раля)$/u.exec(year[1]);
    return end ? [end[1], `${end[2]} ${year[2]}`] : [year[1], year[2]];
  }
  let best = -1;
  let bestFar = 0;
  for (let i = Math.max(1, at - 5); i <= Math.min(s.length - 2, at + 4); i++) {
    if (!/[\s-]/.test(s[i - 1]) || /\s/.test(s[i])) continue;
    // Дата починається з числа — таке місце певніше за просто найближче.
    const far = Math.abs(i - at) - (/^[\dIІ]|^[иИ]\d/.test(s.slice(i)) ? 4 : 0);
    if (best < 0 || far < bestFar) [best, bestFar] = [i, far];
  }
  return best < 0 ? [s, ''] : [s.slice(0, best).trimEnd(), s.slice(best).trim()];
}

// ---------- Назва ----------

// Після цих частин дефіс — справжній, а не перенос: «генерал-» + «губернатора».
const KEEP_HYPHEN = /(^|[^\p{L}])(генерал|штаб|обер|унтер|вице|статс|военно|юго|северо|греко|римско|луцко|киево|экс)$/iu;

export function joinTitle(rows: string[]): string {
  let out = '';
  for (let s of rows.map(r => cleanText(r)).filter(Boolean)) {
    // Короткий хвіст назви розпізнавання часом віддає великими: «безопас-» + «НОСТИ».
    if (/\p{L}[-‐¬]$/u.test(out) && /^\p{L}{2,}/u.test(s) && s === s.toUpperCase() && s.length < 14) s = s.toLowerCase();
    if (/\p{L}[-‐¬]$/u.test(out) && /^\p{L}/u.test(s)) {
      const base = out.slice(0, -1);
      out = KEEP_HYPHEN.test(base) || /^\p{Lu}/u.test(s) ? `${base}-${s}` : base + s;
    } else out = out ? `${out} ${s}` : s;
  }
  return out;
}

const sheetsOf = (s: string): string => {
  const t = s.replace(/[\s.,]+$/g, '').trim();
  const n = NUMBERISH.test(t) && t.length <= 4 && !/^[OОoоЗзбb]+$/.test(t) ? Number(toDigits(t)) : 0;
  return n ? String(n) : '';
};

// ---------- Будова сторінки ----------

const num4 = (v: unknown, n: number): v is number[] => Array.isArray(v) && v.length === n && v.every(x => Number.isFinite(x));
const boundsOf = (k: number[]) => {
  const xs = k.filter((_, i) => i % 2 === 0);
  const ys = k.filter((_, i) => i % 2 === 1);
  return { x0: Math.min(...xs), y0: Math.min(...ys), x1: Math.max(...xs), y1: Math.max(...ys) };
};
const median = (list: number[]) => [...list].sort((a, b) => a - b)[Math.floor(list.length / 2)];

export const isOpysFile = (d: any): boolean => Array.isArray(d?.spravy) && Array.isArray(d?.storinky);

function readRows(d: any): Map<number, Row[]> {
  const pages = new Map<number, Row[]>();
  for (const p of d.storinky) {
    const rows: Row[] = [];
    for (const r of p?.riadky || []) {
      const b = num4(r?.kuty, 8) ? boundsOf(r.kuty) : num4(r?.ramka, 4)
        ? { x0: r.ramka[0], y0: r.ramka[1], x1: r.ramka[2], y1: r.ramka[3] } : null;
      const text = String(r?.tekst ?? '').trim();
      if (!b || !text) continue;
      rows.push({ id: String(r.id), text, conf: Number(r.vpevnenist) || 0, ...b, cx: (b.x0 + b.x1) / 2, cy: (b.y0 + b.y1) / 2, col: String(r.kolonka || '') });
    }
    pages.set(Number(p.storinka), rows);
  }
  return pages;
}

// Межі колонок із шапки таблиці: «Дата початку… | Кількість аркушів».
function readHeader(rows: Row[], pieces: Piece[]): Columns | null {
  const top = Math.min(...pieces.map(p => p.y0)) + 0.01;
  const left = Math.min(...pieces.map(p => p.x0));
  const right = Math.max(...pieces.map(p => p.x1)) + 0.06;
  const head = rows.filter(r => r.cy < top && r.cx > left && r.cx < right && !r.col);
  const word = (r: Row) => toCyr(r.text).toLowerCase().replace(/1/g, 'і');
  const date = head.filter(r => /^дат|закінч|закинч|оконч|крайн|^год/.test(word(r)));
  const sheets = head.filter(r => /^к.{0,2}ль|^к.?сть$|^арк|^лист/.test(word(r)));
  if (date.length === 0 || sheets.length === 0) return null;
  const d0 = Math.min(...date.map(r => r.x0));
  const d1 = Math.max(...date.map(r => r.x1));
  const s0 = Math.min(...sheets.map(r => r.x0));
  const s1 = Math.max(...sheets.map(r => r.x1));
  return d1 < s1 && d0 < s0 ? { date: d0 - 0.01, sheets: (d1 + s0) / 2, sheetsEnd: s1, bottom: Math.max(...[...date, ...sheets].map(r => r.y1)) } : null;
}

// Рядки шапки мають різну висоту на нахиленому скані: порівнюємо їх уздовж нахилу.
const along = (p: Piece, r: Row) => r.cy - p.slope * (r.cx - p.x0);

function spread(half: Piece[], rows: Row[], cols: Columns | null) {
  const order = [...half].sort((a, b) => a.y0 - b.y0);
  const left = Math.min(...half.map(p => p.x0)) - 0.015;
  const right = cols ? cols.sheetsEnd + 0.02 : Math.max(...half.map(p => p.x1)) + 0.01;
  // Рядок шапки не може належати справі, навіть коли та стоїть одразу під нею.
  const header = (r: Row) => !r.col && !!cols && r.y0 < cols.bottom && /крайн|дати|арк|початку|нченн/.test(plain(r.text));
  const inHalf = rows.filter(r => r.cx > left && r.cx < right && !header(r)).sort((a, b) => a.cy - b.cy);
  const lineH = median(inHalf.map(r => r.y1 - r.y0)) || 0.012;
  const tails: Array<[Piece, Row]> = [];
  for (const r of inHalf) {
    let p = order.find(q => q.own.has(r.id));
    if (!p) {
      // Нічийний рядок належить справі, що почалася над ним, якщо він одразу під її текстом.
      p = [...order].reverse().find(q => along(q, r) > q.y0 - lineH * 0.4);
      if (!p || r.col || along(p, r) > p.y1 + lineH * 1.6) continue;
    }
    const loose = !r.col;
    if (r.col === 'номер' || (loose && p.lost && r.x1 < p.titleX)) { p.num.push(r); continue; }
    if (!cols) {
      if (r.col === 'дата') p.date.push(r);
      else if (r.col === 'аркуші') (sheetsOf(r.text) || !/\d{3}|\p{L}{3}/u.test(r.text) ? p.sheets : p.date).push(r);
      else if (!loose) p.title.push(r);
      continue;
    }
    if (r.cx >= cols.sheets) (/^[1IІ]8\d\d/.test(r.text) ? p.date : p.sheets).push(r);
    else if (r.cx >= cols.date || r.col === 'дата' || r.col === 'аркуші') p.date.push(r);
    else if (loose && letters(cleanText(r.text)) < 2) continue;
    else if (r.x1 > cols.date + 0.035) {
      const [title, date] = splitDateTail(r.text, Math.round(((cols.date - r.x0) / (r.x1 - r.x0)) * r.text.length));
      p.title.push({ ...r, text: title, x1: date ? cols.date : r.x1 });
      if (date) {
        const cx = (cols.date + r.x1) / 2;
        tails.push([p, { ...r, text: date, x0: cols.date, cx, cy: r.cy + p.slope * (cx - r.cx) }]);
      }
    } else p.title.push(r);
  }
  for (const [p, r] of tails) {
    // Ту саму дату розпізнавання інколи дає двічі: у рядку назви й окремо.
    const same = (q: Row) => Math.abs(q.cy - r.cy) < lineH * 1.2 && cleanDate([q.text]) === cleanDate([r.text]);
    if (!p.date.some(q => q.id !== r.id && same(q))) p.date.push(r);
  }
  // Кількість аркушів, що злилася з датою: «1863 г. 5».
  if (cols) for (const p of half) p.date = p.date.map(r => {
    const m = r.x1 > cols.sheets ? /^(.*[гr]\.?)\s*([\dIІ]{1,3})$/u.exec(r.text) : null;
    if (!m) return r;
    p.sheets.push({ ...r, text: m[2], x0: cols.sheets });
    return { ...r, text: m[1], x1: cols.sheets };
  });
}

// Рукописний опис: файл не каже, з якої колонки рядок (kolonka порожня), і шапки не впізнати.
// Назву впізнаємо за місцем: довгі рядки однієї ширини, ліворуч від них номер, праворуч
// дати. Дати й аркуші тут не розкладаємо — їх беремо з готових полів справи.
const HEADER_WORD = /назва|архдел|арьдел|архів|когда|^дела?$|^діла?$|^дла$|^нач|^кон|^прем/;
function spreadByPlace(half: Piece[], rows: Row[]) {
  const own = rows.filter(r => half.some(p => p.own.has(r.id)) && r.cx > Math.min(...half.map(p => p.x0)) - 0.015 && r.cx < Math.max(...half.map(p => p.x1)) + 0.01);
  const long = own.filter(r => letters(r.text) >= 12);
  if (long.length === 0) return;
  const left = median(long.map(r => r.x0));
  const ends = long.map(r => r.x1).sort((a, b) => a - b);
  const right = ends[Math.floor(ends.length * 0.75)];
  for (const r of own) {
    const p = half.find(q => q.own.has(r.id) && r.cy > q.y0 - 0.02 && r.cy < q.y1 + 0.02) || half.find(q => q.own.has(r.id))!;
    if (r.x1 < left + 0.005) { p.num.push(r); continue; }
    if (r.x0 > right - 0.02) continue;
    const short = letters(r.text) < 12;
    // Продовження на наступній сторінці починається під шапкою: короткі обривки — це вона.
    if (short && (p.part > 0 || HEADER_WORD.test(plain(r.text)))) continue;
    // «56 о денежной претензіи»: номер, що злився з назвою.
    const text = r.x0 < left - 0.015 ? r.text.replace(/^\d{1,3}[.:]?\s+(?=\p{L})/u, '') : r.text;
    if (/\p{L}/u.test(text)) p.title.push({ ...r, text });
  }
}

// ---------- Колонки, вказані для опису ----------

const LONG = 12;   // літер у рядку, який точно з назви

// Де починаються назви на кожному боці кожної сторінки: від цього місця відлічуємо колонки.
function anchorsOf(halves: Map<string, Piece[]>, rows: Map<number, Row[]>): Map<string, number> {
  const out = new Map<string, number>();
  const shift = new Map<string, number[]>();
  const leftOf = (l: Piece[]) => Math.min(...l.map(p => p.x0));
  for (const [h, list] of halves) {
    const x0 = leftOf(list) - 0.015;
    const x1 = Math.max(...list.map(p => p.x1)) + 0.01;
    const long = (rows.get(list[0].page) || []).filter(r => letters(r.text) >= LONG && r.cx > x0 && r.cx < x1 && list.some(p => p.own.has(r.id)));
    if (long.length < 3) continue;
    const a = median(long.map(r => r.x0));
    out.set(h, a);
    const side = h.split('|')[1];
    shift.set(side, [...(shift.get(side) || []), a - leftOf(list)]);
  }
  for (const [h, list] of halves) {
    if (out.has(h)) continue;
    const known = shift.get(h.split('|')[1]) || [...shift.values()].flat();
    out.set(h, leftOf(list) + (known.length ? median(known) : 0.1));
  }
  return out;
}

// Чи схожий шматок на вміст колонки: слово назви, що почалося трохи лівіше, — не номер.
const fits = (s: string, f: ColumnField): boolean =>
  f === 'order_no' || f === 'case_no' ? /^[№\s]*[\dIІl|]{1,5}\s?[а-гa-c]?[.,:)]?$/.test(s)
    : f === 'page_count' ? !!sheetsOf(s)
      : f === 'year_range' ? /\d/.test(s) || s.split(/\s+/).some(w => !!monthOf(w))
        : letters(s) >= 2;

// Рядок, що зайшов у сусідню колонку, ріжемо біля межі, але лише між словами.
function cutRow(r: Row, side: SideColumns, anchor: number): Array<[number, Row]> {
  const edges = side.cols.map(c => anchor + c.at);
  const indexAt = (x: number) => { let i = 0; while (i + 1 < edges.length && x >= edges[i + 1]) i++; return i; };
  for (let i = indexAt(r.x0) + 1; i < edges.length && edges[i] < r.x1; i++) {
    const left = edges[i] - r.x0;
    const right = r.x1 - edges[i];
    if (left < 0.015 || right < 0.015) continue;
    const at = Math.round((left / (r.x1 - r.x0)) * r.text.length);
    let parts: [string, string] = [r.text, ''];
    if (side.cols[i - 1].field === 'title' && side.cols[i].field === 'year_range') {
      if (right > 0.035) parts = splitDateTail(r.text, at);
    } else {
      let far = 9;
      for (let j = Math.max(1, at - 6); j <= Math.min(r.text.length - 1, at + 6); j++) {
        if (!/\s/.test(r.text[j]) || Math.abs(j - at) >= far) continue;
        const [a, b] = [r.text.slice(0, j).trim(), r.text.slice(j).trim()];
        if (fits(a, side.cols[i - 1].field) && fits(b, side.cols[i].field)) [parts, far] = [[a, b], Math.abs(j - at)];
      }
    }
    if (!parts[0] || !parts[1]) continue;
    const a: Row = { ...r, text: parts[0], x1: edges[i], cx: (r.x0 + edges[i]) / 2 };
    const b: Row = { ...r, text: parts[1], x0: edges[i], cx: (edges[i] + r.x1) / 2 };
    return [...cutRow(a, side, anchor), ...cutRow(b, side, anchor)];
  }
  // Не розрізали — рядок належить колонці, у якій його більше.
  let best = 0;
  let most = -1;
  edges.forEach((e, i) => {
    const w = Math.min(r.x1, edges[i + 1] ?? 9) - Math.max(r.x0, i === 0 ? -9 : e);
    if (w > most) [most, best] = [w, i];
  });
  return [[best, r]];
}

function spreadByLayout(half: Piece[], rows: Row[], side: SideColumns, anchor: number) {
  const order = [...half].sort((a, b) => a.y0 - b.y0);
  const left = Math.min(anchor + side.cols[0].at, ...half.map(p => p.x0)) - 0.015;
  const right = anchor + side.end + 0.01;
  const inHalf = rows.filter(r => r.cx > left && r.cx < right).sort((a, b) => a.cy - b.cy);
  const lineH = median(inHalf.map(r => r.y1 - r.y0)) || 0.012;
  const got = new Map<Piece, Row[]>();
  for (const r of inHalf) {
    const inside = (q: Piece) => along(q, r) > q.y0 - lineH && along(q, r) < q.y1 + lineH;
    let p = order.find(q => q.own.has(r.id) && inside(q)) || order.find(q => q.own.has(r.id));
    if (!p) {
      p = [...order].reverse().find(q => along(q, r) > q.y0 - lineH * 0.4);
      if (!p || along(p, r) > p.y1 + lineH * 1.6) continue;
    }
    got.set(p, [...(got.get(p) || []), r]);
  }
  for (const p of half) {
    let mine = got.get(p) || [];
    // Продовження справи починається під шапкою сторінки: усе над першим довгим рядком — це вона.
    if (p.part > 0 && !mine.some(r => r.col)) {
      const first = mine.filter(r => letters(r.text) >= LONG).map(r => r.y0).sort((a, b) => a - b)[0];
      mine = first === undefined ? [] : mine.filter(r => r.cy > first - lineH * 0.3);
    }
    const cells = side.cols.map(c => ({ field: c.field, rows: [] as Row[] }));
    const dateCol = side.cols.findIndex(c => c.field === 'year_range');
    for (const row of mine) for (const [i, r] of cutRow(row, side, anchor)) {
      const f = side.cols[i].field;
      if (f === 'title') {
        if (!r.col && letters(r.text) < LONG && HEADER_WORD.test(plain(r.text))) continue;
        // Номер, що стоїть впритул до назви.
        const before = side.cols[i - 1]?.field;
        if ((before === 'order_no' || before === 'case_no') && r.x1 < anchor + 0.006 && fits(r.text, before)) { cells[i - 1].rows.push(r); continue; }
        if (!/\p{L}/u.test(r.text) && r.text.length < 2) continue;
        // «56 о денежной претензіи»: номер, що злився з назвою.
        const numbered = r.x0 < anchor - 0.015 && (before === 'order_no' || before === 'case_no');
        cells[i].rows.push(numbered ? { ...r, text: r.text.replace(/^\d{1,4}[.:]?\s+(?=\p{L})/u, '') } : r);
      } else if (f === 'page_count' && dateCol >= 0 && /^[1IІ][78]\d\d/.test(r.text)) cells[dateCol].rows.push(r);
      else cells[i].rows.push(r);
    }
    p.cells = cells;
    for (const c of cells) {
      if (c.field === 'title') p.title.push(...c.rows);
      else if (c.field === 'year_range') p.date.push(...c.rows);
      else if (c.field === 'page_count') p.sheets.push(...c.rows);
      else if (c.field === 'order_no') p.num.push(...c.rows);
    }
  }
}

const HEADER_OF: Array<[ColumnField, RegExp]> = [
  ['order_no', /^поряд/],
  ['case_no', /^д.ловод|^делопр/],
  ['title', /^заголов|^назва|^содерж|^наимен/],
  ['year_range', /^дат|зак.нч|закинч|^оконч|крайн|^год/],
  ['page_count', /^к.{0,2}ль|^к.?сть$|^арк|^лист/],
  ['notes', /^зазнач|^прим[еі]/],
];
const USUAL: ColumnField[] = ['order_no', 'case_no', 'title', 'year_range', 'page_count', 'notes'];

// Слова шапки над справами: яка графа де стоїть.
function headerWords(rows: Row[], pieces: Piece[], halves: Map<string, Piece[]>): Map<ColumnField, { x0: number; x1: number }> {
  const top = Math.min(...pieces.map(p => p.y0)) + 0.01;
  // Сусідній бік розвороту має свою шапку: її слова сюди не беремо.
  const x0 = Math.min(...pieces.map(p => p.x0));
  const others = [...halves.values()].filter(l => l[0].page === pieces[0].page && l !== pieces).map(l => Math.min(...l.map(p => p.x0)));
  const left = x0 - (others.some(x => x < x0) ? 0.01 : 0.03);
  const right = Math.min(Math.max(...pieces.map(p => p.x1)) + 0.1, ...others.filter(x => x > x0).map(x => x - 0.01));
  const out = new Map<ColumnField, { x0: number; x1: number }>();
  for (const r of rows) {
    if (r.cy >= top || r.col || r.cx < left || r.cx > right) continue;
    const f = HEADER_OF.find(([, re]) => re.test(plain(r.text)))?.[0];
    if (!f) continue;
    const was = out.get(f);
    out.set(f, was ? { x0: Math.min(was.x0, r.x0), x1: Math.max(was.x1, r.x1) } : { x0: r.x0, x1: r.x1 });
  }
  return out;
}

// Чи стоять графи у звичному порядку: номер, назва, дати, аркуші. false — точно ні.
function usualOrder(heads: Array<Map<ColumnField, { x0: number; x1: number }>>): boolean {
  const full = heads.filter(h => h.size >= 3);
  const odd = full.filter(h => {
    const xs = USUAL.filter(f => h.has(f)).map(f => h.get(f)!.x0);
    return xs.some((x, i) => i > 0 && x <= xs[i - 1]);
  });
  return odd.length * 2 <= full.length;
}

// Колонки, з яких адмін починає: з шапки, а якщо її не прочитано — за місцем довгих рядків.
function suggest(halves: Array<[string, Piece[]]>, allHalves: Map<string, Piece[]>, rows: Map<number, Row[]>, anchors: Map<string, number>): ColumnLayout {
  const out: ColumnLayout = {};
  const guessed: string[] = [];
  for (const side of new Set(halves.map(([h]) => h.split('|')[1]))) {
    const mine = halves.filter(([h]) => h.split('|')[1] === side);
    const seen = new Map<ColumnField, Array<{ x0: number; x1: number }>>();
    for (const [h, list] of mine) {
      const a = anchors.get(h)!;
      for (const [f, x] of headerWords(rows.get(list[0].page) || [], list, allHalves)) seen.set(f, [...(seen.get(f) || []), { x0: x.x0 - a, x1: x.x1 - a }]);
    }
    const found = [...seen].filter(([f, l]) => f === 'title' || l.length >= Math.max(1, mine.length * 0.3))
      .map(([field, l]) => ({ field, x0: median(l.map(x => x.x0)), x1: median(l.map(x => x.x1)) }))
      .sort((a, b) => a.x0 - b.x0);
    const own = mine.flatMap(([h, list]) => (rows.get(list[0].page) || []).filter(r => list.some(p => p.own.has(r.id) && r.cx > p.x0 - 0.02 && r.cx < p.x1 + 0.02)).map(r => ({ x0: r.x0 - anchors.get(h)!, x1: r.x1 - anchors.get(h)!, long: letters(r.text) >= LONG })));
    const at = (list: number[], q: number) => [...list].sort((a, b) => a - b)[Math.floor((list.length - 1) * q)] ?? 0;
    const start = Math.min(-0.03, at(own.map(r => r.x0), 0.02) - 0.005);
    const last = at(own.map(r => r.x1), 0.98) + 0.01;
    if (found.length >= 3 && found.some(f => f.field === 'title') && found.some(f => f.field !== 'title' && f.field !== 'order_no' && f.field !== 'case_no')) {
      out[side] = {
        cols: found.map((f, i) => ({
          field: f.field,
          at: i === 0 ? Math.min(start, f.x0 - 0.01) : f.field === 'title' ? -0.012 : found[i - 1].field === 'title' ? f.x0 - 0.01 : (found[i - 1].x1 + f.x0) / 2,
        })),
        end: Math.max(last, found[found.length - 1].x1 + 0.01),
      };
      continue;
    }
    guessed.push(side);
    const right = at(own.filter(r => r.long).map(r => r.x1), 0.75) + 0.002;
    out[side] = { cols: [{ field: 'order_no', at: start }, { field: 'title', at: -0.012 }, { field: 'year_range', at: right }], end: Math.max(last, right + 0.03) };
  }
  const sure = Object.keys(out).find(s => !guessed.includes(s));
  if (sure !== undefined) for (const s of guessed) out[s] = out[sure];
  return Object.fromEntries(Object.entries(out).map(([k, v]) => [k, sorted(v)]));
}

// Сторінка для вибору колонок: рядки й боки з точкою відліку.
export interface OpysPage {
  page: number;
  rows: Array<{ x0: number; y0: number; x1: number; y1: number; text: string }>;
  halves: Array<{ side: string; anchor: number; y0: number; y1: number }>;
}

export function opysPages(d: any): OpysPage[] {
  const rows = readRows(d);
  const sure = d.spravy.map((s: any, i: number) => (s?.nomer_pevnyi ? i : -1)).filter((i: number) => i >= 0);
  const list = sure.length ? d.spravy.slice(sure[0], sure[sure.length - 1] + 1) : d.spravy;
  const { halves } = readPieces(list);
  const anchors = anchorsOf(halves, rows);
  const out = new Map<number, OpysPage>();
  for (const [h, l] of halves) {
    const page = l[0].page;
    const o = out.get(page) || { page, rows: (rows.get(page) || []).map(({ x0, y0, x1, y1, text }) => ({ x0, y0, x1, y1, text })), halves: [] };
    o.halves.push({ side: h.split('|')[1], anchor: anchors.get(h)!, y0: Math.min(...l.map(p => p.y0)), y1: Math.max(...l.map(p => p.y1)) });
    out.set(page, o);
  }
  return [...out.values()].sort((a, b) => a.page - b.page);
}

// Справи, які розпізнавання не склало: рядки під шапкою, що не належать жодній справі,
// і «продовження», над яким стоїть власний номер (перша справа колонки, приклеєна до
// останньої справи попередньої). Вставляємо їх на своє місце, щоб номери йшли за порядком.
function addLost(cases: any[], pieces: Piece[], halves: Map<string, Piece[]>, rows: Map<number, Row[]>, cols: Map<string, Columns>): any[] {
  const after = new Map<number, any[]>();
  const cut = new Map<number, Set<number>>();   // справа → шматки, що виявилися окремими справами
  const cutRows = new Set<string>();
  for (const [h, half] of halves) {
    const c = cols.get(h);
    if (!c) continue;
    const list = rows.get(half[0].page) || [];
    const mine = new Set(half.flatMap(p => [...p.own]));
    const titles = list.filter(r => r.col === 'назва' && mine.has(r.id));
    if (titles.length === 0) continue;
    const titleX = median(titles.map(r => r.x0)) - 0.03;
    const left = Math.min(...half.map(p => p.x0)) - 0.015;
    const lineH = median(titles.map(r => r.y1 - r.y0));
    const taken = new Set<string>();
    const lostCase = (cl: Row[], number: Row | undefined) => {
      const x0 = Math.min(...half.map(p => p.x0));
      const y0 = Math.min(...cl.map(r => r.y0));
      const y1 = Math.max(...cl.map(r => r.y1));
      return {
        nomer: number ? Number(sheetsOf(number.text)) : null,
        nomer_pevnyi: !!number,
        mistsia: [{ storinka: half[0].page, bik: h.split('|')[1] || null, kuty: [x0, y0, c.sheetsEnd, y0, c.sheetsEnd, y1, x0, y1] }],
        riadky: cl.map(r => r.id),
        lost: true,
        titleX,
      };
    };
    const isNumber = (r: Row) => r.x1 < titleX + 0.02 && !!sheetsOf(r.text);
    for (const p of half.filter(q => q.part > 0)) {
      const cl = list.filter(r => p.own.has(r.id) && r.cx > left && r.cx < c.sheetsEnd + 0.02);
      const above = list.filter(r => !r.col && r.y0 > c.bottom - 0.004 && !/дати|арк/.test(plain(r.text)) && r.cx > left && r.cx < c.sheetsEnd + 0.02).sort((a, b) => b.y1 - a.y1);
      for (const r of above) {
        const top = Math.min(...cl.map(q => q.y0));
        if (r.y0 < top + lineH && top - r.y1 < lineH * 1.2) cl.push(r);
      }
      const number = cl.find(r => !p.own.has(r.id) && isNumber(r));
      if (!number) continue;
      for (const r of cl) taken.add(r.id);
      for (const r of cl) cutRows.add(r.id);
      cut.set(p.k, (cut.get(p.k) || new Set()).add(p.part));
      after.set(p.k, [...(after.get(p.k) || []), lostCase(cl, number)]);
    }
    const near = (r: Row) => taken.has(r.id) || half.some(p => along(p, r) > p.y0 - lineH * 0.6 && along(p, r) < p.y1 + lineH * 1.6);
    const free = list
      .filter(r => !r.col && r.y0 > c.bottom - 0.004 && !/дати|арк/.test(plain(r.text)) && r.cx > left && r.cx < c.sheetsEnd + 0.02 && !near(r))
      .sort((a, b) => a.y0 - b.y0);
    const clusters: Row[][] = [];
    for (const r of free) {
      const last = clusters[clusters.length - 1];
      if (last && r.y0 - Math.max(...last.map(q => q.y1)) < lineH * 1.2) last.push(r);
      else clusters.push([r]);
    }
    for (const cl of clusters) {
      const text = cl.filter(r => r.x0 >= titleX && r.x0 < c.date && letters(cleanText(r.text)) >= 8);
      const number = cl.find(isNumber);
      if (text.length < (number ? 1 : 2)) continue;
      const y0 = Math.min(...cl.map(r => r.y0));
      const x0 = Math.min(...half.map(p => p.x0));
      const before = pieces.filter(p => p.page < half[0].page || (p.page === half[0].page && (p.x0 < x0 - 0.2 || (p.half === h && p.y0 < y0))));
      const k = before.length ? Math.max(...before.map(p => p.k)) : -1;
      after.set(k, [...(after.get(k) || []), lostCase(cl, number)]);
    }
  }
  const without = (s: any, k: number) => {
    const parts = cut.get(k);
    return parts ? { ...s, mistsia: s.mistsia.filter((_: any, i: number) => !parts.has(i)), riadky: s.riadky.filter((id: any) => !cutRows.has(String(id))) } : s;
  };
  return after.size === 0 ? cases : [...(after.get(-1) || []), ...cases.flatMap((s, k) => [without(s, k), ...(after.get(k) || [])])];
}

// Дві справи, склеєні в одну: між рядками назви великий проміжок, і кількість аркушів
// є і над ним, і під ним. Номер другої розпізнавання пропустило — його впише адмін.
function splitGlued(cases: any[], pieces: Piece[], rows: Map<number, Row[]>, cols: Map<string, Columns>): any[] {
  const second = new Map<number, any>();
  const first = new Map<number, any>();
  for (const p of pieces) {
    const c = cols.get(p.half);
    const s = cases[p.k];
    if (!c || s.mistsia.length !== 1) continue;
    const own = (rows.get(p.page) || []).filter(r => p.own.has(r.id));
    const title = own.filter(r => r.col === 'назва').sort((a, b) => a.y0 - b.y0);
    if (title.length < 2) continue;
    const lineH = median(title.map(r => r.y1 - r.y0));
    const i = title.findIndex((r, j) => j > 0 && r.y0 - title[j - 1].y1 > lineH * 1.8);
    if (i < 0) continue;
    const cut = title[i].y0 - lineH * 0.3;
    const sheets = own.filter(r => r.cx >= c.sheets && sheetsOf(r.text));
    if (!sheets.some(r => r.cy < cut) || !sheets.some(r => r.cy > cut)) continue;
    const part = (list: Row[], y0: number, y1: number) => ({
      mistsia: [{ ...s.mistsia[0], kuty: [p.x0, y0, p.x1, y0, p.x1, y1, p.x0, y1] }],
      riadky: list.map(r => r.id),
    });
    first.set(p.k, { ...s, ...part(own.filter(r => r.cy < cut), p.y0, cut - lineH * 0.2) });
    second.set(p.k, { ...part(own.filter(r => r.cy > cut), title[i].y0, p.y1), nomer: null, nomer_pevnyi: false, glued: true });
  }
  return second.size === 0 ? cases : cases.flatMap((s, k) => (second.has(k) ? [first.get(k), second.get(k)] : [s]));
}

// ---------- Номери ----------

// Найдовший ряд номерів, що зростають: хто до нього не ввійшов, стоїть не на своєму місці.
export function inOrder(numbers: Array<number | null>): Set<number> {
  const best: number[] = [];   // довжина ряду, що закінчується на i
  const prev: number[] = [];
  let end = -1;
  numbers.forEach((n, i) => {
    best[i] = n === null ? 0 : 1;
    prev[i] = -1;
    if (n === null) return;
    for (let j = 0; j < i; j++) {
      const m = numbers[j];
      if (m !== null && m <= n && best[j] + 1 > best[i]) [best[i], prev[i]] = [best[j] + 1, j];
    }
    if (end < 0 || best[i] > best[end]) end = i;
  });
  const out = new Set<number>();
  for (let i = end; i >= 0; i = prev[i]) out.add(i);
  return out;
}

export function ranges(list: number[]): string {
  const out: string[] = [];
  for (let i = 0; i < list.length; i++) {
    const from = list[i];
    while (list[i + 1] === list[i] + 1) i++;
    out.push(from === list[i] ? `${from}` : `${from}–${list[i]}`);
  }
  return out.join(', ');
}

// ---------- Файл ----------

function readPieces(cases: any[]): { pieces: Piece[]; halves: Map<string, Piece[]> } {
  const pieces: Piece[] = [];
  cases.forEach((s, k) => {
    const own = new Set<string>((s?.riadky || []).map(String));
    (s?.mistsia || []).forEach((m: any, part: number) => {
      if (!num4(m?.kuty, 8) || !Number.isInteger(m.storinka)) return;
      const b = boundsOf(m.kuty);
      const slope = m.kuty[2] > m.kuty[0] ? (m.kuty[3] - m.kuty[1]) / (m.kuty[2] - m.kuty[0]) : 0;
      // y0/y1 — верх і низ біля лівого краю: решту дає нахил.
      pieces.push({
        k, part, page: m.storinka, half: `${m.storinka}|${m.bik ?? ''}`, ...b, y0: m.kuty[1], y1: m.kuty[7], slope, own,
        lost: !!s.lost, titleX: Number(s.titleX) || 0, title: [], date: [], sheets: [], num: [],
      });
    });
  });
  const halves = new Map<string, Piece[]>();
  for (const p of pieces) halves.set(p.half, [...(halves.get(p.half) || []), p]);
  return { pieces, halves };
}

export function parseOpysFile(d: any, layout?: ColumnLayout): AiTextFile {
  let cases: any[] = d.spravy;
  if (cases.length === 0) throw new Error('У файлі немає розпізнаних справ (spravy).');
  const rows = readRows(d);
  let { pieces, halves } = readPieces(cases);
  const cols = new Map<string, Columns>();
  for (const [h, list] of halves) {
    const c = readHeader(rows.get(list[0].page) || [], list);
    if (c) cols.set(h, c);
  }
  const split = splitGlued(cases, pieces, rows, cols);
  if (split !== cases) {
    cases = split;
    ({ pieces, halves } = readPieces(cases));
  }
  const all = addLost(cases, pieces, halves, rows, cols);
  if (all !== cases) {
    cases = all;
    ({ pieces, halves } = readPieces(cases));
  }

  // Титул, передмова й підписи теж записані справами. Справжні — між першим і останнім певним номером.
  const sure = cases.map((s, i) => (s?.nomer_pevnyi ? i : -1)).filter(i => i >= 0);
  let from = sure[0] ?? 0;
  let to = sure[sure.length - 1] ?? cases.length - 1;
  // Крайні номери бувають непевні. Якщо вони рівно продовжують ряд, це теж справи.
  const follows = (a: any, b: any) => Number.isInteger(a?.nomer) && Number.isInteger(b?.nomer) && a.nomer > 0 && b.nomer > a.nomer && b.nomer - a.nomer <= 5;
  const closing = (s: any) => /проверено|внесено|итого|(всего|дело под|дел[оа]? \S+ номер)/iu.test(cleanText(String(s?.nazva || '')));
  while (from > 0 && follows(cases[from - 1], cases[from])) from--;
  while (to < cases.length - 1 && follows(cases[to], cases[to + 1]) && !closing(cases[to + 1])) to++;
  const isCase = (k: number) => k >= from && k <= to;

  const tableHalves = [...halves].filter(([, l]) => l.some(p => isCase(p.k)));
  const hasHeaders = tableHalves.filter(([h]) => cols.has(h)).length >= tableHalves.length * 0.6;
  const allRows = [...rows.values()].flat();
  const byPlace = cols.size === 0 && allRows.length > 0 && !allRows.some(r => r.col);
  const anchors = anchorsOf(halves, rows);
  // Порядок граф відомий, лише коли шапку прочитано й він звичний. Інакше його вказує адмін.
  const usual = usualOrder(tableHalves.map(([, l]) => headerWords(rows.get(l[0].page) || [], l, halves)));
  const needColumns = !layout && allRows.length > 0 && (!hasHeaders || !usual);
  const suggested = layout || suggest(tableHalves.length ? tableHalves : [...halves], halves, rows, anchors);
  for (const [h, list] of halves) {
    const pageRows = rows.get(list[0].page) || [];
    const side = layout && sideOf(layout, h.split('|')[1]);
    if (side) spreadByLayout(list, pageRows, sorted(side), anchors.get(h)!);
    else if (byPlace) spreadByPlace(list, pageRows);
    else spread(list, pageRows, cols.get(h) || null);
  }

  const real = cases.map((_, k) => k).filter(isCase);
  const numbers = real.map(k => (Number.isInteger(cases[k].nomer) ? (cases[k].nomer as number) : null));
  const good = inOrder(numbers);
  const place = new Map(real.map((k, i) => [k, i]));

  const firstPage = new Map<number, number>();
  for (const p of pieces) if (!firstPage.has(p.k)) firstPage.set(p.k, p.page);
  // Завірчий підпис після останньої справи приклеюється до неї як продовження.
  const signature = (p: Piece) => /архив|внесено в оп|отделом|налицо/iu.test(p.title.map(r => cleanText(r.text)).join(' '));

  // Літера номера є лише в самому рядку: «264a».
  const suffix = new Map<number, string>();
  for (const p of pieces) for (const r of p.num) {
    const m = /^\d+\s*([а-г])\.?$/.exec(toCyr(r.text).toLowerCase());
    if (m) suffix.set(p.k, m[1]);
  }
  const letterOf = (k: number) => suffix.get(k) || '';

  // Рядки є не в кожному файлі, і не завжди вони прив'язані до справ та колонок. Тоді
  // беремо поля, які розпізнавання склало саме (nazva, daty, arkushi).
  const filledBy = new Map<number, Record<'title' | 'date' | 'sheets', boolean>>();
  for (const p of pieces) {
    const f = filledBy.get(p.k) || { title: false, date: false, sheets: false };
    filledBy.set(p.k, { title: f.title || p.title.length > 0, date: f.date || p.date.length > 0, sheets: f.sheets || p.sheets.length > 0 });
  }
  let readyMade = 0;
  const fromFile = (k: number): { title: string; date: string; sheets: string } => {
    const f = filledBy.get(k)!;
    const s = cases[k];
    const str = (v: unknown) => String(v ?? '').trim();
    // У рукописному описі назва без жодного довгого рядка буває шапкою наступної сторінки.
    const header = byPlace && /на\s?зва/iu.test(str(s.nazva));
    const title = f.title || header ? '' : joinTitle([str(s.nazva)]);
    if (title && isCase(k)) readyMade++;
    // Дату й аркуші — лише коли рядків справи немає зовсім: інакше їх уже розкладено.
    if ((layout && allRows.length > 0) || (!byPlace && (f.title || f.date || f.sheets))) return { title, date: '', sheets: '' };
    // Рік — не кількість аркушів.
    const sheets = /^1[5-9]\d\d$/.test(str(s.arkushi)) ? '' : sheetsOf(str(s.arkushi));
    return { title, date: cleanDate([str(s.daty), sheets ? '' : str(s.arkushi)]), sheets };
  };

  const texts: AiFileText[] = [];
  const add = (p: Piece, first: boolean, group: number | undefined) => {
    const s = cases[p.k];
    const byLine = (a: Row, b: Row) => (Math.abs(along(p, a) - along(p, b)) < 0.005 ? a.x0 - b.x0 : along(p, a) - along(p, b));
    const pick = (list: Row[]) => [...list].sort(byLine).map(r => r.text);
    const sheets = [...new Set(pick(p.sheets).map(sheetsOf).filter(Boolean))];
    const empty = byPlace && !first && p.title.length === 0;   // під «продовженням» лише шапка
    const skip = !isCase(p.k) || empty || (!first && firstPage.get(p.k) !== p.page && signature(p));
    const letter = letterOf(p.k);
    const at = place.get(p.k);
    const n = at === undefined ? null : numbers[at];
    const warn: string[] = [];
    if (!skip && first && at !== undefined) {
      if (s.glued) warn.push('розпізнавання склеїло її з попередньою справою, номера не прочитало');
      else if (n === null) warn.push('номер не прочитано');
      else if (!good.has(at)) {
        const near = (step: number) => { for (let i = at + step; i >= 0 && i < real.length; i += step) if (good.has(i)) return numbers[i]; };
        const [a, b] = [near(-1), near(1)];
        warn.push(`номер ${n} не за порядком${a !== undefined && b !== undefined ? `: сусідні ${a} і ${b}` : ''}`);
      }
      if (s.lost) warn.push('розпізнавання не виділило цю справу, зону складено з рядків');
      else if (n !== null && numbers.some((x, i) => x === n && i !== at && good.has(i) && letterOf(real[i]) === letter) && good.has(at)) warn.push(`номер ${n} повторюється`);
      if (!layout && hasHeaders && !cols.has(p.half)) warn.push('на сторінці немає шапки таблиці');
      if (sheets.length > 1) warn.push(`кілька чисел у колонці аркушів: ${sheets.join(', ')}`);
    }
    const ready = first ? fromFile(p.k) : { title: '', date: '', sheets: '' };
    // Зона — за рядками справи й до кінця колонки аркушів.
    const mine = byPlace ? [] : p.cells ? p.cells.flatMap(x => x.rows) : [...p.title, ...p.date, ...p.sheets, ...p.num];
    const c = cols.get(p.half);
    const own = layout && sideOf(layout, p.half.split('|')[1]);
    const pad = 0.007;
    const side = halves.get(p.half)!;
    const x0 = Math.max(0, Math.min(...side.map(q => q.x0), ...mine.map(r => r.x0)) - pad);
    const x1 = Math.min(1, Math.max(p.x1, own ? anchors.get(p.half)! + own.end : c ? c.sheetsEnd : 0, ...mine.map(r => r.x1)) + pad);
    const y0 = Math.max(0, Math.min(...(mine.length ? mine.map(r => r.y0) : [p.y0])) - pad);
    const y1 = Math.min(1, Math.max(...(mine.length ? mine.map(r => r.y1) : [p.y1])) + pad);
    const cell = (field: ColumnField, join: (rows: string[]) => string, glue: string) =>
      (p.cells || []).filter(x => x.field === field).map(x => join(pick(x.rows))).filter(Boolean).join(glue);
    const words = (list: string[]) => list.map(cleanText).filter(Boolean).join(' ');
    texts.push({
      source: String(d.fail_commons || ''),
      page: p.page,
      box: [x0, y0, x1 - x0, y1 - y0],
      ord: texts.length,
      answers: [
        first && n !== null ? `${n}${letter}` : '',
        cell('case_no', words, ' '),
        skip && !isCase(p.k) ? String(s.nazva || '').trim() : joinTitle(pick(p.title)) || ready.title,
        // Початок і кінець бувають у двох окремих графах.
        (p.cells ? cell('year_range', cleanDate, ' - ') : cleanDate(pick(p.date))) || ready.date,
        sheets[sheets.length - 1] || ready.sheets,
        cell('notes', words, ' '),
      ],
      tight: true,
      ...(group !== undefined && !skip ? { group } : {}),
      ...(skip ? { skip: true } : {}),
      ...(warn.length ? { warn: warn.join('; ') } : {}),
    });
  };
  cases.forEach((_, k) => {
    const mine = pieces.filter(p => p.k === k).sort((a, b) => a.part - b.part);
    mine.forEach((p, i) => add(p, i === 0, mine.filter((q, j) => j === 0 || !byPlace || q.title.length > 0).length > 1 ? k : undefined));
  });
  if (texts.length === 0) throw new Error('У файлі немає координат справ (mistsia).');

  const have = [...new Set(numbers.filter((n, i): n is number => n !== null && good.has(i)))].sort((a, b) => a - b);
  const seen = new Set(have);
  const gaps: number[] = [];
  for (let n = have[0] ?? 0; n < (have[have.length - 1] ?? 0); n++) if (!seen.has(n)) gaps.push(n);
  const doubtful = texts.filter(t => t.warn && !t.skip).length;
  const count = (i: number) => new Set(texts.filter(t => !t.skip && t.answers[i]).map((t, j) => t.group ?? `-${j}`)).size;
  const noTitle = real.length - count(2);
  const lost = cases.filter(s => s.lost);
  const notes = [
    lost.length ? `Справи, яких розпізнавання не виділило, відновлено з рядків: ${lost.map(s => s.nomer ?? 'без номера').join(', ')}.` : '',
    needColumns ? (usual ? 'Шапку таблиці не прочитано, тому невідомо, де яка колонка.' : 'Колонки в цьому описі стоять не у звичному порядку.') + ' Вкажіть їх на сторінці.' : '',
    noTitle > 0 ? `Без назви: ${noTitle} із ${real.length}.` : '',
    readyMade ? `Назви взято з файлу як є, без розкладання за колонками: ${readyMade}. У них могли лишитися шматки дат.` : '',
    `Справ: ${real.length}. З датами: ${count(3)}, з кількістю аркушів: ${count(4)}.`,
    cases.length > real.length ? `Не схожі на справи (титул, передмова, підписи): ${cases.length - real.length}. Вони в списку «Тексти без зони».` : '',
    doubtful ? `Звірте номери або межі: ${doubtful}, ці зони бурштинові.` : '',
    gaps.length ? `Немає номерів (${gaps.length}): ${ranges(gaps)}. Перевірте, чи ці справи вибули, чи їх пропустило розпізнавання.` : '',
  ].filter(Boolean);

  return {
    columns: COLUMNS.map((c, i) => ({ ...c, filled: count(i) })),
    texts,
    withPage: texts.length,
    withBox: texts.length,
    pdfPages: Number.isInteger(d.storinok_u_pdf) ? d.storinok_u_pdf : undefined,
    notes,
    needColumns,
    layout: allRows.length > 0 ? suggested : undefined,
    has: layout ? COLUMNS.map(c => layoutFields(layout).has(c.role as ColumnField)) : undefined,
  };
}
