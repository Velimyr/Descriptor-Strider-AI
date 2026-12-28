// Розбір файлу з ШІ-текстами для режиму «ШІ-перевірка».
//
// Формати: файл машинного розпізнавання опису (src/lib/opysFile.ts) і «Експорт проєкту»
// зі сторінки розпізнавання (tableStructure + results[]). Решта коду працює з AiTextFile
// і про формат файлу не знає.
import type { AiTextPayload } from '../services/telegramApi';
import { mergeAnswers } from './mergeAnswers';
import { fundOpys } from './aiZones';
import type { ColumnLayout } from './opysColumns';
import { isOpysFile, parseOpysFile } from './opysFile';
import { inferColumnRole } from './tableColumns';

export interface AiTextColumn {
  label: string;
  role: string;
  filled: number;   // у скількох записах колонка не порожня
}

export interface AiFileText extends AiTextPayload {
  group?: number;    // шматки однієї справи (розірвана між колонками чи сторінками)
  skip?: boolean;    // не схоже на справу: зону самі не робимо
  warn?: string;     // що звірити адміну
  tight?: boolean;   // рамка вже з полями й вирівняна
}

export interface AiTextFile {
  columns: AiTextColumn[];
  texts: AiFileText[];      // answers — за порядком columns
  withPage: number;
  withBox: number;
  pdfPages?: number;        // скільки сторінок було в розпізнаному PDF
  notes?: string[];         // підсумок для адміна
  needColumns?: boolean;    // невідомо, де яка колонка: заливати не можна, доки адмін не вкаже
  layout?: ColumnLayout;    // колонки: вказані або припущення, з якого починати
  has?: boolean[];          // які поля є в таблиці цього опису
}

// Окреме поле учасника: у ШІ-текстах його немає, у бали воно не йде.
export const COMMENT_LABEL = 'Коментар розпізнавача';
export const isCommentLabel = (label: string) => /коментар/i.test(label);

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

export const NEED_COLUMNS = 'невідомо, де яка колонка в цьому описі. Вкажіть їх у вкладці «Підготовка справ» кнопкою «Колонки» біля опису';

export function parseAiTextFile(json: string, layoutFor?: (code: string) => ColumnLayout | undefined): AiTextFile {
  let data: any;
  try {
    data = JSON.parse(json);
  } catch {
    throw new Error('Файл не схожий на JSON.');
  }
  if (isOpysFile(data)) return parseOpysFile(data, layoutFor?.(fundOpys(String(data.fail_commons || '')) || ''));
  const cols: any[] = Array.isArray(data?.tableStructure) ? data.tableStructure : [];
  const results: any[] = Array.isArray(data?.results) ? data.results : [];
  if (cols.length === 0) throw new Error('У файлі немає структури таблиці (tableStructure).');
  if (results.length === 0) throw new Error('У файлі немає розпізнаних справ (results).');

  const texts = results.map((r, i): AiTextPayload => {
    const page = Number(r?.pageNumber);
    // boundingBox: [ymin, xmin, ymax, xmax] у тисячних частках сторінки.
    const b = Array.isArray(r?.boundingBox) ? r.boundingBox.map(Number) : [];
    let box: AiTextPayload['box'] = null;
    // [0, 0, 1000, 1000] сторінка розпізнавання ставить, коли ШІ координат не дав.
    if (b.length === 4 && b.every(Number.isFinite) && b.join() !== '0,0,1000,1000') {
      const [y0, x0, y1, x1] = b.map((v: number) => clamp01(v / 1000));
      if (x1 > x0 && y1 > y0) box = [x0, y0, x1 - x0, y1 - y0];
    }
    return {
      source: String(r?.pdfUrl || ''),
      page: Number.isInteger(page) && page > 0 ? page : null,
      box,
      ord: i,
      answers: cols.map(c => String(r?.data?.[c.id] ?? '').trim()),
    };
  });
  return {
    columns: cols.map((c, i) => ({
      label: String(c.label || '').trim() || `Колонка ${i + 1}`,
      role: inferColumnRole(c),
      filled: texts.filter(t => t.answers[i]).length,
    })),
    texts,
    withPage: texts.filter(t => t.page !== null).length,
    withBox: texts.filter(t => t.box).length,
  };
}

const norm = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

// Дозавантаження: поля опису вже зафіксовано, тож шукаємо відповідну колонку файлу
// для кожного. −1 — такої колонки немає.
export function matchColumns(columns: AiTextColumn[], questions: Array<{ label: string }>): number[] {
  return questions.map(q => columns.findIndex(c => norm(c.label) === norm(q.label)));
}

export interface FieldsPlan {
  questions: Array<{ label: string; role: string }>;
  scoredFields: number[];
  columns: number[];   // яку колонку файлу взяти для кожного поля; −1 — порожнє поле
}

// Поля опису з вибраних колонок файлу. Коментар учасника додаємо завжди.
export function planFields(columns: AiTextColumn[], show: boolean[], score: boolean[]): FieldsPlan {
  const picked = columns.map((_, i) => i).filter(i => show[i]);
  const questions = picked.map(i => ({ label: columns[i].label, role: columns[i].role }));
  const from = [...picked];
  if (!questions.some(x => isCommentLabel(x.label))) {
    questions.push({ label: COMMENT_LABEL, role: 'none' });
    from.push(-1);
  }
  return {
    questions,
    scoredFields: from.map((c, i) => (c >= 0 && score[c] ? i : -1)).filter(i => i >= 0),
    columns: from,
  };
}

// Поля, які вже є в описі, але яких немає у файлі: такий файл до опису не підходить.
export const missingFields = (columns: AiTextColumn[], questions: Array<{ label: string }>): string[] => {
  const at = matchColumns(columns, questions);
  return questions.filter((q, i) => at[i] < 0 && !isCommentLabel(q.label)).map(q => q.label);
};

export const pickAnswers = (answers: string[], columns: number[]): string[] =>
  columns.map(i => (i < 0 ? '' : answers[i] || ''));

// Справи вже нарізано й залито: кожній потрібен один текст, а не шматки.
export function onePerCase(file: AiTextFile): AiTextFile {
  const roles = file.columns.map(c => c.role);
  const groups = new Map<number, AiFileText[]>();
  const texts: AiFileText[] = [];
  for (const t of file.texts) {
    if (t.skip) continue;
    const list = t.group === undefined ? undefined : groups.get(t.group);
    if (list) list.push(t);
    else {
      if (t.group !== undefined) groups.set(t.group, [t]);
      texts.push(t);
    }
  }
  const whole = texts.map((t, i) => {
    const parts = t.group === undefined ? [t] : groups.get(t.group)!;
    return { ...t, ord: i, answers: mergeAnswers(roles, parts.map(p => p.answers)) };
  });
  return { ...file, texts: whole, columns: file.columns.map((c, i) => ({ ...c, filled: whole.filter(t => t.answers[i]).length })) };
}
