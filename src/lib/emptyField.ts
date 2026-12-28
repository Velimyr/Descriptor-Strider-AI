// Порожнє поле — свідомий вибір людини, а не пропуск. «На картинці тут нічого немає»
// зберігаємо в самому полі знаком EMPTY_MARK: бали рахують лише літери й цифри, тож
// для них це той самий порожній текст. Ті самі правила перевіряє SQL (ai_blank).
export const EMPTY_MARK = '∅';

// empty — адмін знає, що це поле порожнє в усьому описі: у кожній справі воно вже позначене.
export interface FieldInfo { label: string; role?: string; empty?: boolean }

const isComment = (f: FieldInfo) => /коментар/i.test(f.label);
// Порядковий номер і назва є в кожній справі, тож порожніми бути не можуть.
const isRequired = (f: FieldInfo) => f.role === 'order_no' || f.role === 'title';

export const isMarkedEmpty = (value: string) => value.trim() === EMPTY_MARK;
export const canBeEmpty = (f: FieldInfo) => !isRequired(f) && !isComment(f);

// Значення без позначки — для показу, пошуку й експорту.
export const unmark = (value: string) => (isMarkedEmpty(value) ? '' : value);

// Відповідь із позначкою, яку для цього поля поставив адмін.
export const withDefault = (f: FieldInfo, value: string) =>
  f.empty && canBeEmpty(f) && !value.trim() ? EMPTY_MARK : value;

// Поле не заповнене й не позначене порожнім. Коментар необов'язковий.
export function isBlank(f: FieldInfo, value: string): boolean {
  if (isComment(f)) return false;
  return isRequired(f) ? !/[\p{L}\p{N}]/u.test(value) : !value.trim();
}

// Без номера й назви справу не зберегти; '' — усе є. Вміщається у відповідь на натискання (200 символів).
export function requiredMessage(fields: FieldInfo[], answers: string[]): string {
  const names = fields.filter((f, i) => isRequired(f) && isBlank(f, answers[i] ?? '')).map(f => f.label).join(', ');
  return names && `Не заповнено: ${names.length > 130 ? `${names.slice(0, 129)}…` : names}. Впишіть текст: порожнім це лишити не можна.`;
}

// Решту незаповнених полів перед збереженням перепитуємо; '' — питати нема про що.
export function emptyQuestion(fields: FieldInfo[], answers: string[]): string {
  const names = fields.filter((f, i) => canBeEmpty(f) && isBlank(f, answers[i] ?? '')).map(f => f.label);
  return names.length === 0 ? ''
    : `Не заповнено: ${names.join(', ')}. На картинці там справді нічого немає?`;
}

// Відповідь «так, порожні»: позначка в кожному незаповненому полі.
export const markBlanks = (fields: FieldInfo[], answers: string[]): string[] =>
  fields.map((f, i) => (canBeEmpty(f) && isBlank(f, answers[i] ?? '') ? EMPTY_MARK : answers[i] ?? ''));
