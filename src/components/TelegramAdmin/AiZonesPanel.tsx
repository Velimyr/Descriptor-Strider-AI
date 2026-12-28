// Панель нарізки за зонами ШІ: скільки справ мають текст, що прочитано на відкритій
// сторінці й які тексти лишилися без зони. Логіка — src/lib/aiZones.ts.
import React, { useState } from 'react';
import { AiLayer, CaseText, ZoneText } from '../../lib/aiZones';
import { AiFieldsTable } from './AiFieldsTable';

export interface ZoneCase {
  gid: string;
  label: string;
  pages: number[];
  text: CaseText | null;
}

const btn = 'px-2 py-1 border border-slate-300 bg-white rounded text-xs hover:bg-slate-50 disabled:opacity-50';

const TextLines: React.FC<{ layer: AiLayer; answers: string[] }> = ({ layer, answers }) => (
  <dl className="grid grid-cols-[minmax(6rem,auto)_1fr] gap-x-3 text-xs">
    {layer.columns.map((c, i) =>
      answers[i] && layer.show[i] ? (
        <React.Fragment key={i}>
          <dt className="text-slate-500">{c.label}</dt>
          <dd className="break-words">{answers[i]}</dd>
        </React.Fragment>
      ) : null
    )}
  </dl>
);

export const AiZonesPanel: React.FC<{
  layer: AiLayer;
  cases: ZoneCase[];
  free: ZoneText[];
  page: number;
  target: string | null;       // виділена справа, до якої можна дописати вільний текст
  busy: boolean;
  canRead: boolean;            // є ключ Gemini
  reading: { done: number; total: number } | null;
  onFields: (v: { show?: boolean[]; score?: boolean[] }) => void;
  onGoTo: (page: number) => void;
  onRead: (gids: string[]) => void;
  onConfirm: (gid: string) => void;
  onDetach: (gid: string) => void;
  onRestore: (t: ZoneText) => void;
  onAdd: (t: ZoneText) => void;
  onClose: () => void;
}> = ({ layer, cases, free, page, target, busy, canRead, reading, onFields, onGoTo, onRead, onConfirm, onDetach, onRestore, onAdd, onClose }) => {
  const [fieldsOpen, setFieldsOpen] = useState(false);
  const bare = cases.filter(c => !c.text);
  const doubt = cases.filter(c => c.text?.doubt);
  const here = cases.filter(c => c.pages.includes(page));
  const freeHere = free.filter(t => t.page === page || t.page === null);

  // Наступна сторінка зі справою зі списку — по колу від відкритої.
  const next = (list: ZoneCase[]) => {
    const pages = [...new Set(list.flatMap(c => c.pages))].sort((a, b) => a - b);
    const p = pages.find(x => x > page) ?? pages[0];
    if (p) onGoTo(p);
  };
  const noKey = canRead ? '' : 'Потрібен ключ Gemini API';

  return (
    <section className={`border rounded p-3 space-y-3 text-sm ${bare.length ? 'border-rose-300 bg-rose-50' : 'border-emerald-300 bg-emerald-50'}`}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <span className="font-medium">Тексти ШІ: {layer.fileName}</span>
        <span>
          Справ <b>{cases.length}</b>, з текстом <b>{cases.length - bare.length}</b>
        </span>
        <button onClick={() => setFieldsOpen(o => !o)} className={btn}>
          {fieldsOpen ? 'Сховати поля' : 'Поля й бали'}
        </button>
        <button onClick={onClose} disabled={busy} className={btn}>
          Прибрати тексти
        </button>
      </div>

      {!!layer.notes?.length && (
        <details className="text-xs text-slate-700">
          <summary className="cursor-pointer">Що у файлі</summary>
          {layer.notes.map(n => <div key={n} className="mt-1">{n}</div>)}
        </details>
      )}
      {bare.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 text-rose-800">
          <span>
            Текстів менше, ніж справ: без тексту <b>{bare.length}</b>. На сторінці ці зони червоні.
          </span>
          <button onClick={() => next(bare)} className={btn}>
            Показати наступну
          </button>
          <button onClick={() => onRead(bare.map(c => c.gid))} disabled={busy || !canRead} title={noKey} className={btn}>
            Прочитати їх ШІ ({bare.length})
          </button>
        </div>
      )}
      {doubt.length > 0 && (
        <div className="flex flex-wrap items-center gap-2 text-amber-900">
          <span>
            Варто звірити: <b>{doubt.length}</b>. На сторінці ці зони бурштинові.
          </span>
          <button onClick={() => next(doubt)} className={btn}>
            Показати наступну
          </button>
        </div>
      )}
      {reading && (
        <div>
          Читаю ШІ: {reading.done} / {reading.total}…
        </div>
      )}
      {fieldsOpen && (
        <div className="bg-white border rounded p-2">
          <AiFieldsTable
            columns={layer.columns}
            texts={layer.texts}
            show={layer.show}
            score={layer.score}
            onShow={show => onFields({ show })}
            onScore={score => onFields({ score })}
          />
          <div className="text-xs text-slate-500 mt-1">Діє для нового опису. Якщо в описі вже є справи, поля беремо з нього.</div>
        </div>
      )}

      <div className="space-y-2">
        <div className="text-xs text-slate-600">Справи на сторінці {page}. З'єднали або видалили зону – те саме сталося з її текстом.</div>
        {here.length === 0 && <div className="text-xs text-slate-500">Справ немає.</div>}
        {here.map(c => (
          <div
            key={c.gid}
            className={`bg-white border rounded p-2 grid gap-2 md:grid-cols-[6rem_1fr_auto] ${
              !c.text ? 'border-rose-300' : c.text.doubt ? 'border-amber-400' : 'border-slate-200'
            }`}
          >
            <div className="text-xs font-medium">{c.label}</div>
            {c.text ? (
              <div>
                {c.text.doubt && <div className="text-xs text-amber-900 mb-1">Звірте: {c.text.warn || 'текст ліг неточно'}</div>}
                <TextLines layer={layer} answers={c.text.answers} />
              </div>
            ) : <div className="text-xs text-rose-700">Без тексту ШІ</div>}
            <div className="flex flex-wrap gap-1 items-start justify-end">
              {c.text?.doubt && (
                <button onClick={() => onConfirm(c.gid)} disabled={busy} className={btn}>
                  Текст правильний
                </button>
              )}
              {c.text?.doubt && (
                <button onClick={() => onDetach(c.gid)} disabled={busy} className={btn}>
                  Не від цієї справи
                </button>
              )}
              <button onClick={() => onRead([c.gid])} disabled={busy || !canRead} title={noKey} className={btn}>
                {c.text ? 'Прочитати заново' : 'Прочитати ШІ'}
              </button>
            </div>
          </div>
        ))}
      </div>

      {free.length > 0 && (
        <div className="space-y-2">
          <div className="text-xs text-slate-600">
            Тексти без зони: {free.length}, у базу вони не підуть.{' '}
            {freeHere.length === 0 && (
              <button onClick={() => onGoTo(free[0].page!)} className="underline">
                Перейти на стор. {free[0].page}
              </button>
            )}
          </div>
          {freeHere.map(t => (
            <div key={t.id} className="bg-white border border-dashed rounded p-2 grid gap-2 md:grid-cols-[1fr_auto]">
              <TextLines layer={layer} answers={t.answers} />
              <div className="flex flex-wrap gap-1 items-start justify-end">
                {t.box && t.page !== null && (
                  <button onClick={() => onRestore(t)} disabled={busy} className={btn}>
                    Повернути зону
                  </button>
                )}
                <button onClick={() => onAdd(t)} disabled={busy || !target} title={target ? '' : 'Спершу виділіть одну справу на сторінці'} className={btn}>
                  Додати до виділеної справи
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
};
