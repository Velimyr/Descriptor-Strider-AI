// Розбір файлу з ШІ-текстами для режиму «ШІ-перевірка».
//
// Формати: файл машинного розпізнавання опису (src/lib/opysFile.ts) і «Експорт проєкту»
// зі сторінки розпізнавання (tableStructure + results[]). Решта коду працює з AiTextFile
// і про формат файлу не знає.
import type { AiTextPayload } from '../services/telegramApi';
import { mergeAnswers } from './mergeAnswers';
import { fundOpys } from './aiZones';
import { canBeEmpty } from './emptyField';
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

// Яка колонка файлу відповідає кожному полю: за назвою, а якщо назви різняться — за роллю
// («Номер справи» в адмінці, «Номер справи (додатковий)» у файлі). −1 — такої немає.
export function matchColumns(columns: Array<{ label: string; role: string }>, fields: AiField[]): number[] {
  const at = fields.map(f =>
    columns.findIndex(c => norm(c.label) === norm(f.label) || (isCommentLabel(c.label) && isCommentLabel(f.label)))
  );
  const taken = new Set(at);
  return at.map((found, i) => {
    if (found >= 0 || !fields[i].role || fields[i].role === 'none') return found;
    const k = columns.findIndex((c, n) => !taken.has(n) && c.role === fields[i].role);
    taken.add(k);
    return k;
  });
}

export interface AiField { label: string; role: string; empty?: boolean }

// Поля учасника задає перелік «Питання» в адмінці, а не файл: чого у файлі немає, те
// порожнє, і людина може вписати його з картинки. Поле коментаря є завжди.
export function toAdminFields<T extends { columns: AiTextColumn[]; texts: Array<{ answers: string[] }>; notes?: string[] }>(
  data: T,
  questions: Array<{ label: string; role?: string }>
): T {
  const fields = questions
    .map(q => ({ label: q.label.trim(), role: inferColumnRole(q as any) as string }))
    .filter(q => q.label);
  if (!fields.some(f => isCommentLabel(f.label))) fields.push({ label: COMMENT_LABEL, role: 'none' });
  const at = matchColumns(data.columns, fields);
  const lost = data.columns.filter((c, i) => c.filled > 0 && !at.includes(i)).map(c => `«${c.label}»`);
  return {
    ...data,
    columns: fields.map((f, i) => ({ ...f, filled: at[i] < 0 ? 0 : data.columns[at[i]].filled })),
    texts: data.texts.map(t => ({ ...t, answers: pickAnswers(t.answers, at) })),
    notes: lost.length === 0 ? data.notes : [
      ...(data.notes || []),
      `У файлі є ${lost.join(', ')}, але в «Питаннях» такого поля немає, тож учасники цього не побачать.`,
    ],
  };
}

// За які поля дають бали, якщо адмін нічого не міняв: за всі, крім коментаря.
export const defaultScore = (columns: AiTextColumn[]) => columns.map(c => !isCommentLabel(c.label));

export interface FieldsPlan {
  questions: AiField[];
  scoredFields: number[];
  columns: number[];   // яку колонку взяти для кожного поля
}

// Поля нового опису. columns — уже з переліку адмінки (toAdminFields). Поле, порожнє в
// усіх справах, одразу позначаємо порожнім, якщо адмін не зняв цього (ask[i] — питати людей).
export const planFields = (columns: AiTextColumn[], score: boolean[], ask: boolean[] = []): FieldsPlan => ({
  questions: columns.map((c, i) => ({
    label: c.label, role: c.role, ...(c.filled === 0 && canBeEmpty(c) && !ask[i] ? { empty: true } : {}),
  })),
  scoredFields: columns.map((_, i) => i).filter(i => score[i]),
  columns: columns.map((_, i) => i),
});

// Опис уже має поля. Без назви справи файл до нього не підходить; решта може бути порожня.
export const missingFields = (columns: AiTextColumn[], questions: AiField[]): string[] => {
  const at = matchColumns(columns, questions);
  return questions.filter((q, i) => at[i] < 0 && q.role === 'title').map(q => q.label);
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
