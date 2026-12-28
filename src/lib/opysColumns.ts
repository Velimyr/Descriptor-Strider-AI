// Колонки таблиці опису. В описах вони різні: інший порядок, зайві графи, графи без шапки.
// Тому де яка колонка — властивість опису: або з шапки, або її вказав адмін.
export type ColumnField = 'order_no' | 'case_no' | 'title' | 'year_range' | 'page_count' | 'notes' | 'skip';

export const COLUMN_FIELDS: Array<{ field: ColumnField; label: string }> = [
  { field: 'order_no', label: 'Порядковий номер' },
  { field: 'case_no', label: 'Додатковий номер' },
  { field: 'title', label: 'Назва справи' },
  { field: 'year_range', label: 'Дати' },
  { field: 'page_count', label: 'Кількість аркушів' },
  { field: 'notes', label: 'Примітки' },
  { field: 'skip', label: 'Не брати' },
];

// at — лівий край колонки, end — правий край таблиці. Відлік у частках ширини сторінки
// від місця, де починаються довгі рядки назв: скани зсунуті один відносно одного.
export interface SideColumns { cols: Array<{ field: ColumnField; at: number }>; end: number }

// Лівий і правий боки розвороту мають різні пропорції. Ключ '' — сторінка без розвороту.
export type ColumnLayout = Record<string, SideColumns>;

export const validSide = (s: any): s is SideColumns =>
  !!s && Array.isArray(s.cols) && s.cols.length > 0 && Number.isFinite(s.end) &&
  s.cols.every((c: any) => Number.isFinite(c?.at) && COLUMN_FIELDS.some(f => f.field === c.field)) &&
  s.cols.some((c: any) => c.field === 'title');

export const sorted = (s: SideColumns): SideColumns => ({ ...s, cols: [...s.cols].sort((a, b) => a.at - b.at) });

// Бік, якого адмін не вказував (наприклад, одна сторінка без розвороту), бере колонки сусіднього.
export const sideOf = (layout: ColumnLayout, side: string): SideColumns | null =>
  layout[side] || layout['права'] || layout['ліва'] || Object.values(layout)[0] || null;

export const layoutFields = (layout: ColumnLayout): Set<ColumnField> =>
  new Set(Object.values(layout).flatMap(s => s.cols.map(c => c.field)));

// ---------- Пам'ять браузера ----------

const KEY = 'opysColumns:';

export function savedLayout(code: string): ColumnLayout | undefined {
  try {
    const v = JSON.parse(localStorage.getItem(KEY + code) || 'null');
    return v && Object.keys(v).length > 0 && Object.values(v).every(validSide) ? v : undefined;
  } catch {
    return undefined;
  }
}

export function saveLayout(code: string, layout: ColumnLayout | null) {
  if (layout) localStorage.setItem(KEY + code, JSON.stringify(layout));
  else localStorage.removeItem(KEY + code);
}

export function savedCodes(): string[] {
  try {
    return Object.keys(localStorage).filter(k => k.startsWith(KEY)).map(k => k.slice(KEY.length))
      .sort((a, b) => a.localeCompare(b, 'uk', { numeric: true }));
  } catch {
    return [];
  }
}
