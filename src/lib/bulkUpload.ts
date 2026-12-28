// Заливка кількох описів: пари «PDF + файл ШІ» і що з кожним описом можна робити.
// Чистий модуль без React і мережі.
import type { AiTextFile } from './aiTextFile';
import { fundOpys, zonesFromTexts, type AiLayer, type Zone, type ZonePages } from './aiZones';
import { readingOrder } from './aiLinking';

export interface BulkKey { archive: string; fund: string; opys: string }

// «ЦДІАК фонд 442 опис 369.pdf» → ЦДІАК / 442 / 369
export function keyFromName(name: string): BulkKey | null {
  const code = fundOpys(name);
  if (!code) return null;
  const [fund, opys] = code.split('-');
  const archive = /^\s*(\p{Lu}{3,})(?=[\s_])/u.exec(name.split(/[\\/]/).pop() || '')?.[1] || '';
  return { archive, fund, opys };
}

export interface BulkCase { gid: string; items: Array<{ page: number; box: Zone }>; ord: number }

// id зони — з її місця на сторінці, а не випадковий: після обриву той самий файл дає ті
// самі id, і видно, які справи вже залито.
export function bulkCases(layer: AiLayer): BulkCase[] {
  let n = 0;
  const pages: ZonePages<Zone> = zonesFromTexts(layer.texts.filter(t => !t.skip), () => `tmp${n++}`);
  const all = Object.entries(pages).flatMap(([p, list]) => (list as Zone[]).map(z => ({ page: +p, z })));
  const stable = new Map(all.map(({ page, z }) => [z.id, `ai-${page}-${[z.x, z.y, z.w, z.h].map(v => Math.round(v * 10000)).join('-')}`]));
  const groups = new Map<string, BulkCase['items']>();
  for (const { page, z } of all) {
    const gid = stable.get(z.groupId)!;
    groups.set(gid, [...(groups.get(gid) || []), { page, box: { ...z, id: stable.get(z.id)!, groupId: gid } }]);
  }
  return [...groups].map(([gid, items]) => {
    items.sort((a, b) => a.page - b.page || readingOrder({ page: 1, ...a.box }) - readingOrder({ page: 1, ...b.box }));
    return { gid, items, ord: readingOrder({ page: items[0].page, ...items[0].box }) };
  }).sort((a, b) => a.ord - b.ord);
}

export const layerOf = (fileName: string, data: AiTextFile, show: boolean[], score: boolean[]): AiLayer => ({
  fileName,
  columns: data.columns,
  show,
  score,
  texts: data.texts.map((t, i) => ({
    id: i + 1, page: t.page, box: t.box, answers: t.answers, group: t.group, skip: t.skip, warn: t.warn, tight: t.tight,
  })),
  notes: data.notes,
});

export interface InBase extends BulkKey { mode: string; totalCases: number; purgedAt: string | null }

// Що вже є в базі. block — заливати не можна, і чому.
export function baseState(key: BulkKey, rows: InBase[]): { block?: string; resume?: boolean } {
  const low = (s: string) => s.trim().toLowerCase();
  const same = rows.filter(r => low(r.fund) === low(key.fund) && low(r.opys) === low(key.opys));
  const own = same.find(r => r.archive.trim() === key.archive.trim());
  const other = same.find(r => r !== own && r.totalCases > 0);
  if (own?.purgedAt) return { block: 'уже розпізнано й видалено з бази' };
  if (own && own.totalCases > 0) {
    return own.mode === 'ai_check' ? { resume: true } : { block: `уже в боті в старому режимі, справ: ${own.totalCases}` };
  }
  if (other) return { block: `уже є в базі під архівом «${other.archive}»` };
  return {};
}

// Які справи ще треба залити. null — у базі є справи, яких немає в цьому файлі
// (опис нарізали вручну або іншою версією файлу): дозаливка дала б дублікати.
export function remaining(cases: BulkCase[], inBase: { total: number; groupIds: string[] }): BulkCase[] | null {
  const mine = new Set(cases.map(c => c.gid));
  if (inBase.total !== inBase.groupIds.length || inBase.groupIds.some(g => !mine.has(g))) return null;
  const have = new Set(inBase.groupIds);
  return cases.filter(c => !have.has(c.gid));
}
