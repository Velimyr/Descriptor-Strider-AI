// Режим «ШІ-перевірка»: заливка нарізаних справ, ШІ-тексти, зв'язки між ними,
// увімкнення описів і читання результату. Правила й атомарність — у SQL
// (розділ «ШІ-ПЕРЕВІРКА» у supabase/schema.sql); тут лише виклики й формат.
import { db, getDisplayNamesMap, T } from '../_telegram/storage.js';
import type { Strike } from './villains.js';
import { unmark, withDefault } from '../../src/lib/emptyField.js';

const PREFIX = process.env.TABLE_PREFIX ?? 'bot_';

export type DescriptionMode = 'ai_check' | 'parallel' | 'collaborative';
export interface DescKey { archive: string; fund: string; opys: string }

interface RpcResult { ok: boolean; error?: string | null; [k: string]: any }

async function rpc(name: string, args: Record<string, any>): Promise<RpcResult> {
  const { data, error } = await db().rpc(`${PREFIX}${name}`, args);
  if (error) throw error;
  return (data as RpcResult) || { ok: false, error: 'empty' };
}

const byKey = (d: DescKey) => ({ p_archive: d.archive, p_fund: d.fund, p_opys: d.opys });

// Готує опис до заливки: новий опис лишається прихованим, доки адмін його не ввімкне.
export const prepareDescription = (d: DescKey, mode: DescriptionMode, neededChecks: number | null) =>
  rpc('description_prepare', { ...byKey(d), p_mode: mode, p_needed: neededChecks });

export const toggleDescription = (d: DescKey, on: boolean) =>
  rpc('description_toggle', { ...byKey(d), p_on: on });

// Скільки справ має бути в описі після заливки; null — вважати повним, як є.
export const expectCases = (id: number, expected: number | null) =>
  rpc('description_expect', { p_id: id, p_expected: expected });

// Текст, який адмін залив разом зі справою (нарізка за зонами ШІ).
export interface AiCaseText { answers: string[]; page: number | null; box: number[] | null; link: 'manual' | 'weak' }

export async function addAiCase(d: DescKey, c: {
  caseId: string; tgFileId: string; tgChatId: string; tgMessageId: string;
  sourcePdf: string; page: string; bbox: string; ord: number; text: AiCaseText | null;
}): Promise<void> {
  const { error } = await db().rpc(`${PREFIX}ai_case_add`, {
    ...byKey(d),
    p_case: {
      case_id: c.caseId, tg_file_id: c.tgFileId, tg_chat_id: c.tgChatId, tg_message_id: c.tgMessageId,
      source_pdf: c.sourcePdf, page: c.page, bbox: c.bbox, ord: c.ord, text: c.text,
    },
  });
  if (error) throw error;
}

export interface AiQuestion { label: string; role: string; empty?: boolean }

export const saveAiSettings = (
  id: number,
  s: { neededChecks?: number | null; questions?: AiQuestion[] | null; scoredFields?: number[] | null }
) =>
  rpc('ai_settings', {
    p_id: id,
    p_needed: s.neededChecks ?? null,
    p_questions: s.questions ?? null,
    p_scored: s.scoredFields ?? null,
  });

// Поля, порожні в усьому описі. Можна міняти й тоді, коли справи вже перевіряють.
export const saveAiEmptyFields = (id: number, fields: number[]) =>
  rpc('ai_empty_fields', { p_id: id, p_fields: fields });

export const clearAiTexts = (id: number) => rpc('ai_texts_clear', { p_id: id });

export const saveAiLinks = (
  id: number,
  pairs: Array<{ c: string; t: number | null; k: string }>,
  reset: boolean
) => rpc('ai_links_save', { p_id: id, p_pairs: pairs, p_reset: reset });

export interface AiTextInput {
  source: string;
  page: number | null;
  box: number[] | null;
  ord: number;
  answers: string[];
}

export async function insertAiTexts(id: number, texts: AiTextInput[]): Promise<number> {
  const { data, error } = await db()
    .from(T.descriptions)
    .select('id')
    .eq('id', id)
    .eq('mode', 'ai_check')
    .is('purged_at', null)
    .maybeSingle();
  if (error) throw error;
  if (!data) throw new Error('Опис для ШІ-перевірки не знайдено');
  const { error: e2 } = await db().from(T.aiTexts).insert(
    texts.map(t => ({
      description_id: id,
      source_pdf: t.source,
      page: t.page,
      box: t.box,
      ord: t.ord,
      answers: t.answers,
    }))
  );
  if (e2) throw e2;
  return texts.length;
}

// Частини справи → [сторінка, x, y, w, h] (4 знаки): решта полів bbox екрану не потрібна.
export function bboxParts(raw: unknown): number[][] {
  try {
    const j = typeof raw === 'string' ? JSON.parse(raw) : raw;
    const parts = Array.isArray((j as any)?.parts) ? (j as any).parts : [];
    const r4 = (v: any) => Math.round(Number(v) * 10000) / 10000;
    return parts
      .map((p: any) => [Number(p?.page), r4(p?.x), r4(p?.y), r4(p?.w), r4(p?.h)])
      .filter((p: number[]) => p.every(Number.isFinite));
  } catch {
    return [];
  }
}

// PostgREST віддає щонайбільше ~1000 рядків за раз.
const PAGE = 1000;
async function readAll(table: string, cols: string, id: number, order: string[]): Promise<any[]> {
  const out: any[] = [];
  for (let from = 0; ; from += PAGE) {
    let q = db().from(table).select(cols).eq('description_id', id);
    for (const o of order) q = q.order(o, { ascending: true });
    const { data, error } = await q.range(from, from + PAGE - 1);
    if (error) throw error;
    out.push(...((data as any[]) || []));
    if ((data || []).length < PAGE) return out;
  }
}

export async function findDescription(d: DescKey): Promise<any | null> {
  const { data, error } = await db()
    .from(T.descriptions)
    .select('*')
    .eq('archive', d.archive)
    .eq('fund', d.fund)
    .eq('opys', d.opys)
    .maybeSingle();
  if (error) throw error;
  return data || null;
}

// Опис із усіма справами (без ШІ-текстів — їх екран тягне порціями, бо вони важкі).
export async function getAiDescription(id: number) {
  const { data: d, error } = await db().from(T.descriptions).select('*').eq('id', id).maybeSingle();
  if (error) throw error;
  if (!d) return null;
  const cases = await readAll(
    T.aiCases,
    'case_id, source_pdf, page, bbox, text_id, link_kind, is_case, status, checks_count',
    id,
    ['ord', 'case_id']
  );
  return {
    id: Number(d.id),
    archive: d.archive,
    fund: d.fund,
    opys: d.opys,
    enabled: !!d.enabled,
    neededChecks: Number(d.needed_checks),
    questions: (Array.isArray(d.questions) ? d.questions : []) as AiQuestion[],
    scoredFields: (d.scored_fields || []) as number[],
    cases: cases.map(c => ({
      id: c.case_id as string,
      source: c.source_pdf as string,
      page: c.page as string,
      parts: bboxParts(c.bbox),
      textId: c.text_id === null ? null : Number(c.text_id),
      link: c.link_kind as string,
      isCase: !!c.is_case,
      done: c.status === 'done',
      started: Number(c.checks_count) > 0,
    })),
  };
}

export async function getAiTextsPage(id: number, after: number) {
  const { data, error } = await db()
    .from(T.aiTexts)
    .select('id, source_pdf, page, box, ord, answers')
    .eq('description_id', id)
    .gt('id', after)
    .order('id', { ascending: true })
    .limit(PAGE);
  if (error) throw error;
  const rows = (data as any[]) || [];
  return {
    texts: rows.map(t => ({
      id: Number(t.id),
      source: t.source_pdf as string,
      page: t.page === null ? null : Number(t.page),
      box: (t.box as number[] | null) ?? null,
      ord: Number(t.ord),
      answers: (Array.isArray(t.answers) ? t.answers : []) as string[],
    })),
    next: rows.length < PAGE ? null : Number(rows[rows.length - 1].id),
  };
}

// Результат опису для експорту — у форматі submissions, як у старих режимів.
// Лише перевірені справи; «не справи» в експорт не йдуть (тільки їхня кількість).
export async function getAiSubmissions(d: any) {
  const rows = await readAll(
    T.aiCases,
    `case_id, source_pdf, page, bbox, answers, is_case, status, done_at, created_at,
     text:${T.aiTexts}(answers), checks:${T.aiChecks}(tg_id, kind, at, seq)`,
    Number(d.id),
    ['ord', 'case_id']
  );
  const done = rows.filter(r => r.status === 'done');
  const good = done.filter(r => r.is_case);
  const checksOf = (r: any) =>
    ((r.checks as any[]) || []).filter(k => k.kind !== 'skip').sort((a, b) => a.seq - b.seq);
  const ids = [...new Set(good.flatMap(r => checksOf(r).map(k => String(k.tg_id))))];
  const names = await getDisplayNamesMap(ids);
  const questions: AiQuestion[] = Array.isArray(d.questions) ? d.questions : [];
  return {
    questions,
    notCases: done.length - good.length,
    unfinished: rows.length - done.length,
    submissions: good.map(r => {
      const checks = checksOf(r);
      const author = [...checks].reverse().find(k => k.kind === 'edit')?.tg_id || '';
      const answers: any[] = r.answers ?? r.text?.answers ?? [];
      return {
        case_id: r.case_id,
        tg_id: author,
        display_name: author ? names[author] || '' : 'ШІ',
        submitted_at: r.done_at || r.created_at,
        answers: questions.map((_, i) => unmark(String(answers[i] ?? ''))),
        source_link: '',
        archive: d.archive,
        fund: d.fund,
        opys: d.opys,
        sprava: '',
        source_pdf: r.source_pdf || '',
        page: r.page || '',
        is_collab: true,
        bbox_parts: bboxParts(r.bbox).map(p => p.slice(0, 4)),
        confirmations_count: checks.length,
        case_status: 'done',
        confirmations: checks.map(k => ({
          tg_id: k.tg_id,
          display_name: names[k.tg_id] || '',
          kind: k.kind,
          at: k.at,
        })),
      };
    }),
  };
}

// ---------- Перевірка справ учасниками ----------

// Справа в тому вигляді, в якому її показуємо (SQL ai_case_json / ai_next). Цей же
// об'єкт лежить у answers_json сесії бота, доки людина править текст.
export interface AiCase {
  case_id: string;
  version: number;
  tg_file_id: string;
  source_pdf: string;
  page: string;
  answers: string[];
  has_ai_text: boolean;
  description_id: number;
  archive: string;
  fund: string;
  opys: string;
  questions: AiQuestion[];
  first?: boolean;     // перша ШІ-справа людини — спершу пояснюємо правила
  edited?: boolean;    // є незбережені виправлення
  orig?: string[];     // текст до виправлень
  card?: number;       // id повідомлення з карткою, з якої почали правити
}

export type AiAction = 'ok' | 'edit' | 'no_case' | 'skip';

export interface AiSubmitResult {
  result: 'accepted' | 'duplicate' | 'closed' | 'stale' | 'empty' | 'blank' | 'gone';
  kind: AiAction;
  case_closed: boolean;
  final: AiCase | null;
  crossed: string[];
  description_closed: (DescKey & { id: number; total: number }) | null;
  strike: Strike | null;
  next: AiCase | null;
}

// Відповіді вирівнюємо по полях: у базі масив може бути коротшим.
export function alignCase(c: AiCase | null): AiCase | null {
  if (!c) return null;
  const questions = Array.isArray(c.questions) ? c.questions : [];
  return { ...c, questions, answers: questions.map((q, i) => withDefault(q, String(c.answers?.[i] ?? ''))) };
}

export async function nextAiCase(tgId: string, source = 'bot'): Promise<AiCase | null> {
  const { data, error } = await db().rpc(`${PREFIX}ai_next`, { p_tg_id: tgId, p_source: source });
  if (error) throw error;
  return alignCase(data as AiCase | null);
}

// Один запит на дію: приймає відповідь, рахує бали, якщо справу закрито, і видає наступну.
export async function submitAiCase(a: {
  caseId: string; tgId: string; kind: AiAction; version: number;
  answers?: string[]; next: boolean; source?: string;
}): Promise<AiSubmitResult> {
  const { data, error } = await db().rpc(`${PREFIX}ai_submit`, {
    p_case_id: a.caseId,
    p_tg_id: a.tgId,
    p_kind: a.kind,
    p_answers: a.answers ?? null,
    p_version: a.version,
    p_source: a.source ?? 'bot',
    p_next: a.next,
  });
  if (error) throw error;
  const r = data as AiSubmitResult;
  return { ...r, crossed: r.crossed || [], final: alignCase(r.final), next: alignCase(r.next) };
}

export async function getAiCaseInfo(caseId: string): Promise<AiCase | null> {
  const { data, error } = await db().rpc(`${PREFIX}ai_case_json`, { p_case_id: caseId });
  if (error) throw error;
  return alignCase(data as AiCase | null);
}

export interface AiMy {
  pending_cases: number;
  pending_points: number;
  recent: Array<DescKey & {
    kind: AiAction; points: number; is_case: boolean;
    damage: number | null;   // лише якщо бонуси змінили шкоду
    questions: AiQuestion[]; final: string[]; mine: string[];
  }>;
}

export async function getAiMy(tgId: string): Promise<AiMy> {
  const { data, error } = await db().rpc(`${PREFIX}ai_my`, { p_tg_id: tgId });
  if (error) throw error;
  return data as AiMy;
}

// Чи є зараз увімкнені незавершені ШІ-описи. Кеш у пам'яті, щоб розсилка старих
// справ не робила марного запиту на кожну людину; новий опис підхопиться за 2 хв.
let openCache: { value: boolean; until: number } | null = null;
export async function hasOpenAiDescriptions(): Promise<boolean> {
  if (openCache && openCache.until > Date.now()) return openCache.value;
  const { data, error } = await db()
    .from(T.descriptions)
    .select('id')
    .eq('mode', 'ai_check')
    .eq('enabled', true)
    .is('closed_at', null)
    .is('purged_at', null)
    .limit(1);
  if (error) throw error;
  openCache = { value: (data || []).length > 0, until: Date.now() + 2 * 60_000 };
  return openCache.value;
}
