// «Описи в базі»: які описи ще займають місце, які вивантажено, які видалено.
//
// Видалення — у два кроки: спершу завантажити повну копію, потім стерти. Кнопка
// «Видалити» активна лише для описів, копію яких збережено в цій сесії.
// У базі лишається факт, кількість справ і внесок людей (див. api/_core/descriptions.ts).
import React, { useMemo, useState } from 'react';
import { Download, RefreshCw, Trash2 } from 'lucide-react';
import { DescriptionRegistryRow, tgApi } from '../../services/telegramApi';
import { useAdminAuth } from './adminAuth';

type Filter = 'ready' | 'live' | 'purged' | 'all';

const FILTERS: [Filter, string][] = [
  ['ready', 'Можна видалити'],
  ['live', 'У базі'],
  ['purged', 'Видалені'],
  ['all', 'Усі'],
];

const keyOf = (d: DescriptionRegistryRow) => `${d.archive}|${d.fund}|${d.opys}`;
const nameOf = (d: DescriptionRegistryRow) => `${d.archive} ${d.fund}-${d.opys}`;
const fmtDate = (iso: string | null) => (iso ? new Date(iso).toLocaleDateString('uk-UA') : '—');
// Завершений і ще не стертий: такі показуємо у «Можна видалити».
const isFinished = (d: DescriptionRegistryRow) => d.liveCases > 0 && d.openCases === 0;

export const DescriptionStorageView: React.FC = () => {
  const { profile } = useAdminAuth();
  const [rows, setRows] = useState<DescriptionRegistryRow[] | null>(null);
  const [filter, setFilter] = useState<Filter>('ready');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [backedUp, setBackedUp] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState('');

  const load = async () => {
    const res = await tgApi.descriptionRegistry();
    setRows(res.descriptions);
  };

  // Спільна обгортка: блокує кнопки й показує помилку.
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

  const visible = useMemo(() => {
    const list = rows || [];
    if (filter === 'ready') return list.filter(isFinished);
    if (filter === 'live') return list.filter(d => d.liveCases > 0);
    if (filter === 'purged') return list.filter(d => d.purgedAt && d.liveCases === 0);
    return list;
  }, [rows, filter]);

  const selectable = visible.filter(isFinished);
  const chosen = (rows || []).filter(d => selected.has(keyOf(d)) && isFinished(d));
  const notExported = chosen.filter(d => !d.exportedAt);
  const notBackedUp = chosen.filter(d => !backedUp.has(keyOf(d)));
  const chosenCases = chosen.reduce((s, d) => s + d.liveCases, 0);

  const toggle = (k: string) =>
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(k)) next.delete(k);
      else next.add(k);
      return next;
    });

  const markExported = () =>
    run(async () => {
      const list = notExported.map(nameOf).join(', ');
      if (!window.confirm(`Позначити вивантаженими (${notExported.length}): ${list}?\n\nРобіть це, лише якщо CSV цих описів у вас уже є.`)) return;
      for (const d of notExported) await tgApi.markDescriptionExported(d.archive, d.fund, d.opys);
      await load();
      setMsg(`✅ Позначено вивантаженими: ${notExported.length}.`);
    });

  // Один файл на всі вибрані описи: сирі рядки таблиць, з яких опис можна відновити.
  const downloadBackup = () =>
    run(async () => {
      const parts: string[] = [`{"version":1,"created_at":${JSON.stringify(new Date().toISOString())},"descriptions":[`];
      for (let i = 0; i < chosen.length; i++) {
        const d = chosen[i];
        const { archive, fund, opys } = d;
        parts.push(`${i ? ',' : ''}{"description":${JSON.stringify(d)},"pages":[`);
        let after = '';
        let saved = 0;
        for (;;) {
          setMsg(`Копія ${i + 1}/${chosen.length}: ${nameOf(d)} — ${saved}/${d.liveCases} справ…`);
          const { next, ...page } = await tgApi.descriptionBackupPage(archive, fund, opys, after);
          parts.push(`${saved ? ',' : ''}${JSON.stringify(page)}`);
          saved += page.cases.length + (page.ai?.cases.length || 0);
          if (!next) break;
          after = next;
        }
        if (saved !== d.liveCases) {
          throw new Error(`${nameOf(d)}: у копію потрапило ${saved} справ із ${d.liveCases}. Файл не збережено, натисніть «Оновити» і спробуйте ще раз.`);
        }
        parts.push(']}');
      }
      parts.push(']}');
      const url = URL.createObjectURL(new Blob(parts, { type: 'application/json' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = `blukach-backup-${chosen.length}-opysiv-${new Date().toISOString().slice(0, 19).replace(/[:.]/g, '-')}.json`;
      a.click();
      URL.revokeObjectURL(url);
      setBackedUp(prev => new Set([...prev, ...chosen.map(keyOf)]));
      setMsg(`✅ Копію збережено: описів ${chosen.length}, справ ${chosenCases}. Перевірте, що файл відкривається, і тоді видаляйте.`);
    });

  const purge = () =>
    run(async () => {
      const ok = window.confirm(
        `Видалити з бази описів: ${chosen.length}, справ: ${chosenCases}?\n\n${chosen.map(nameOf).join(', ')}\n\n` +
          'Тексти, версії й посилання на картинки буде стерто. Скасувати це не можна, відновити — лише з копії.'
      );
      if (!ok) return;
      let deleted = 0;
      let credited = 0;
      try {
        for (let i = 0; i < chosen.length; i++) {
          const d = chosen[i];
          for (let left = d.liveCases; left > 0; ) {
            setMsg(`Видаляю ${i + 1}/${chosen.length}: ${nameOf(d)} — лишилось ${left} справ…`);
            const r = await tgApi.purgeDescription(d.archive, d.fund, d.opys);
            deleted += r.deleted;
            credited += r.credited;
            left = r.remaining;
          }
        }
      } finally {
        // Навіть якщо впало посередині, показуємо справжній стан бази.
        await load().catch(() => {});
      }
      setSelected(new Set());
      setMsg(
        `✅ Видалено справ: ${deleted}.` +
          (credited ? ` Зараховано людям завислих балів: ${credited}.` : '')
      );
    });

  const status = (d: DescriptionRegistryRow) => {
    if (d.liveCases === 0 && d.purgedAt) {
      return <span className="px-1.5 py-0.5 rounded bg-slate-200 text-slate-600">видалений {fmtDate(d.purgedAt)}</span>;
    }
    if (d.openCases > 0) return <span className="text-amber-700">у роботі: {d.openCases}</span>;
    if (d.liveCases === 0) return <span className="text-slate-500">без справ</span>;
    return <span className="text-emerald-700">розпізнаний</span>;
  };

  return (
    <section className="mt-6 border-t pt-4 space-y-3 max-w-4xl">
      <div>
        <h3 className="font-semibold text-sm">Описи в базі</h3>
        <p className="text-xs text-slate-500">
          Розпізнані й вивантажені описи можна видалити, щоб звільнити місце. Лишиться позначка, кількість справ і бали учасників.
        </p>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <button
          onClick={() => run(load)}
          disabled={busy}
          className="px-3 py-1.5 bg-slate-200 rounded text-sm flex items-center gap-1 disabled:opacity-50"
        >
          <RefreshCw size={14} /> {rows ? 'Оновити' : 'Показати описи'}
        </button>
        {rows &&
          FILTERS.map(([k, label]) => (
            <button
              key={k}
              onClick={() => setFilter(k)}
              className={`px-2 py-1 rounded border text-xs ${
                filter === k ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-white border-slate-300'
              }`}
            >
              {label}
            </button>
          ))}
      </div>

      {msg && <div className="text-sm whitespace-pre-wrap">{msg}</div>}

      {rows && visible.length === 0 && <div className="text-sm text-slate-500">Тут поки порожньо.</div>}

      {rows && visible.length > 0 && (
        <div className="max-h-96 overflow-auto border rounded">
          <table className="w-full text-xs border-collapse">
            <thead className="sticky top-0 bg-slate-100">
              <tr>
                <th className="p-1.5 w-8">
                  <input
                    type="checkbox"
                    aria-label="Вибрати всі"
                    disabled={busy || selectable.length === 0}
                    checked={selectable.length > 0 && selectable.every(d => selected.has(keyOf(d)))}
                    onChange={e => setSelected(e.target.checked ? new Set(selectable.map(keyOf)) : new Set())}
                  />
                </th>
                <th className="text-left p-1.5">Опис</th>
                <th className="text-right p-1.5">Справ</th>
                <th className="text-left p-1.5">Стан</th>
                <th className="text-left p-1.5">Вивантажено</th>
                <th className="text-right p-1.5">Завислі бали</th>
              </tr>
            </thead>
            <tbody>
              {visible.map(d => {
                const k = keyOf(d);
                return (
                  <tr key={k} className="border-t">
                    <td className="p-1.5 text-center">
                      <input
                        type="checkbox"
                        aria-label={nameOf(d)}
                        disabled={busy || !isFinished(d)}
                        checked={selected.has(k) && isFinished(d)}
                        onChange={() => toggle(k)}
                      />
                    </td>
                    <td className="p-1.5">{nameOf(d)}</td>
                    <td className="p-1.5 text-right">{d.totalCases}</td>
                    <td className="p-1.5">{status(d)}</td>
                    <td className="p-1.5">{fmtDate(d.exportedAt)}</td>
                    <td className="p-1.5 text-right">{d.pendingPoints || '—'}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {chosen.length > 0 && (
        <div className="border rounded p-3 bg-slate-50 space-y-2">
          <div className="text-sm">
            Вибрано описів: <b>{chosen.length}</b>, справ: <b>{chosenCases}</b>
          </div>
          {notExported.length > 0 && (
            <div className="text-xs text-amber-800">
              Для {notExported.length} з них вивантаження не зафіксовано.{' '}
              <button onClick={markExported} disabled={busy} className="underline font-medium disabled:opacity-50">
                Я вже маю їхні CSV, позначити вивантаженими
              </button>
            </div>
          )}
          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={downloadBackup}
              disabled={busy}
              className="px-3 py-1.5 bg-indigo-600 text-white rounded text-sm flex items-center gap-1 disabled:opacity-50"
            >
              <Download size={14} /> 1. Завантажити копію
            </button>
            {profile.isSuper ? (
              <button
                onClick={purge}
                disabled={busy || notExported.length > 0 || notBackedUp.length > 0}
                className="px-3 py-1.5 bg-rose-600 text-white rounded text-sm flex items-center gap-1 disabled:opacity-40"
              >
                <Trash2 size={14} /> 2. Видалити з бази
              </button>
            ) : (
              <span className="text-xs text-slate-500">Видаляти може лише суперадмін.</span>
            )}
          </div>
        </div>
      )}
    </section>
  );
};
