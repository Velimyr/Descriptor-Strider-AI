// Нарізка за зонами ШІ: файл ШІ-текстів накладається на PDF, і кожна зона несе свій
// текст. Текст справи — це тексти її зон, тож з'єднання, поділ, зміна порядку й
// видалення зон діють і на нього самі собою. Чистий модуль без React і мережі.
import type { AiFileText, AiTextColumn, AiTextFile } from './aiTextFile';
import { linkTexts, readingOrder, sourceKey } from './aiLinking';
import { mergeAnswers } from './mergeAnswers';
import { tidyBoxes } from './sliceDetection';

export interface ZoneText {
  id: number;
  page: number | null;
  box: [number, number, number, number] | null;   // [x, y, w, h], частки 0..1
  answers: string[];                               // за порядком columns
  group?: number;                                  // шматки однієї справи — див. AiFileText
  skip?: boolean;
  warn?: string;
  tight?: boolean;
}

export interface AiLayer {
  fileName: string;
  columns: AiTextColumn[];
  score: boolean[];   // які дають бали
  ask?: boolean[];    // про які питати, навіть якщо в описі їх ніде немає
  texts: ZoneText[];
  notes?: string[];   // підсумок файлу: пропущені номери, відкинуті записи
}

export interface Zone {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  groupId: string;
  ai?: number[];       // id текстів цієї зони
  aiDoubt?: boolean;   // текст ліг на зону неточно — треба звірити
}

export type ZonePages<Z extends Zone> = Record<number, Z[]>;

// Тексти того PDF, який відкрито. Один файл у проєкті — беремо його, хоч би як він
// називався; кілька — лише той, чия назва збіглася.
// «f.0442op.0369.pdf» і «ЦДІАК фонд 442 опис 369.pdf» — той самий опис.
export function fundOpys(name: string): string | null {
  const m = /(?:фонд|ф|fond|f)[\s._-]*0*(\d+\p{L}?)[\s._,-]*(?:опис[ьу]?|оп|opys|op)[\s._-]*0*(\d+\p{L}?)(?!\p{L}|\d)/iu.exec(sourceKey(name));
  return m ? `${m[1]}-${m[2]}` : null;
}

export function textsForPdf(file: AiTextFile, pdfName: string): { texts: AiFileText[]; sameName: boolean; sources: string[] } {
  const sources = [...new Set(file.texts.map(t => sourceKey(t.source)))];
  const key = sourceKey(pdfName);
  const code = fundOpys(pdfName);
  const sameName = sources.includes(key) || (code !== null && file.texts.some(t => fundOpys(t.source) === code));
  const texts = sources.length === 1 ? file.texts : file.texts.filter(t => sourceKey(t.source) === key);
  return { texts, sameName, sources };
}

const zonesOf = <Z extends Zone>(pages: ZonePages<Z>): Z[] => (Object.values(pages) as Z[][]).flat();

export const usedTextIds = (pages: ZonePages<Zone>): Set<number> => new Set(zonesOf(pages).flatMap(z => z.ai || []));

// Зони з координат ШІ. Поля й вирівнювання ширини — як в авторозпізнаванні зон.
export function zonesFromTexts(texts: ZoneText[], newId: () => string): ZonePages<Zone> {
  type Raw = { ai: number[]; x: number; y: number; w: number; h: number; group?: number; aiDoubt?: boolean };
  const byPage: Record<number, { tight: Raw[]; loose: Raw[] }> = {};
  for (const t of texts) {
    if (t.page === null || !t.box) continue;
    const [x, y, w, h] = t.box;
    const z: Raw = { ai: [t.id], x, y, w, h, group: t.group, ...(t.warn ? { aiDoubt: true } : {}) };
    (byPage[t.page] ||= { tight: [], loose: [] })[t.tight ? 'tight' : 'loose'].push(z);
  }
  const groupIds = new Map<number, string>();
  const out: ZonePages<Zone> = {};
  for (const [page, { tight, loose }] of Object.entries(byPage)) {
    out[+page] = [...tight, ...(loose.length ? tidyBoxes(loose) : [])]
      .sort((a, b) => readingOrder({ page: 1, ...a }) - readingOrder({ page: 1, ...b }))
      .map(({ group, ...b }) => {
        const id = newId();
        if (group === undefined) return { ...b, id, groupId: id };
        if (!groupIds.has(group)) groupIds.set(group, id);
        return { ...b, id, groupId: groupIds.get(group)! };
      });
  }
  return out;
}

// Віддати вільні тексти зонам без тексту — лише за координатами: порядок на сторінці
// тут нічого не доводить, бо вільним текст стає і тоді, коли його зону викинули.
// only — тільки ці зони (щойно намальовані); без нього — усі.
export function attachFree<Z extends Zone>(pages: ZonePages<Z>, texts: ZoneText[], only?: ReadonlySet<string>): ZonePages<Z> {
  const used = usedTextIds(pages);
  const free = texts.filter(t => t.box && t.page !== null && !used.has(t.id));
  const bare = (Object.entries(pages) as [string, Z[]][]).flatMap(([p, list]) =>
    list
      .filter(z => !z.ai?.length && (!only || only.has(z.id)))
      .map(z => ({ id: z.id, source: '', parts: [{ page: +p, x: z.x, y: z.y, w: z.w, h: z.h }] }))
  );
  if (free.length === 0 || bare.length === 0) return pages;
  const found = new Map(
    linkTexts(bare, free.map((t, i) => ({ id: t.id, source: '', page: t.page, box: t.box, ord: i })))
      .pairs.filter(p => p.kind !== 'order')
      .map(p => [p.caseId, p])
  );
  if (found.size === 0) return pages;
  const warned = new Map(free.map(t => [t.id, t.warn]));
  const out: ZonePages<Z> = {};
  for (const [p, list] of Object.entries(pages) as [string, Z[]][]) {
    out[+p] = list.map(z => {
      const hit = found.get(z.id);
      return hit ? { ...z, ai: [hit.textId], aiDoubt: hit.kind === 'weak' || !!warned.get(hit.textId) } : z;
    });
  }
  return out;
}

export interface CaseText {
  ids: number[];
  answers: string[];
  box: ZoneText['box'];   // зона, з якої починається текст
  page: number | null;
  doubt: boolean;
  warn: string;          // чому варто звірити; порожньо — текст ліг неточно
}

// Індекс текстів — один на шар: екран питає текст кожної справи на кожен рух миші.
const indexes = new WeakMap<AiLayer, Map<number, ZoneText>>();
function indexOf(layer: AiLayer): Map<number, ZoneText> {
  let m = indexes.get(layer);
  if (!m) indexes.set(layer, (m = new Map(layer.texts.map(t => [t.id, t]))));
  return m;
}

// Текст справи з її зон у порядку склеювання. null — ШІ для неї нічого не прочитав.
export function caseText(layer: AiLayer, parts: Array<{ page: number; zone: Zone }>): CaseText | null {
  const byId = indexOf(layer);
  const ids = [...new Set(parts.flatMap(p => p.zone.ai || []))].filter(id => byId.has(id));
  const answers = mergeAnswers(layer.columns.map(c => c.role), ids.map(id => byId.get(id)!.answers));
  if (!answers.some(Boolean)) return null;
  const from = parts.find(p => p.zone.ai?.length)!;
  return {
    ids,
    answers,
    page: from.page,
    box: [from.zone.x, from.zone.y, from.zone.w, from.zone.h],
    doubt: parts.some(p => p.zone.aiDoubt && p.zone.ai?.length),
    warn: ids.map(id => byId.get(id)!.warn).filter(Boolean).join('; '),
  };
}

const mapGroup = <Z extends Zone>(pages: ZonePages<Z>, groupId: string, fn: (z: Z, first: boolean) => Z, firstId: string) => {
  const out: ZonePages<Z> = {};
  for (const [p, list] of Object.entries(pages) as [string, Z[]][]) {
    out[+p] = list.map(z => (z.groupId === groupId ? fn(z, z.id === firstId) : z));
  }
  return out;
};

// Дописати текст до справи; replace — замість того, що було.
export const giveText = <Z extends Zone>(pages: ZonePages<Z>, groupId: string, firstId: string, textId: number | null, replace: boolean) =>
  mapGroup(pages, groupId, (z, first) => {
    const keep = replace ? [] : z.ai || [];
    return { ...z, ai: first && textId !== null ? [...keep, textId] : keep, aiDoubt: replace ? false : z.aiDoubt };
  }, firstId);

// Адмін звірив: текст від цієї справи.
export const confirmText = <Z extends Zone>(pages: ZonePages<Z>, groupId: string) =>
  mapGroup(pages, groupId, z => ({ ...z, aiDoubt: false }), '');
