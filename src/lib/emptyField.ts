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

export const blankFields = <F extends FieldInfo>(fields: F[], answers: string[]): F[] =>
  fields.filter((f, i) => isBlank(f, answers[i] ?? ''));

// Чому справу не можна зберегти; '' — можна. Вміщається у відповідь на натискання (200 символів).
export function blankMessage(fields: FieldInfo[], answers: string[]): string {
  const blank = blankFields(fields, answers);
  if (blank.length === 0) return '';
  const tail = blank.every(isRequired) ? 'Впишіть текст: порожнім це лишити не можна.'
    : 'Впишіть текст або позначте «Поле порожнє».';
  let names = blank.map(f => f.label).join(', ');
  const room = 200 - tail.length - 'Не заповнено: . '.length;
  if (names.length > room) names = `${names.slice(0, room - 1)}…`;
  return `Не заповнено: ${names}. ${tail}`;
}
