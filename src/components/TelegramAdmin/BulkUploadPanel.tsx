// Підвкладка «Підготовка справ»: адмін вибирає теку з PDF і файлами ШІ, адмінка складає пари,
// перевіряє їх і заливає описи чергою. Нові описи лишаються прихованими.
import React, { useEffect, useMemo, useRef, useState } from 'react';
import * as pdfjs from 'pdfjs-dist';
import { AdminUnauthorizedError, NetworkError, tgApi } from '../../services/telegramApi';
import { AiTextFile, isCommentLabel, matchColumns, missingFields, parseAiTextFile, pickAnswers, planFields } from '../../lib/aiTextFile';
import { caseText, fundOpys, type AiLayer } from '../../lib/aiZones';
import { baseState, bulkCases, keyFromName, layerOf, remaining, type BulkCase, type InBase } from '../../lib/bulkUpload';
import { cropCase, renderPageToDataUrl } from '../../lib/caseImage';
import { savedLayout } from '../../lib/opysColumns';
import { AiFieldsTable } from './AiFieldsTable';
import { ColumnsEditor } from './ColumnsEditor';

type Status = 'ready' | 'blocked' | 'columns' | 'running' | 'done' | 'stopped' | 'error';

interface Item {
  code: string;            // «442-369»
  archive: string;
  json: File;
  data: AiTextFile | null;
  hasRows: boolean;        // є рядки з координатами: колонки можна вказати
  cases: number;
  doubt: number;
  pdf: File | null;
  picked: boolean;
  status: Status;
  note: string;
  done: number;
}

const STATUS: Record<Status, [string, string]> = {
  ready: ['готовий', 'text-slate-700'],
  blocked: ['не заливаємо', 'text-slate-500'],
  columns: ['вкажіть колонки', 'text-amber-800'],
  running: ['заливаю', 'text-indigo-700'],
  done: ['залито', 'text-emerald-700'],
  stopped: ['зупинено', 'text-amber-800'],
  error: ['помилка', 'text-rose-700'],
};

// Прочитати файл опису з колонками, які для нього вказано.
function readItem(text: string): Pick<Item, 'data' | 'cases' | 'doubt' | 'note' | 'hasRows'> {
  const out = { data: null as AiTextFile | null, cases: 0, doubt: 0, note: '', hasRows: false };
  try {
    const data = parseAiTextFile(text, savedLayout);
    const cases = bulkCases(layerOf('', data, [], []));
    out.hasRows = !!data.layout;
    out.cases = cases.length;
    out.doubt = cases.filter(c => c.items.some(x => x.box.aiDoubt)).length;
    const titles = data.columns.find(c => c.role === 'title')?.filled || 0;
    if (cases.length === 0) out.note = 'у файлі немає справ';
    else if (!data.needColumns && titles < cases.length / 2) {
      out.note = titles === 0 ? 'у файлі не знайдено назв справ, лише номери' : `назви є лише у ${titles} справ із ${cases.length}`;
    } else out.data = data;
  } catch (e: any) {
    out.note = e.message;
  }
  return out;
}

// Опис заливати не можна, і повторна спроба цього не змінить.
class Refused extends Error {}

const btn = 'px-3 py-1.5 text-sm rounded border bg-white hover:bg-slate-50 disabled:opacity-50';

export const BulkUploadPanel: React.FC = () => {
  const [items, setItems] = useState<Item[]>([]);
  const [pdfs, setPdfs] = useState<Map<string, File>>(new Map());
  const [base, setBase] = useState<InBase[]>([]);
  const [archive, setArchive] = useState('');
  const [needed, setNeeded] = useState(2);
  const [show, setShow] = useState<boolean[]>([]);
  const [score, setScore] = useState<boolean[]>([]);
  const [reading, setReading] = useState('');
  const [running, setRunning] = useState(false);
  const [msg, setMsg] = useState('');
  const [editing, setEditing] = useState<Item | null>(null);
  const stopRef = useRef(false);
  const lockRef = useRef(false);
  const touchedRef = useRef(false);   // адмін сам змінив поля — більше не підставляємо

  useEffect(() => {
    if (!running) return;
    const warn = (e: BeforeUnloadEvent) => e.preventDefault();
    window.addEventListener('beforeunload', warn);
    // Щоб комп'ютер не заснув посеред черги. Браузер знімає блокування, коли вкладку
    // сховано, тож просимо ще раз, коли її знову відкрили.
    let lock: any = null;
    let off = false;
    const awake = async () => {
      if (off || document.visibilityState !== 'visible') return;
      const got = await (navigator as any).wakeLock?.request('screen').catch(() => null);
      if (off) void got?.release();
      else lock = got;
    };
    void awake();
    document.addEventListener('visibilitychange', awake);
    return () => {
      off = true;
      window.removeEventListener('beforeunload', warn);
      document.removeEventListener('visibilitychange', awake);
      void lock?.release();
    };
  }, [running]);

  const loadBase = async () => setBase((await tgApi.descriptionRegistry()).descriptions);

  // Після перезапуску показуємо, які описи залито не до кінця.
  useEffect(() => {
    loadBase().catch(() => {});
  }, []);

  const patch = (code: string, p: Partial<Item>) => setItems(prev => prev.map(i => (i.code === code ? { ...i, ...p } : i)));
  const archiveOf = (i: Item) => archive.trim() || i.archive;
  const keyOf = (i: Item) => {
    const [fund, opys] = i.code.split('-');
    return { archive: archiveOf(i), fund, opys };
  };

  // Стан рядка: чого бракує або що вже є в базі.
  const stateOf = (i: Item): { status: Status; note: string } => {
    if (i.status !== 'ready') return { status: i.status, note: i.note };
    if (!i.data) return { status: 'blocked', note: i.note };
    if (!i.pdf) return { status: 'blocked', note: 'немає PDF цього опису' };
    if (!archiveOf(i)) return { status: 'blocked', note: 'впишіть архів' };
    const s = baseState(keyOf(i), base);
    if (s.block) return { status: 'blocked', note: s.block };
    if (i.data.needColumns) return { status: 'columns', note: 'Невідомо, де яка колонка в цьому описі' };
    return { status: 'ready', note: s.resume ? `у базі вже є ${s.resume}, заллємо решту` : '' };
  };

  // Галочки за замовчуванням: поля, які десь заповнено.
  const defaults = (all: Item[]) => {
    const cols = all.find(i => i.data)?.data?.columns;
    if (!cols || touchedRef.current) return;
    setShow(cols.map((_, c) => all.some(i => (i.data?.columns[c].filled || 0) > 0)));
    setScore(cols.map(c => !isCommentLabel(c.label)));
  };

  const columnsSaved = async (item: Item) => {
    setEditing(null);
    const fresh = { ...item, ...readItem(await item.json.text()), status: 'ready' as Status };
    const all = items.map(i => (i.code === item.code ? fresh : i));
    setItems(all);
    defaults(all);
  };

  // Поля, яких у таблиці цього опису немає, учасникам не показуємо.
  const showFor = (i: Item) =>
    show.map((v, c) => v && ((i.data?.has?.[c] ?? true) || !items.some(x => (x.data?.columns[c].filled || 0) > 0)));

  const addFiles = async (list: FileList | null) => {
    const files = [...(list || [])].filter(f => !f.name.startsWith('.'));
    if (files.length === 0 || lockRef.current) return;
    lockRef.current = true;
    setMsg('');
    try {
      const nextPdfs = new Map(pdfs);
      let strange = 0;
      for (const f of files.filter(x => /\.pdf$/i.test(x.name))) {
        const code = fundOpys(f.name);
        if (code) nextPdfs.set(code, f);
        else strange++;
      }
      const next = new Map<string, Item>(items.map(i => [i.code, i] as [string, Item]));
      const jsons = files.filter(f => /\.json$/i.test(f.name));
      let skipped = 0;
      const twice: string[] = [];
      const seen = new Set<string>();
      for (const [n, f] of jsons.entries()) {
        setReading(`Читаю файли: ${n + 1} із ${jsons.length}`);
        let raw: any;
        const text = await f.text();
        try { raw = JSON.parse(text); } catch { raw = null; }
        const key = keyFromName(String(raw?.fail_commons || ''));
        // У теці можуть лежати й інші .json — описом вважаємо лише файл зі своїм PDF і справами.
        if (!key || !Array.isArray(raw?.spravy)) { skipped++; continue; }
        const code = `${key.fund}-${key.opys}`;
        if (seen.has(code)) { twice.push(code); continue; }
        seen.add(code);
        if (['running', 'done'].includes(next.get(code)?.status || '')) continue;
        const item: Item = { code, archive: key.archive, json: f, pdf: null, picked: true, status: 'ready', done: 0, ...readItem(text) };
        next.set(code, item);
      }
      const all: Item[] = [...next.values()]
        .map(i => ({ ...i, pdf: (nextPdfs.get(i.code) as File | undefined) || i.pdf }))
        .sort((a, b) => a.code.localeCompare(b.code, 'uk', { numeric: true }));
      setReading('Перевіряю, що вже є в базі');
      await loadBase();
      setPdfs(nextPdfs);
      setItems(all);
      defaults(all);
      setMsg([
        skipped ? `Файлів .json іншого формату пропущено: ${skipped}.` : '',
        strange ? `PDF, у назві яких немає фонду й опису: ${strange}. Назвіть їх, наприклад, «f.0442op.0369.pdf».` : '',
        twice.length ? `Опис трапився у двох файлах, узято перший: ${twice.join(', ')}.` : '',
      ].filter(Boolean).join('\n'));
    } catch (e: any) {
      setMsg(`❌ ${e.message}`);
    } finally {
      setReading('');
      lockRef.current = false;
    }
  };

  const states = items.map(i => ({ i, ...stateOf(i) }));
  const queue = states.filter(s => s.i.picked && ['ready', 'stopped', 'error'].includes(s.status) && s.i.data && s.i.pdf).map(s => s.i);
  const queueCases = queue.reduce((n, i) => n + i.cases - i.done, 0);
  const unfinished = base.filter(b => b.mode === 'ai_check' && !b.purgedAt && b.totalCases < (b.expectedCases || 0));
  const lonePdfs = [...pdfs.keys()].filter(k => !items.some(i => i.code === k));

  // Поля однакові для всіх описів: у файлів цього формату ті самі колонки.
  const fields = useMemo(() => {
    const data = items.map(i => i.data).filter((d): d is AiTextFile => !!d);
    if (data.length === 0) return null;
    return {
      columns: data[0].columns.map((c, k) => ({ ...c, filled: data.reduce((n, d) => n + d.columns[k].filled, 0) })),
      texts: data.flatMap(d => d.texts.filter(t => !t.skip)),
    };
  }, [items]);

  const uploadOne = async (item: Item, onCase: () => void): Promise<'done' | 'stopped'> => {
    const key = keyOf(item);
    const shown = showFor(item);
    const layer: AiLayer = layerOf(item.json.name, item.data!, shown, score);
    const cases = bulkCases(layer);
    const st = await tgApi.descriptionUploadStatus(key.archive, key.fund, key.opys);
    if (st.purged) throw new Refused('опис уже розпізнано й видалено з бази');
    if (st.mode && st.mode !== 'ai_check') throw new Refused('опис уже в боті в старому режимі');
    const todo = remaining(cases, st);
    if (!todo) throw new Refused('у боті вже є інші справи цього опису. Щоб не було дублікатів, долийте решту вручну у вкладці «Старий формат заливки справ»');
    let done = cases.length - todo.length;
    patch(item.code, { done });
    if (todo.length === 0) {
      if (st.expectedCases !== null && st.expectedCases !== st.total) await tgApi.expectCases((await tgApi.prepareDescription(key, 'ai_check', null)).id, st.total);
      return 'done';
    }

    const task = pdfjs.getDocument({ data: new Uint8Array(await item.pdf!.arrayBuffer()) });
    try {
      const doc = await task.promise;
      const want = item.data!.pdfPages;
      if (want && want !== doc.numPages) {
        throw new Refused(`тексти зроблено з PDF на ${want} стор., а в цьому ${doc.numPages}. Зони лягли б не туди`);
      }
      const r = await tgApi.prepareDescription(key, 'ai_check', st.total === 0 ? needed : null);
      if (r.spare_texts > 0) throw new Refused('в описі вже є ШІ-тексти без справ. Приберіть їх у вкладці «Управління завантаженими описами»');
      // Поки в базі менше справ, ніж тут записано, опис не ввімкнути.
      if (st.expectedCases !== cases.length || st.total === 0) await tgApi.expectCases(r.id, cases.length);
      let columns: number[];
      if (r.questions.length === 0 || st.total === 0) {
        const { columns: c, ...settings } = planFields(layer.columns, shown, score);
        await tgApi.saveAiSettings(r.id, settings);
        columns = c;
      } else {
        const missing = missingFields(layer.columns, r.questions);
        if (missing.length > 0) throw new Refused(`у файлі немає полів, які вже є в описі: ${missing.join(', ')}`);
        columns = matchColumns(layer.columns, r.questions);
      }

      // Справи йдуть за сторінками, тож пам'ятаємо лише кілька останніх.
      const cache = new Map<number, string>();
      const getPage = async (p: number, fresh = false) => {
        if (fresh || !cache.has(p)) {
          cache.delete(p);
          cache.set(p, await renderPageToDataUrl(doc, p, 'print'));
          if (cache.size > 3) cache.delete(cache.keys().next().value!);
        }
        return cache.get(p)!;
      };
      for (const c of todo) {
        if (stopRef.current) return 'stopped';
        const r = await uploadCase(item, key, layer, c, columns, await cropCase(c.items, getPage));
        patch(item.code, { done: ++done, note: '' });
        if (!r.duplicate) onCase();   // повтор — не поступ, інакше спроби могли б іти без кінця
      }
      // Звіряємо з базою, а не з власним лічильником.
      const after = await tgApi.descriptionUploadStatus(key.archive, key.fund, key.opys);
      if (remaining(cases, after)?.length !== 0) throw new Error(`у базі ${after.total} справ, а має бути ${cases.length}`);
      return 'done';
    } finally {
      await task.destroy();
    }
  };

  const uploadCase = (item: Item, key: ReturnType<typeof keyOf>, layer: AiLayer, c: BulkCase, columns: number[], imageBase64: string) => {
    const text = caseText(layer, c.items.map(({ page, box }) => ({ page, zone: box })));
    const pages = [...new Set(c.items.map(x => x.page))];
    return tgApi.uploadCase({
      ...key,
      imageBase64,
      mime: 'image/jpeg',
      sourcePdf: item.pdf!.name,
      page: pages.length > 1 ? pages.join(',') : pages[0],
      bbox: { groupId: c.gid, parts: c.items.map(({ page, box: { ai: _ai, aiDoubt: _doubt, ...box } }) => ({ page, ...box })) },
      mode: 'ai_check',
      ord: c.ord,
      aiText: text
        ? { answers: pickAnswers(text.answers, columns), page: text.page, box: text.box, link: text.doubt ? 'weak' : 'manual' }
        : undefined,
    });
  };

  const run = async () => {
    if (lockRef.current || queue.length === 0) return;
    if (!Number.isInteger(needed) || needed < 1 || needed > 10) return setMsg('❌ Кількість перевірок має бути від 1 до 10.');
    if (!show.some((v, i) => v && score[i])) return setMsg('❌ Не вибрано жодного поля, за яке дають бали.');
    if (!window.confirm(`Залити описів: ${queue.length}, справ: ${queueCases}?\n\nУчасники побачать кожен опис лише після того, як ви його ввімкнете.`)) return;
    lockRef.current = true;
    stopRef.current = false;
    setRunning(true);
    setMsg('');
    let ok = 0;
    let failed = 0;
    let inRow = 0;   // помилки поспіль: схоже, що проблема не в описі, а в мережі чи сервері
    try {
      for (const item of queue) {
        if (stopRef.current) break;
        patch(item.code, { status: 'running', note: '' });
        let error = '';
        // Нова спроба сама бачить, що вже залито, і продовжує з того місця. Здаємося
        // після трьох невдач поспіль, між якими не залилося жодної справи.
        for (let fails = 0; fails < 3; ) {
          try {
            const r = await uploadOne(item, () => { fails = 0; });
            patch(item.code, { status: r, note: '' });
            if (r === 'done') ok++;
            error = '';
            break;
          } catch (e: any) {
            if (e instanceof AdminUnauthorizedError) {
              patch(item.code, { status: 'stopped', note: '' });
              setMsg('❌ Вхід в адмінку завершився, чергу зупинено. Оновіть сторінку, увійдіть і виберіть ту саму теку: залиті справи не повторяться.');
              return;
            }
            // Немає зв'язку — це не помилка опису: чекаємо, скільки треба, і продовжуємо.
            if (e instanceof NetworkError) {
              patch(item.code, { note: 'Немає зв’язку. Чекаю й продовжу сам.' });
              for (let t = 0; t < 10 && !stopRef.current; t++) await new Promise(res => setTimeout(res, 500));
              if (!stopRef.current) continue;
              patch(item.code, { status: 'stopped', note: '' });
              error = '';
              break;
            }
            error = e?.message || String(e);
            fails++;
            if (stopRef.current || e instanceof Refused) break;
            await new Promise(res => setTimeout(res, 3000 * fails));
          }
        }
        if (error) {
          failed++;
          patch(item.code, { status: 'error', note: error });
          if (++inRow === 3) {
            setMsg('❌ Три описи поспіль не залилися, чергу зупинено. Натисніть «Залити» ще раз, коли причину усунуто: залиті справи не повторяться.');
            return;
          }
        } else inRow = 0;
      }
      setMsg(
        `${failed ? '⚠' : '✅'} Залито описів: ${ok}.${failed ? ` З помилкою: ${failed}.` : ''}${stopRef.current ? ' Чергу зупинено.' : ''}\n` +
          'Далі – «Управління завантаженими описами»: звірте сумнівні справи й увімкніть описи.'
      );
    } finally {
      setRunning(false);
      lockRef.current = false;
      loadBase().catch(() => {});
    }
  };

  const picker = (label: string, folder: boolean) => (
    <label className={`${btn} cursor-pointer ${running || reading ? 'opacity-50 pointer-events-none' : ''}`}>
      {label}
      <input
        type="file"
        multiple
        className="hidden"
        {...(folder ? ({ webkitdirectory: '' } as any) : { accept: '.pdf,.json' })}
        onChange={e => {
          const list = e.target.files;
          void addFiles(list).finally(() => { e.target.value = ''; });
        }}
      />
    </label>
  );

  return (
    <div className="space-y-4 text-sm">
      <p className="text-slate-600 max-w-3xl">
        Виберіть теку, де лежать PDF описів і файли .json з розпізнаними справами. Пари складаються за номером фонду й опису.
        PDF і .json можна додати й окремо, з різних тек. Якщо біля опису написано «вкажіть колонки», натисніть «Колонки» й покажіть їх на сторінці.
      </p>
      {!running && unfinished.length > 0 && (
        <div className="border border-amber-300 bg-amber-50 text-amber-900 rounded p-3 max-w-3xl">
          <div className="font-medium">Ці описи залито не до кінця:</div>
          {unfinished.map(b => <div key={`${b.archive}|${b.fund}|${b.opys}`}>{b.archive} {b.fund}-{b.opys}: {b.totalCases} із {b.expectedCases} справ</div>)}
          <div className="mt-1">Виберіть ті самі файли й натисніть «Залити вибрані». Заллються лише справи, яких бракує.</div>
        </div>
      )}
      <div className="flex flex-wrap items-center gap-2">
        {picker('Вибрати теку', true)}
        {picker('Додати файли', false)}
        {reading && <span className="text-indigo-700">{reading}</span>}
      </div>

      {items.length > 0 && (
        <>
          <div className="flex flex-wrap gap-4 items-end">
            <label>
              <span className="block text-xs text-slate-500">Архів</span>
              <input value={archive} disabled={running} placeholder={items[0].archive || 'ЦДІАК'} onChange={e => setArchive(e.target.value)} className="border rounded px-2 py-1 w-40" />
            </label>
            <label>
              <span className="block text-xs text-slate-500">Скільки людей мають підтвердити справу</span>
              <input type="number" min={1} max={10} value={needed} disabled={running} onChange={e => setNeeded(Number(e.target.value))} className="border rounded px-2 py-1 w-24" />
            </label>
          </div>
          {fields && show.length > 0 && !running && (
            <details>
              <summary className="cursor-pointer">Поля й бали, однакові для всіх описів</summary>
              <AiFieldsTable columns={fields.columns} texts={fields.texts} show={show} score={score} onShow={v => { touchedRef.current = true; setShow(v); }} onScore={v => { touchedRef.current = true; setScore(v); }} />
            </details>
          )}

          <div className="flex flex-wrap items-center gap-2">
            {running ? (
              <button onClick={() => { stopRef.current = true; setMsg('Зупиняю після поточної справи.'); }} className={btn}>Зупинити</button>
            ) : (
              <button onClick={run} disabled={queue.length === 0 || !!reading} className="px-3 py-1.5 text-sm rounded bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-50">
                Залити вибрані: {queue.length} описів, {queueCases} справ
              </button>
            )}
            {running && <span className="text-slate-600">Не закривайте цю вкладку браузера. Якщо закриєте, виберіть теку знову: залиті справи не повторяться.</span>}
          </div>

          <table className="w-full">
            <thead className="text-xs text-slate-500 text-left">
              <tr>
                <th className="py-1 w-8">
                  <input
                    type="checkbox"
                    aria-label="Вибрати всі"
                    disabled={running}
                    checked={items.every(i => i.picked)}
                    onChange={e => setItems(prev => prev.map(i => ({ ...i, picked: e.target.checked })))}
                  />
                </th>
                <th>Опис</th><th>Справ</th><th>Звірити</th><th>Стан</th><th></th>
              </tr>
            </thead>
            <tbody>
              {states.map(({ i, status, note }) => (
                <tr key={i.code} className="border-t align-top">
                  <td className="py-1.5">
                    <input
                      type="checkbox"
                      aria-label={`Заливати ${i.code}`}
                      disabled={running || ['blocked', 'columns', 'done'].includes(status)}
                      checked={i.picked && status !== 'blocked' && status !== 'columns'}
                      onChange={e => patch(i.code, { picked: e.target.checked })}
                    />
                  </td>
                  <td className="py-1.5 pr-3">
                    <div className="font-medium">{archiveOf(i)} {i.code}</div>
                    {!!i.data?.notes?.length && (
                      <details className="text-xs text-slate-600">
                        <summary className="cursor-pointer">Що у файлі</summary>
                        {i.data.notes.map(n => <div key={n} className="mt-1 max-w-2xl">{n}</div>)}
                      </details>
                    )}
                  </td>
                  <td className="py-1.5 pr-3">{i.cases || ''}</td>
                  <td className={`py-1.5 pr-3 ${i.doubt ? 'text-amber-800' : ''}`}>{i.data ? i.doubt : ''}</td>
                  <td className={`py-1.5 ${STATUS[status][1]}`}>
                    {STATUS[status][0]}
                    {i.done > 0 && status !== 'done' && ` ${i.done} із ${i.cases}`}
                    {note && <div className="text-xs">{note}</div>}
                  </td>
                  <td className="py-1.5">
                    {i.hasRows && status !== 'done' && i.done === 0 && (
                      <button onClick={() => setEditing(i)} disabled={running} className={btn}>Колонки</button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
      {editing && <ColumnsEditor key={editing.code} code={editing.code} json={editing.json} pdf={editing.pdf} onClose={() => setEditing(null)} onSaved={() => void columnsSaved(editing)} />}
      {lonePdfs.length > 0 && <div className="text-xs text-slate-600">PDF без файлу ШІ: {lonePdfs.join(', ')}</div>}
      {msg && <div className="whitespace-pre-wrap">{msg}</div>}
    </div>
  );
};
