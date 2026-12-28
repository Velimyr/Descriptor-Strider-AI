// Реєстр описів: вивантаження, резервна копія і видалення з бази.
//
// Розпізнаний і вивантажений опис більше не потрібен у базі (ліміт Supabase Free —
// 500 МБ), тож адмін може його видалити. Стираються справи, версії й тексти;
// лишається сам факт, кількість справ і внесок людей (*_descriptions,
// *_description_users, *_activity_archive). Логіка — в SQL (*_description_purge).
import { db, T } from '../_telegram/storage.js';

const PREFIX = process.env.TABLE_PREFIX ?? 'bot_';
const RPC = {
  registry: `${PREFIX}description_registry`,
  markExported: `${PREFIX}description_mark_exported`,
  purge: `${PREFIX}description_purge`,
};

export interface DescriptionRegistryRow {
  id: number | null;      // null — старий опис, якого ще немає в реєстрі
  enabled: boolean;       // чи видають справи учасникам
  neededChecks: number;   // лише для ai_check
  texts: number;          // ШІ-текстів
  linked: number;         // скільки з них зв'язано зі справами
  doubtful: number;       // зв'язки, які варто звірити
  notCases: number;       // визнано «не справою»
  archive: string;
  fund: string;
  opys: string;
  mode: string;
  totalCases: number;
  liveCases: number;      // ще лежить у базі
  openCases: number;      // ще не завершені
  expectedCases: number | null;   // скільки має бути після заливки; null — не знаємо
  pendingPoints: number;  // завислі бали — зарахуються при видаленні
  createdAt: string;
  exportedAt: string | null;
  purgedAt: string | null;
}

export async function getDescriptionRegistry(): Promise<DescriptionRegistryRow[]> {
  const { data, error } = await db().rpc(RPC.registry);
  if (error) throw error;
  return ((data as any[]) || []).map(r => ({
    id: r.id === null || r.id === undefined ? null : Number(r.id),
    enabled: !!r.enabled,
    neededChecks: Number(r.needed_checks || 0),
    texts: Number(r.texts || 0),
    linked: Number(r.linked || 0),
    doubtful: Number(r.doubtful || 0),
    notCases: Number(r.not_cases || 0),
    archive: r.archive || '',
    fund: r.fund || '',
    opys: r.opys || '',
    mode: r.mode || '',
    totalCases: Number(r.total_cases || 0),
    liveCases: Number(r.live_cases || 0),
    openCases: Number(r.open_cases || 0),
    expectedCases: r.expected_cases ?? null,
    pendingPoints: Number(r.pending_points || 0),
    createdAt: r.created_at || '',
    exportedAt: r.exported_at || null,
    purgedAt: r.purged_at || null,
  }));
}

// Ключі «archive|fund|opys» повністю видалених описів — для позначки в «Огляді».
export async function getPurgedKeys(): Promise<Set<string>> {
  const { data, error } = await db()
    .from(T.descriptions)
    .select('archive, fund, opys')
    .not('purged_at', 'is', null);
  if (error) throw error;
  return new Set(((data as any[]) || []).map(r => `${r.archive}|${r.fund}|${r.opys}`));
}

export async function markDescriptionExported(archive: string, fund: string, opys: string): Promise<void> {
  const { error } = await db().rpc(RPC.markExported, { p_archive: archive, p_fund: fund, p_opys: opys });
  if (error) throw error;
}

// Порція сирих рядків опису для резервної копії. Курсор — case_id; розмір порції
// тримає відповідь далеко від ліміту Vercel 4,5 МБ. next=null — це остання порція.
const BACKUP_PAGE = 250;

export interface DescriptionBackupPage {
  cases: any[];
  confirmations: any[];
  submissions: any[];
  // Опис у режимі «ШІ-перевірка»: рядок реєстру, справи (разом із ШІ-текстом), дії.
  // texts — тексти, яким не знайшлося справи (лише в останній порції).
  ai?: { description: any; cases: any[]; checks: any[]; texts: any[] };
  next: string | null;
}

// PostgREST віддає щонайбільше ~1000 рядків за раз, а дій на порцію буває більше.
async function readAllByCases(table: string, ids: string[], orderBy: string[]): Promise<any[]> {
  const size = 1000;
  const out: any[] = [];
  for (let from = 0; ; from += size) {
    let q = db().from(table).select('*').in('case_id', ids);
    for (const col of orderBy) q = q.order(col, { ascending: true });
    const { data, error } = await q.range(from, from + size - 1);
    if (error) throw error;
    out.push(...(data || []));
    if ((data || []).length < size) return out;
  }
}

export async function getDescriptionBackupPage(
  archive: string,
  fund: string,
  opys: string,
  after: string
): Promise<DescriptionBackupPage> {
  const { data, error } = await db()
    .from(T.cases)
    .select('*')
    .eq('archive', archive)
    .eq('fund', fund)
    .eq('opys', opys)
    .gt('case_id', after)
    .order('case_id', { ascending: true })
    .limit(BACKUP_PAGE);
  if (error) throw error;
  const cases = (data as any[]) || [];
  if (cases.length === 0) return getAiBackupPage(archive, fund, opys, after);
  const ids = cases.map(c => String(c.case_id));
  const [confirmations, submissions] = await Promise.all([
    readAllByCases(T.caseConfirmations, ids, ['case_id', 'tg_id']),
    readAllByCases(T.submissions, ids, ['id']),
  ]);
  return {
    cases,
    confirmations,
    submissions,
    next: cases.length < BACKUP_PAGE ? null : ids[ids.length - 1],
  };
}

async function getAiBackupPage(archive: string, fund: string, opys: string, after: string): Promise<DescriptionBackupPage> {
  const empty: DescriptionBackupPage = { cases: [], confirmations: [], submissions: [], next: null };
  const { data: d, error } = await db()
    .from(T.descriptions)
    .select('*')
    .eq('archive', archive)
    .eq('fund', fund)
    .eq('opys', opys)
    .eq('mode', 'ai_check')
    .maybeSingle();
  if (error) throw error;
  if (!d) return empty;
  const { data, error: e2 } = await db()
    .from(T.aiCases)
    .select(`*, text:${T.aiTexts}(*)`)
    .eq('description_id', d.id)
    .gt('case_id', after)
    .order('case_id', { ascending: true })
    .limit(BACKUP_PAGE);
  if (e2) throw e2;
  const cases = (data as any[]) || [];
  const ids = cases.map(c => String(c.case_id));
  const checks = ids.length ? await readAllByCases(T.aiChecks, ids, ['case_id', 'tg_id']) : [];
  const last = cases.length < BACKUP_PAGE;
  // Незв'язані тексти: немає справи, що на них посилається.
  const texts: any[] = [];
  for (let from = 0; last; from += 1000) {
    const { data: t, error: e3 } = await db()
      .from(T.aiTexts)
      .select(`*, c:${T.aiCases}(case_id)`)
      .eq('description_id', d.id)
      .is('c', null)
      .order('id', { ascending: true })
      .range(from, from + 999);
    if (e3) throw e3;
    texts.push(...(t || []));
    if ((t || []).length < 1000) break;
  }
  return { ...empty, ai: { description: d, cases, checks, texts }, next: last ? null : ids[ids.length - 1] };
}

export interface PurgeResult {
  ok: boolean;
  error?: 'not_exported' | 'not_done';
  deleted: number;
  remaining: number;
  credited: number;
}

// Видаляє одну порцію; викликати, доки remaining > 0.
export async function purgeDescriptionBatch(archive: string, fund: string, opys: string): Promise<PurgeResult> {
  const { data, error } = await db().rpc(RPC.purge, {
    p_archive: archive,
    p_fund: fund,
    p_opys: opys,
    p_limit: 300,
  });
  if (error) throw error;
  const r = (data as any) || {};
  return {
    ok: !!r.ok,
    error: r.error || undefined,
    deleted: Number(r.deleted || 0),
    remaining: Number(r.remaining || 0),
    credited: Number(r.credited || 0),
  };
}
