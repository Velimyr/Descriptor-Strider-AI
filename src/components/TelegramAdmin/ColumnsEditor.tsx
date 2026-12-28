// Де яка колонка в таблиці опису: адмін рухає межі прямо на сторінці й одразу бачить,
// який текст потрапить у кожне поле. Вибір діє на весь опис.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import * as pdfjs from 'pdfjs-dist';
import { opysPages, parseOpysFile } from '../../lib/opysFile';
import { COLUMN_FIELDS, savedCodes, savedLayout, saveLayout, sideOf, sorted, validSide, type ColumnField, type ColumnLayout, type SideColumns } from '../../lib/opysColumns';
import { renderPageToDataUrl } from '../../lib/caseImage';

const COLORS: Record<ColumnField, string> = {
  order_no: '#7c3aed', case_no: '#db2777', title: '#2563eb', year_range: '#059669', page_count: '#ea580c', notes: '#0891b2', skip: '#6b7280',
};
const sideName = (s: string) => (s ? `${s} сторінка`.replace(/^./, c => c.toUpperCase()) : 'Таблиця');
const btn = 'px-3 py-1.5 text-sm rounded border bg-white hover:bg-slate-50 disabled:opacity-50';

export const ColumnsEditor: React.FC<{ code: string; json: File; pdf: File | null; onClose: () => void; onSaved: () => void }> = ({ code, json, pdf, onClose, onSaved }) => {
  const [raw, setRaw] = useState<any>(null);
  const [layout, setLayout] = useState<ColumnLayout | null>(null);
  const [ready, setReady] = useState<ColumnLayout | null>(null);   // для прикладу: оновлюється, коли межу відпущено
  const [at, setAt] = useState(0);
  const [img, setImg] = useState('');
  const [error, setError] = useState('');
  const docRef = useRef<Promise<any> | null>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  const others = useMemo(() => savedCodes().filter(c => c !== code), [code]);

  useEffect(() => {
    let live = true;
    let task: any = null;
    void (async () => {
      try {
        const d = JSON.parse(await json.text());
        const start = savedLayout(code) || parseOpysFile(d).layout || null;
        if (!live) return;
        setRaw(d);
        setLayout(start);
        setReady(start);
        const list = opysPages(d);
        setAt(Math.floor(list.length / 2));
      } catch (e: any) {
        if (live) setError(e.message);
      }
    })();
    if (pdf) {
      docRef.current = (async () => {
        const data = new Uint8Array(await pdf.arrayBuffer());
        task = pdfjs.getDocument({ data });
        return task.promise;
      })();
      docRef.current.catch((e: any) => { if (live) setError(`PDF не відкрився: ${e.message}`); });
    }
    return () => { live = false; void task?.destroy(); docRef.current = null; };
  }, [code, json, pdf]);

  const pages = useMemo(() => (raw ? opysPages(raw) : []), [raw]);
  const page = pages[at];

  useEffect(() => {
    let live = true;
    setImg('');
    if (!page || !docRef.current) return;
    docRef.current
      .then(doc => renderPageToDataUrl(doc, page.page, 'print'))
      .then(url => { if (live) setImg(url); })
      .catch((e: any) => { if (live) setError(`Сторінку не вдалося показати: ${e?.message || e}`); });
    return () => { live = false; };
  }, [page?.page, raw]);

  useEffect(() => {
    const t = setTimeout(() => setReady(layout), 250);
    return () => clearTimeout(t);
  }, [layout]);

  const valid = !!layout && Object.values(layout).every(validSide);
  const preview = useMemo(() => {
    if (!raw || !ready || !page || !Object.values(ready).every(validSide)) return null;
    try {
      const r = parseOpysFile(raw, ready);
      return { columns: r.columns, rows: r.texts.filter(t => t.page === page.page && !t.skip) };
    } catch {
      return null;
    }
  }, [raw, ready, page?.page]);

  const change = (side: string, f: (s: SideColumns) => SideColumns) =>
    setLayout(prev => {
      const s = prev && sideOf(prev, side);
      return s ? { ...prev, [side]: sorted(f(s)) } : prev;
    });

  // Межу не можна перетягнути через сусідню: інакше колонки поміняються місцями під рукою.
  const move = (side: string, i: number, x: number) =>
    change(side, s => {
      const lo = i === 0 ? -1 : s.cols[i - 1].at + 0.004;
      const hi = i >= s.cols.length - 1 ? (i === s.cols.length ? 1 : s.end - 0.004) : s.cols[i + 1].at - 0.004;
      const v = Math.min(hi, Math.max(lo, x));
      return i === s.cols.length ? { ...s, end: v } : { ...s, cols: s.cols.map((c, j) => (j === i ? { ...c, at: v } : c)) };
    });

  const drag = (side: string, i: number, anchor: number) => ({
    onPointerDown: (e: React.PointerEvent) => { e.preventDefault(); (e.target as Element).setPointerCapture(e.pointerId); },
    onPointerMove: (e: React.PointerEvent) => {
      if (!(e.target as Element).hasPointerCapture(e.pointerId) || !boxRef.current) return;
      const b = boxRef.current.getBoundingClientRect();
      move(side, i, (e.clientX - b.left) / b.width - anchor);
    },
    onKeyDown: (e: React.KeyboardEvent) => {
      const step = e.key === 'ArrowLeft' ? -0.002 : e.key === 'ArrowRight' ? 0.002 : 0;
      const s = layout && sideOf(layout, side);
      if (!step || !s) return;
      e.preventDefault();
      move(side, i, (i === s.cols.length ? s.end : s.cols[i].at) + step);
    },
  });

  const addColumn = (side: string) =>
    change(side, s => {
      const last = s.cols[s.cols.length - 1];
      return { ...s, cols: [...s.cols, { field: 'skip', at: (last.at + s.end) / 2 }] };
    });

  const save = () => {
    if (!layout || !valid) return;
    try {
      saveLayout(code, layout);
      onSaved();
    } catch {
      setError('Браузер не дав зберегти колонки. Звільніть місце або вийдіть з приватного режиму.');
    }
  };

  const ratio = Number(raw?.storinky?.find((p: any) => Number(p.storinka) === page?.page)?.shyryna_do_vysoty) || 1.4;
  const fields = preview?.columns.map((c, i) => ({ ...c, i })).filter(c => preview.rows.some(r => r.answers[c.i])) || [];

  return (
    <div role="dialog" aria-modal="true" aria-label={`Колонки опису ${code}`} className="fixed inset-0 z-50 bg-black/50 overflow-y-auto p-4" onKeyDown={e => { if (e.key === 'Escape') onClose(); }}>
      <div className="bg-white rounded-lg max-w-6xl mx-auto p-4 space-y-3 text-sm">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="font-semibold text-base mr-auto">Колонки опису {code}</h3>
          {pages.length > 0 && (
            <>
              <button className={btn} disabled={at === 0} onClick={() => setAt(at - 1)}>Попередня</button>
              <span>Стор. {page?.page}</span>
              <button className={btn} disabled={at >= pages.length - 1} onClick={() => setAt(at + 1)}>Наступна</button>
            </>
          )}
        </div>
        <p className="text-slate-600">
          Поставте межі колонок так, як вони йдуть у таблиці, і вкажіть, що в кожній. Нижче видно, який текст куди потрапить. Перегляньте ще кілька сторінок: вибір діє на весь опис.
        </p>
        {error && <div className="text-rose-700">❌ {error}</div>}
        {!raw && !error && <div className="text-indigo-700">Читаю файл</div>}
        {page && layout && (
          <>
            <div ref={boxRef} className="relative w-full border select-none bg-amber-50 overflow-hidden" style={{ aspectRatio: String(ratio) }}>
              {img
                ? <img src={img} alt={`Сторінка ${page.page}`} className="absolute inset-0 w-full h-full" draggable={false} />
                : page.rows.map((r, i) => (
                    <div key={i} className="absolute text-[10px] leading-none text-slate-700 whitespace-nowrap overflow-hidden border border-slate-300" style={{ left: `${r.x0 * 100}%`, top: `${r.y0 * 100}%`, width: `${(r.x1 - r.x0) * 100}%`, height: `${(r.y1 - r.y0) * 100}%` }}>{r.text}</div>
                  ))}
              {page.halves.map(h => {
                const s = sideOf(layout, h.side);
                if (!s) return null;
                const top = `${h.y0 * 100}%`;
                const height = `${(h.y1 - h.y0) * 100}%`;
                return (
                  <React.Fragment key={h.side}>
                    {s.cols.map((c, i) => {
                      const next = s.cols[i + 1]?.at ?? s.end;
                      return (
                        <div key={`c${i}`} className="absolute pointer-events-none" style={{ left: `${(h.anchor + c.at) * 100}%`, width: `${(next - c.at) * 100}%`, top, height, background: `${COLORS[c.field]}26` }}>
                          <span className="absolute left-1 top-1 rounded-full text-white text-xs px-1.5" style={{ background: COLORS[c.field] }}>{i + 1}</span>
                        </div>
                      );
                    })}
                    {[...s.cols.map(c => c.at), s.end].map((x, i) => (
                      <div
                        key={`l${i}`}
                        role="slider"
                        tabIndex={0}
                        aria-label={i === s.cols.length ? 'Правий край таблиці' : `Ліва межа колонки ${i + 1}`}
                        aria-valuenow={Math.round((h.anchor + x) * 1000) / 10}
                        className="absolute w-3 -ml-1.5 cursor-col-resize touch-none flex justify-center"
                        style={{ left: `${(h.anchor + x) * 100}%`, top, height }}
                        {...drag(h.side, i, h.anchor)}
                      >
                        <span className="w-0.5 h-full bg-slate-900 pointer-events-none" />
                      </div>
                    ))}
                  </React.Fragment>
                );
              })}
            </div>

            <div className="grid md:grid-cols-2 gap-4">
              {page.halves.map(h => {
                const s = sideOf(layout, h.side);
                const other = page.halves.find(x => x.side !== h.side);
                if (!s) return null;
                return (
                  <fieldset key={h.side} className="space-y-1">
                    <legend className="font-medium">{sideName(h.side)}</legend>
                    {s.cols.map((c, i) => (
                      <div key={i} className="flex items-center gap-2">
                        <span className="rounded-full text-white text-xs px-1.5" style={{ background: COLORS[c.field] }}>{i + 1}</span>
                        <select
                          aria-label={`Що в колонці ${i + 1}`}
                          className="border rounded px-2 py-1"
                          value={c.field}
                          onChange={e => change(h.side, x => ({ ...x, cols: x.cols.map((q, j) => (j === i ? { ...q, field: e.target.value as ColumnField } : q)) }))}
                        >
                          {COLUMN_FIELDS.map(f => <option key={f.field} value={f.field}>{f.label}</option>)}
                        </select>
                        <button className="text-rose-700 disabled:opacity-40" disabled={s.cols.length < 2} aria-label={`Прибрати колонку ${i + 1}`} onClick={() => change(h.side, x => ({ ...x, cols: x.cols.filter((_, j) => j !== i) }))}>Прибрати</button>
                      </div>
                    ))}
                    <div className="flex flex-wrap gap-2 pt-1">
                      <button className={btn} onClick={() => addColumn(h.side)}>Додати колонку</button>
                      {other && <button className={btn} onClick={() => setLayout(prev => (prev ? { ...prev, [other.side]: s } : prev))}>Так само на іншому боці</button>}
                    </div>
                  </fieldset>
                );
              })}
            </div>

            {others.length > 0 && (
              <label className="flex items-center gap-2">
                Взяти колонки з опису
                <select className="border rounded px-2 py-1" value="" onChange={e => { const l = savedLayout(e.target.value); if (l) setLayout(l); }}>
                  <option value="">виберіть</option>
                  {others.map(c => <option key={c} value={c}>{c}</option>)}
                </select>
              </label>
            )}

            {!valid && <div className="text-rose-700">Вкажіть, у якій колонці назва справи.</div>}
            {preview && (
              <div className="overflow-x-auto">
                <table className="w-full">
                  <thead className="text-xs text-slate-500 text-left">
                    <tr>{fields.map(c => <th key={c.i} className="py-1 pr-3">{c.label}</th>)}</tr>
                  </thead>
                  <tbody>
                    {preview.rows.map((r, k) => (
                      <tr key={k} className="border-t align-top">
                        {fields.map(c => <td key={c.i} className="py-1 pr-3">{r.answers[c.i]}</td>)}
                      </tr>
                    ))}
                  </tbody>
                </table>
                {preview.rows.length === 0 && <div className="text-slate-600">На цій сторінці справ немає.</div>}
              </div>
            )}
          </>
        )}
        <div className="flex gap-2">
          <button onClick={save} disabled={!valid} className="px-3 py-1.5 text-sm rounded bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50">Зберегти колонки</button>
          <button onClick={onClose} className={btn}>Скасувати</button>
        </div>
      </div>
    </div>
  );
};
