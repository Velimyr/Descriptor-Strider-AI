// «Управління завантаженими описами»: що з описів бачать учасники, завантаження ШІ-текстів і
// звірка, чи кожен текст потрапив до своєї справи.
//
// Зв'язки рахує браузер (src/lib/aiLinking.ts), база лише зберігає. Справу, яку вже
// хтось перевіряє, перев'язати не можна: від її тексту рахуються бали.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowLeft, Link2, RefreshCw, Trash2, Upload } from 'lucide-react';
import {
  AiCaseRow,
  AiDescription,
  AiTextRow,
  DescriptionRegistryRow,
  tgApi,
} from '../../services/telegramApi';
import { LinkPart, linkTexts } from '../../lib/aiLinking';
import { savedLayout } from '../../lib/opysColumns';
import { AiTextFile, defaultScore, matchColumns, missingFields, NEED_COLUMNS, onePerCase, parseAiTextFile, pickAnswers, planFields, toAdminFields } from '../../lib/aiTextFile';
import { canBeEmpty } from '../../lib/emptyField';
import { AiFieldsTable } from './AiFieldsTable';

const MODE_LABEL: Record<string, string> = {
  ai_check: 'ШІ-перевірка',
  collaborative: 'Колективний',
  parallel: 'Паралельний',
};

const nameOf = (d: { archive: string; fund: string; opys: string }) => `${d.archive} ${d.fund}-${d.opys}`;
const keyOf = (d: { archive: string; fund: string; opys: string }) => `${d.archive}|${d.fund}|${d.opys}`;

// Блокує кнопки на час дії й показує помилку.
function useRunner() {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setMsg('');
    try {
      await fn();
    } catch (e: any) {
      setMsg('❌ ' + (e?.message || e));
    } finally {
      setBusy(false);
    }
  };
  return { busy, msg, setMsg, run };
}

// ==================== СПИСОК ОПИСІВ ====================

export const AiDescriptionsView: React.FC = () => {
  const [rows, setRows] = useState<DescriptionRegistryRow[] | null>(null);
  const [showAll, setShowAll] = useState(false);
  const [openId, setOpenId] = useState<number | null>(null);
  const { busy, msg, setMsg, run } = useRunner();

  const load = async () => setRows((await tgApi.descriptionRegistry()).descriptions.filter(d => d.liveCases > 0 || (d.id && !d.purgedAt)));

  useEffect(() => {
    run(load);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const toggle = (d: DescriptionRegistryRow) =>
    run(async () => {
      const on = !d.enabled;
      const notes: string[] = [];
      if (on && d.mode === 'ai_check') {
        if (d.liveCases !== d.texts) notes.push(`• Кількість не збігається: справ ${d.liveCases}, ШІ-текстів ${d.texts}.`);
        if (d.linked < d.liveCases) notes.push(`• Без тексту справ: ${d.liveCases - d.linked}. Учасники вводитимуть їх самі.`);
        if (d.doubtful > 0) notes.push(`• Незвірених зв'язків: ${d.doubtful}. Там може бути текст від іншої справи.`);
      }
      const ok = window.confirm(
        on
          ? `Увімкнути ${nameOf(d)}? Учасники почнуть отримувати його справи.` + (notes.length ? `\n\nЗверніть увагу:\n${notes.join('\n')}` : '')
          : `Вимкнути ${nameOf(d)}? Нові справи з нього не видаватимуться. Уже зроблене збережеться.`
      );
      if (!ok) return;
      await tgApi.toggleDescription({ archive: d.archive, fund: d.fund, opys: d.opys }, on);
      await load();
      setMsg(on ? `✅ ${nameOf(d)} увімкнено.` : `✅ ${nameOf(d)} вимкнено.`);
    });

  const acceptAsIs = (d: DescriptionRegistryRow) =>
    run(async () => {
      const ok = window.confirm(
        `${nameOf(d)}: у базі ${d.liveCases} із ${d.expectedCases} справ.\n\n` +
          'Краще долити решту: «Підготовка справ» → ті самі файли. Залиті справи не повторяться.\n\n' +
          'Усе одно вважати опис повним? Справ, яких бракує, учасники не побачать.'
      );
      if (!ok) return;
      await tgApi.expectCases(d.id!, null);
      await load();
      setMsg(`✅ ${nameOf(d)} вважаємо повним: ${d.liveCases} справ.`);
    });

  if (openId !== null) {
    return (
      <AiDescriptionDetail
        id={openId}
        onBack={() => {
          setOpenId(null);
          run(load);
        }}
      />
    );
  }

  const list = (rows || []).filter(d => showAll || d.openCases > 0 || !d.enabled);
  return (
    <div className="space-y-3 max-w-5xl">
      <div className="flex flex-wrap items-center gap-3">
        <button
          onClick={() => run(load)}
          disabled={busy}
          className="px-3 py-1.5 bg-slate-200 rounded text-sm flex items-center gap-1 disabled:opacity-50"
        >
          <RefreshCw size={14} /> {busy ? 'Завантаження…' : 'Оновити'}
        </button>
        <label className="text-sm flex items-center gap-1.5">
          <input type="checkbox" checked={showAll} onChange={e => setShowAll(e.target.checked)} />
          Показати й завершені
        </label>
        <span className="text-xs text-slate-500">Учасники бачать лише ввімкнені описи.</span>
      </div>
      {msg && <div className="text-sm whitespace-pre-wrap">{msg}</div>}
      {rows && list.length === 0 && (
        <div className="text-sm text-slate-500">Незавершених описів немає. Щоб додати опис, відкрийте вкладку «Підготовка справ».</div>
      )}
      {list.length > 0 && (
        <div className="overflow-auto border rounded">
          <table className="w-full text-sm border-collapse">
            <thead className="bg-slate-100 text-xs">
              <tr>
                <th className="text-left p-2">Опис</th>
                <th className="text-left p-2">Режим</th>
                <th className="text-right p-2">Справ</th>
                <th className="text-right p-2">Перевірено</th>
                <th className="text-right p-2">ШІ-текстів</th>
                <th className="text-left p-2">Стан</th>
                <th className="p-2" />
              </tr>
            </thead>
            <tbody>
              {list.map(d => {
                const ai = d.mode === 'ai_check';
                const partial = ai && d.liveCases < (d.expectedCases || 0);
                const mismatch = ai && d.liveCases !== d.texts;
                return (
                  <tr key={keyOf(d)} className="border-t">
                    <td className="p-2 font-medium">{nameOf(d)}</td>
                    <td className="p-2">{MODE_LABEL[d.mode] || d.mode}</td>
                    <td className={`p-2 text-right ${partial ? 'bg-rose-100 text-rose-900 font-medium' : ''}`}>
                      {partial ? `${d.liveCases} із ${d.expectedCases}` : d.liveCases}
                      {partial && <div className="text-xs font-normal">залито не до кінця</div>}
                    </td>
                    <td className="p-2 text-right">{d.liveCases - d.openCases}</td>
                    <td className={`p-2 text-right ${mismatch ? 'bg-amber-100 text-amber-900 font-medium' : ''}`}>
                      {ai ? d.texts : '—'}
                      {mismatch && <div className="text-xs font-normal">не збігається</div>}
                    </td>
                    <td className="p-2">
                      <span className={d.enabled ? 'text-emerald-700' : 'text-slate-500'}>
                        {d.enabled ? 'увімкнено' : 'приховано'}
                      </span>
                      {ai && d.doubtful > 0 && <div className="text-xs text-amber-700">звірити: {d.doubtful}</div>}
                    </td>
                    <td className="p-2">
                      <div className="flex justify-end gap-2">
                        {ai && d.id && (
                          <button
                            onClick={() => setOpenId(d.id)}
                            disabled={busy}
                            className="px-2 py-1 border border-slate-300 rounded text-xs hover:bg-slate-50 disabled:opacity-50"
                          >
                            Тексти й зв'язки
                          </button>
                        )}
                        {partial && !d.enabled && (
                          <button
                            onClick={() => acceptAsIs(d)}
                            disabled={busy}
                            className="px-2 py-1 border border-slate-300 rounded text-xs hover:bg-slate-50 disabled:opacity-50"
                          >
                            Вважати повним
                          </button>
                        )}
                        <button
                          onClick={() => toggle(d)}
                          disabled={busy || (partial && !d.enabled)}
                          title={partial && !d.enabled ? 'Спершу долийте решту справ' : undefined}
                          className={`px-2 py-1 rounded text-xs disabled:opacity-50 ${
                            d.enabled ? 'border border-slate-300 hover:bg-slate-50' : 'bg-emerald-600 text-white'
                          }`}
                        >
                          {d.enabled ? 'Вимкнути' : 'Увімкнути'}
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
};

// ==================== ОДИН ОПИС ====================

type Tab = 'check' | 'notext' | 'spare' | 'all' | 'notcase';
const PER_PAGE = 20;
const TEXT_CHUNK = 500;
const LINK_CHUNK = 1000;

const isDoubtful = (c: AiCaseRow) => c.link === 'weak' || c.link === 'order';
const LINK_LABEL: Record<AiCaseRow['link'], string> = {
  '': 'немає тексту',
  box: 'за координатами',
  weak: 'координати неточні',
  order: 'за порядком на сторінці',
  manual: 'звірено',
};

const AiDescriptionDetail: React.FC<{ id: number; onBack: () => void }> = ({ id, onBack }) => {
  const [d, setD] = useState<AiDescription | null>(null);
  const [texts, setTexts] = useState<AiTextRow[]>([]);
  const [tab, setTab] = useState<Tab>('all');
  const [page, setPage] = useState(0);
  const [needed, setNeeded] = useState(2);
  const [file, setFile] = useState<{ name: string; data: AiTextFile } | null>(null);
  const { busy, msg, setMsg, run } = useRunner();

  const load = async (): Promise<{ d: AiDescription; texts: AiTextRow[] }> => {
    const [desc, t] = await Promise.all([tgApi.aiDescription(id), tgApi.aiTexts(id)]);
    setD(desc);
    setTexts(t);
    setNeeded(desc.neededChecks);
    return { d: desc, texts: t };
  };

  useEffect(() => {
    run(async () => {
      const r = await load();
      setTab(r.d.cases.some(isDoubtful) ? 'check' : 'all');
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  const textById = useMemo(() => new Map(texts.map(t => [t.id, t])), [texts]);
  const usedTexts = useMemo(() => new Set((d?.cases || []).map(c => c.textId).filter((x): x is number => x !== null)), [d]);
  const spare = useMemo(() => texts.filter(t => !usedTexts.has(t.id)), [texts, usedTexts]);

  // Автозв'язування. Не чіпаємо звірене руками й розпочате; в увімкненому описі —
  // нічого зв'язаного, лише добираємо пари тим, у кого їх немає.
  const autoLink = async (desc: AiDescription, all: AiTextRow[]): Promise<string> => {
    const fixed = (c: AiCaseRow) => c.link === 'manual' || c.started || (desc.enabled && c.textId !== null);
    const taken = new Set(desc.cases.filter(fixed).map(c => c.textId));
    const free = desc.cases.filter(c => !fixed(c));
    const { pairs, sourceMismatch } = linkTexts(
      free.map(c => ({
        id: c.id,
        source: c.source,
        parts: c.parts.map(([p, x, y, w, h]): LinkPart => ({ page: p, x, y, w, h })),
      })),
      all.filter(t => !taken.has(t.id))
    );
    let saved = 0;
    for (let i = 0; i === 0 || i < pairs.length; i += LINK_CHUNK) {
      const chunk = pairs.slice(i, i + LINK_CHUNK).map(p => ({ c: p.caseId, t: p.textId, k: p.kind }));
      if (chunk.length === 0 && desc.enabled) break;
      saved += (await tgApi.saveAiLinks(id, chunk, i === 0 && !desc.enabled)).saved;
    }
    const doubtful = pairs.filter(p => p.kind !== 'box').length;
    return (
      `Зв'язано справ: ${saved} із ${free.length}.` +
      (doubtful ? ` Звірте вручну: ${doubtful}.` : '') +
      (saved < pairs.length ? ` Пропущено ${pairs.length - saved}: їх саме зараз перевіряють.` : '') +
      (sourceMismatch ? '\n⚠ Назви PDF у файлі текстів і в нарізці різні. Перевірте, чи це той самий опис.' : '')
    );
  };

  const relinkAll = () =>
    run(async () => {
      if (!d) return;
      const info = await autoLink(d, texts);
      const r = await load();
      setPage(0);
      setTab(r.d.cases.some(isDoubtful) ? 'check' : 'all');
      setMsg('✅ ' + info);
    });

  const onFile = async (f: File) => {
    setMsg('');
    try {
      const data = parseAiTextFile(await f.text(), savedLayout);
      if (data.needColumns) throw new Error(NEED_COLUMNS);
      setFile({ name: f.name, data: toAdminFields(onePerCase(data), await tgApi.caseFields()) });
    } catch (e: any) {
      setFile(null);
      setMsg(`❌ ${f.name}: ${e.message}`);
    }
  };

  // Відправити тексти: columns — які колонки файлу беремо (−1 = порожнє поле).
  const sendTexts = (columns: number[], settings: { questions: AiDescription['questions']; scoredFields: number[] } | null) =>
    run(async () => {
      if (!d || !file) return;
      if (settings) await tgApi.saveAiSettings(id, settings);
      const base = texts.reduce((m, t) => Math.max(m, t.ord + 1), 0);
      const payload = file.data.texts.map(t => ({
        source: t.source,
        page: t.page,
        box: t.box,
        ord: base + t.ord,
        answers: pickAnswers(t.answers, columns),
      }));
      try {
        for (let i = 0; i < payload.length; i += TEXT_CHUNK) {
          setMsg(`Завантажую тексти: ${i}/${payload.length}…`);
          await tgApi.addAiTexts(id, payload.slice(i, i + TEXT_CHUNK));
        }
      } catch (e: any) {
        await load().catch(() => {});
        throw new Error(`${e.message}\nТексти завантажено не всі. Натисніть «Прибрати тексти» і завантажте файл ще раз.`);
      }
      setMsg("Зв'язую тексти зі справами…");
      const fresh = await load();
      const info = await autoLink(fresh.d, fresh.texts);
      const r = await load();
      setFile(null);
      setPage(0);
      setTab(r.d.cases.some(isDoubtful) ? 'check' : 'all');
      setMsg(`✅ Завантажено текстів: ${payload.length}. ${info}`);
    });

  const clearTexts = () =>
    run(async () => {
      if (!window.confirm(`Прибрати всі ШІ-тексти цього опису (${texts.length}) разом зі зв'язками, також звіреними? Нарізані справи залишаться.`)) return;
      await tgApi.clearAiTexts(id);
      await load();
      setPage(0);
      setTab('all');
      setMsg('✅ Тексти прибрано. Можна завантажити інший файл.');
    });

  const saveNeeded = () =>
    run(async () => {
      await tgApi.saveAiSettings(id, { neededChecks: needed });
      setD(prev => (prev ? { ...prev, neededChecks: needed } : prev));
      setMsg('✅ Збережено. Нова кількість діє для справ, які ще не завершено.');
    });

  const setEmpty = (i: number, on: boolean) =>
    run(async () => {
      if (!d) return;
      const questions = d.questions.map((q, k) => (k === i ? { ...q, empty: on } : q));
      await tgApi.saveAiEmptyFields(id, questions.flatMap((q, k) => (q.empty ? [k] : [])));
      setD(prev => (prev ? { ...prev, questions } : prev));
      setMsg(`✅ ${on ? 'Не питаємо' : 'Знову питаємо'} про порожнє поле «${d.questions[i].label}».`);
    });

  // Одна справа: textId = null — «тексту немає». Оновлюємо екран без перечитування.
  const link = (c: AiCaseRow, textId: number | null) =>
    run(async () => {
      const r = await tgApi.saveAiLinks(id, [{ c: c.id, t: textId, k: 'manual' }]);
      if (r.saved === 0) {
        await load();
        throw new Error("Цю справу саме зараз перевіряють, зв'язок не змінено.");
      }
      setD(prev =>
        prev
          ? {
              ...prev,
              cases: prev.cases.map(x =>
                x.id === c.id
                  ? { ...x, textId, link: 'manual' }
                  : textId !== null && x.textId === textId
                    ? { ...x, textId: null, link: '' }
                    : x
              ),
            }
          : prev
      );
    });

  if (!d) {
    return (
      <div className="space-y-2">
        <BackButton onBack={onBack} />
        <div className="text-sm whitespace-pre-wrap">{msg || 'Завантаження…'}</div>
      </div>
    );
  }

  const groups: Record<Exclude<Tab, 'spare'>, AiCaseRow[]> = {
    check: d.cases.filter(c => isDoubtful(c) && !c.started),
    notext: d.cases.filter(c => c.textId === null),
    all: d.cases,
    notcase: d.cases.filter(c => c.done && !c.isCase),
  };
  const tabs: [Tab, string, number][] = [
    ['check', 'Звірити', groups.check.length],
    ['notext', 'Справи без тексту', groups.notext.length],
    ['spare', 'Тексти без справи', spare.length],
    ['all', 'Усі справи', d.cases.length],
    ['notcase', 'Не справи', groups.notcase.length],
  ];
  const total = tab === 'spare' ? spare.length : groups[tab].length;
  const pages = Math.max(1, Math.ceil(total / PER_PAGE));
  const at = Math.min(page, pages - 1);
  const slice = <T,>(list: T[]) => list.slice(at * PER_PAGE, (at + 1) * PER_PAGE);
  const anyStarted = d.cases.some(c => c.started);
  const mismatch = texts.length > 0 && texts.length !== d.cases.length;

  return (
    <div className="space-y-4 max-w-5xl">
      <div className="flex flex-wrap items-center gap-3">
        <BackButton onBack={onBack} />
        <h3 className="font-semibold">{nameOf(d)}</h3>
        <span className={`text-sm ${d.enabled ? 'text-emerald-700' : 'text-slate-500'}`}>
          {d.enabled ? 'увімкнено, учасники бачать' : 'приховано від учасників'}
        </span>
      </div>

      {mismatch && (
        <div className="border border-amber-300 bg-amber-50 text-amber-900 rounded p-3 text-sm">
          Кількість не збігається: нарізаних справ <b>{d.cases.length}</b>, ШІ-текстів <b>{texts.length}</b>. Увімкнути опис
          можна, але спершу перегляньте «Справи без тексту» і «Тексти без справи».
        </div>
      )}
      {msg && <div className="text-sm whitespace-pre-wrap">{msg}</div>}

      <section className="border rounded p-3 bg-slate-50 space-y-3">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <label className="flex items-center gap-2">
            Скільки людей поспіль мають підтвердити справу
            <input
              type="number"
              min={1}
              max={10}
              value={needed || ''}
              onChange={e => setNeeded(Number(e.target.value))}
              className="border rounded px-2 py-1 w-16"
            />
          </label>
          <button
            onClick={saveNeeded}
            disabled={busy || needed === d.neededChecks || !(needed >= 1 && needed <= 10)}
            className="px-3 py-1 bg-indigo-600 text-white rounded text-sm disabled:opacity-40"
          >
            Зберегти
          </button>
          <span className="text-xs text-slate-500">Нове число діє з наступної відповіді на справу.</span>
        </div>
        {d.questions.some(canBeEmpty) && (
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-sm">
            <span>Порожні в усьому описі, не питати людей:</span>
            {d.questions.map((q, i) => canBeEmpty(q) && (
              <label key={i} className="flex items-center gap-1">
                <input type="checkbox" checked={!!q.empty} disabled={busy} onChange={e => setEmpty(i, e.target.checked)} />
                {q.label}
              </label>
            ))}
            <span className="text-xs text-slate-500">Діє й на вже залиті справи. Якщо в справі це поле заповнене, текст лишається.</span>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-2">
          <label
            className={`px-3 py-1.5 bg-indigo-600 text-white rounded text-sm flex items-center gap-1 cursor-pointer ${
              busy ? 'opacity-50 pointer-events-none' : ''
            }`}
          >
            <Upload size={14} /> {texts.length ? 'Додати ще ШІ-тексти' : 'Завантажити ШІ-тексти'}
            <input
              type="file"
              accept=".json,application/json"
              className="hidden"
              disabled={busy}
              onChange={e => {
                const f = e.target.files?.[0];
                e.target.value = '';
                if (f) onFile(f);
              }}
            />
          </label>
          {texts.length > 0 && (
            <button
              onClick={relinkAll}
              disabled={busy}
              className="px-3 py-1.5 border border-slate-300 bg-white rounded text-sm flex items-center gap-1 disabled:opacity-50"
            >
              <Link2 size={14} /> Зв'язати наново
            </button>
          )}
          {texts.length > 0 && !d.enabled && !anyStarted && (
            <button
              onClick={clearTexts}
              disabled={busy}
              className="px-3 py-1.5 border border-rose-300 text-rose-700 bg-white rounded text-sm flex items-center gap-1 disabled:opacity-50"
            >
              <Trash2 size={14} /> Прибрати тексти
            </button>
          )}
          <span className="text-xs text-slate-500">Файл .json цього опису з розпізнаними справами.</span>
        </div>
        {file && (
          <TextFilePanel
            key={file.name}
            file={file}
            desc={d}
            existing={texts}
            busy={busy}
            onSend={sendTexts}
            onCancel={() => setFile(null)}
          />
        )}
      </section>

      <div className="flex flex-wrap gap-2">
        {tabs.map(([k, label, n]) => (
          <button
            key={k}
            onClick={() => {
              setTab(k);
              setPage(0);
            }}
            className={`px-3 py-1 rounded border text-sm ${
              tab === k
                ? 'bg-indigo-600 text-white border-indigo-600'
                : n > 0 && k !== 'all'
                  ? 'bg-amber-50 border-amber-300'
                  : 'bg-white border-slate-300'
            }`}
          >
            {label}: {n}
          </button>
        ))}
      </div>

      {total === 0 && <div className="text-sm text-slate-500">Тут порожньо.</div>}
      <div className="space-y-3">
        {tab === 'spare'
          ? slice<AiTextRow>(spare).map(t => (
              <div key={t.id} className="border rounded p-3 text-sm">
                <div className="text-xs text-slate-500 mb-1">{t.page !== null ? `стор. ${t.page}` : 'сторінку не вказано'}</div>
                <Answers questions={d.questions} answers={t.answers} />
              </div>
            ))
          : slice<AiCaseRow>(groups[tab]).map(c => (
              <CaseCard
                key={c.id}
                c={c}
                text={c.textId !== null ? textById.get(c.textId) || null : null}
                questions={d.questions}
                texts={texts}
                usedTexts={usedTexts}
                busy={busy}
                onLink={textId => link(c, textId)}
              />
            ))}
      </div>
      {pages > 1 && (
        <div className="flex items-center gap-3 text-sm">
          <button onClick={() => setPage(at - 1)} disabled={at === 0} className="px-3 py-1 border rounded disabled:opacity-40">
            ← Назад
          </button>
          {at + 1} / {pages}
          <button onClick={() => setPage(at + 1)} disabled={at >= pages - 1} className="px-3 py-1 border rounded disabled:opacity-40">
            Далі →
          </button>
        </div>
      )}
    </div>
  );
};

const BackButton: React.FC<{ onBack: () => void }> = ({ onBack }) => (
  <button onClick={onBack} className="px-3 py-1.5 bg-slate-200 rounded text-sm flex items-center gap-1">
    <ArrowLeft size={14} /> До списку
  </button>
);

const Answers: React.FC<{ questions: AiDescription['questions']; answers: string[] }> = ({ questions, answers }) => (
  <dl className="grid grid-cols-[minmax(7rem,auto)_1fr] gap-x-3 gap-y-0.5 text-sm">
    {questions.map((q, i) =>
      answers[i] ? (
        <React.Fragment key={i}>
          <dt className="text-slate-500">{q.label}</dt>
          <dd className="break-words">{answers[i]}</dd>
        </React.Fragment>
      ) : null
    )}
    {!answers.some(Boolean) && <dd className="col-span-2 text-slate-500">Порожній запис</dd>}
  </dl>
);

// ==================== КАРТКА СПРАВИ ====================

const CaseCard: React.FC<{
  c: AiCaseRow;
  text: AiTextRow | null;
  questions: AiDescription['questions'];
  texts: AiTextRow[];
  usedTexts: Set<number>;
  busy: boolean;
  onLink: (textId: number | null) => void;
}> = ({ c, text, questions, texts, usedTexts, busy, onLink }) => {
  const [picking, setPicking] = useState(false);
  const [q, setQ] = useState('');
  const pagesOf = useMemo(() => new Set([...c.parts.map(p => p[0]), ...c.page.split(',').map(Number)]), [c]);

  // Спершу тексти з тієї ж сторінки, далі вільні з інших. Зайнятий текст теж можна
  // взяти: тоді попередня справа лишиться без тексту.
  const options = useMemo(() => {
    if (!picking) return [];
    const needle = q.trim().toLowerCase();
    const rank = (t: AiTextRow) => (t.page !== null && pagesOf.has(t.page) ? 0 : 2) + (usedTexts.has(t.id) ? 1 : 0);
    return texts
      .filter(t => t.id !== c.textId && (needle ? t.answers.some(a => a.toLowerCase().includes(needle)) : rank(t) < 3))
      .sort((a, b) => rank(a) - rank(b) || a.ord - b.ord)
      .slice(0, 30);
  }, [picking, q, texts, usedTexts, pagesOf, c.textId]);

  return (
    <div className={`border rounded p-3 grid gap-3 md:grid-cols-2 ${isDoubtful(c) ? 'border-amber-300' : ''}`}>
      <CaseImage caseId={c.id} />
      <div className="space-y-2 min-w-0">
        <div className="text-xs text-slate-500">
          стор. {c.page || '?'} · {c.textId === null && c.link === 'manual' ? 'звірено: тексту немає' : LINK_LABEL[c.link]}
          {c.done ? (c.isCase ? ' · перевірено' : ' · не справа') : c.started ? ' · перевіряють' : ''}
        </div>
        {text ? <Answers questions={questions} answers={text.answers} /> : <div className="text-sm text-slate-500">ШІ-тексту немає, учасники введуть його самі (до 10 балів за справу).</div>}
        {!c.started && (
          <div className="flex flex-wrap gap-2">
            {text && c.link !== 'manual' && (
              <button
                onClick={() => onLink(c.textId)}
                disabled={busy}
                className="px-3 py-1 bg-emerald-600 text-white rounded text-xs disabled:opacity-50"
              >
                Текст від цієї справи
              </button>
            )}
            {texts.length > 0 && (
              <button
                onClick={() => setPicking(p => !p)}
                disabled={busy}
                className="px-3 py-1 border border-slate-300 rounded text-xs disabled:opacity-50"
              >
                {picking ? 'Сховати список' : 'Вибрати інший текст'}
              </button>
            )}
            {text && (
              <button
                onClick={() => onLink(null)}
                disabled={busy}
                className="px-3 py-1 border border-slate-300 rounded text-xs disabled:opacity-50"
              >
                Тексту немає
              </button>
            )}
          </div>
        )}
        {picking && !c.started && (
          <div className="border rounded p-2 space-y-2 bg-slate-50">
            <input
              value={q}
              onChange={e => setQ(e.target.value)}
              placeholder="Пошук за номером або назвою"
              aria-label="Пошук тексту"
              className="border rounded px-2 py-1 text-sm w-full"
            />
            <div className="max-h-64 overflow-auto space-y-1">
              {options.map(t => (
                <button
                  key={t.id}
                  onClick={() => {
                    setPicking(false);
                    onLink(t.id);
                  }}
                  disabled={busy}
                  className="block w-full text-left text-xs p-2 bg-white border rounded hover:border-indigo-400 disabled:opacity-50"
                >
                  <span className="text-slate-500">
                    стор. {t.page ?? '?'}
                    {usedTexts.has(t.id) ? ' · зараз в іншій справі' : ''}
                  </span>
                  <br />
                  {t.answers.filter(Boolean).join(' · ') || 'Порожній запис'}
                </button>
              ))}
              {options.length === 0 && <div className="text-xs text-slate-500">Нічого не знайдено.</div>}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

// Картинка вантажиться, лише коли картка з'явилась на екрані: кожна — запит до Vercel.
const CaseImage: React.FC<{ caseId: string }> = ({ caseId }) => {
  const ref = useRef<HTMLDivElement>(null);
  const [url, setUrl] = useState('');
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    let objectUrl = '';
    const io = new IntersectionObserver(
      async entries => {
        if (!entries.some(e => e.isIntersecting)) return;
        io.disconnect();
        try {
          const blob = await tgApi.caseImageBlob(caseId);
          if (!alive) return;
          objectUrl = URL.createObjectURL(blob);
          setUrl(objectUrl);
        } catch {
          if (alive) setFailed(true);
        }
      },
      { rootMargin: '200px' }
    );
    if (ref.current) io.observe(ref.current);
    return () => {
      alive = false;
      io.disconnect();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [caseId]);

  return (
    <div ref={ref} className="min-h-32 bg-slate-100 rounded flex items-center justify-center text-xs text-slate-500">
      {url ? <img src={url} alt="Нарізана справа" className="max-w-full max-h-96 rounded" /> : failed ? 'Картинку не вдалося завантажити' : 'Завантаження…'}
    </div>
  );
};

// ==================== ФАЙЛ ІЗ ТЕКСТАМИ ====================

// Перед першим файлом адмін вирішує, за які поля давати бали. Для наступних файлів
// того ж опису поля вже зафіксовано.
const TextFilePanel: React.FC<{
  file: { name: string; data: AiTextFile };
  desc: AiDescription;
  existing: AiTextRow[];
  busy: boolean;
  onSend: (columns: number[], settings: { questions: AiDescription['questions']; scoredFields: number[] } | null) => void;
  onCancel: () => void;
}> = ({ file, desc, existing, busy, onSend, onCancel }) => {
  const { data } = file;
  const fixedFields = existing.length > 0 && desc.questions.length > 0;
  const [score, setScore] = useState<boolean[]>(() => defaultScore(data.columns));
  const [ask, setAsk] = useState<boolean[]>([]);

  const matched = matchColumns(data.columns, desc.questions);
  const missing = missingFields(data.columns, desc.questions);
  // Той самий файл удруге дав би дублікати текстів.
  const sources = new Set(existing.map(t => `${t.source}|${t.page}`));
  const repeated = data.texts.filter(t => sources.has(`${t.source}|${t.page}`)).length;

  const scoredCount = score.filter(Boolean).length;

  const send = () => {
    if (repeated > 0 && !window.confirm(`Тексти з цих самих сторінок уже є: ${repeated}. Якщо продовжити, вони подвояться. Завантажити?`)) return;
    if (fixedFields) return onSend(matched, null);
    const { columns, ...settings } = planFields(data.columns, score, ask);
    onSend(columns, settings);
  };

  return (
    <div className="border rounded bg-white p-3 space-y-3 text-sm">
      <div>
        <b>{file.name}</b>: текстів {data.texts.length}, із сторінкою {data.withPage}, із координатами {data.withBox}.
        {data.texts.length !== desc.cases.length && existing.length === 0 && (
          <span className="text-amber-800"> Нарізаних справ {desc.cases.length}, кількість не збігається.</span>
        )}
      </div>
      {data.withBox < data.texts.length && (
        <div className="text-amber-800">
          Без координат: {data.texts.length - data.withBox}. Такі тексти зв'яжемо за порядком на сторінці, їх треба буде звірити.
        </div>
      )}
      {fixedFields ? (
        missing.length > 0 ? (
          <div className="text-rose-700">У файлі немає полів, які вже є в описі: {missing.join(', ')}. Завантажити його сюди не можна.</div>
        ) : (
          <div className="text-slate-600">Поля ті самі, що й у вже завантажених текстах.</div>
        )
      ) : (
        <AiFieldsTable columns={data.columns} texts={data.texts} score={score} onScore={setScore} ask={ask} onAsk={setAsk} />
      )}
      <div className="flex gap-2">
        <button
          onClick={send}
          disabled={busy || (fixedFields ? missing.length > 0 : scoredCount === 0)}
          className="px-3 py-1.5 bg-indigo-600 text-white rounded text-sm disabled:opacity-40"
        >
          Завантажити й зв'язати
        </button>
        <button onClick={onCancel} disabled={busy} className="px-3 py-1.5 border border-slate-300 rounded text-sm">
          Скасувати
        </button>
      </div>
    </div>
  );
};
