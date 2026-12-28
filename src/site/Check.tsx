// Екран перевірки: картинка з опису, текст ШІ в полях і ті самі відповіді, що в боті.
import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { Ban, Check as CheckIcon, ExternalLink, Minus, Pencil, Plus, RotateCcw, SkipForward } from 'lucide-react';
import { AnswerKind, AnswerResult, ApiError, SiteCase, api, storage } from './api';
import { wordDiff } from '../lib/wordDiff';
import { canBeEmpty, emptyQuestion, isBlank, isMarkedEmpty, markBlanks, requiredMessage, unmark } from '../lib/emptyField';
import { Scene } from './Scene';
import { openExternal } from './telegram';

// Однакові з ботом відповіді на дію (aiToast* у src/telegram-bot/config.ts).
const DONE: Record<AnswerKind, string> = {
  ok: 'Ви підтвердили справу: усе вірно',
  edit: 'Ви підтвердили справу з виправленнями. Бали зарахуються, коли її перевірять інші',
  no_case: 'Ви відповіли: це не справа',
  skip: 'Справу пропущено',
};
const SAME_TEXT =
  'Ви підтвердили справу. Літери й цифри не змінилися, тож зараховано як «Усе вірно»';
const REFUSED: Record<string, string> = {
  duplicate: 'Ви вже відповіли на цю справу',
  closed: 'Цю справу вже перевірили інші. Відповідь не зарахована',
  stale: 'Хтось щойно змінив цей текст. Ваша відповідь на стару версію не зарахована',
  empty: 'Тексту немає. Внесіть його або натисніть «Це не справа»',
  blank: 'Не всі поля заповнено. Оновіть сторінку й спробуйте ще раз',
  gone: 'Цю справу прибрали з перевірки',
};

const clean = (s: string) => s.trim().replace(/\s+/g, ' ');
const original = (c: SiteCase) => c.fields.map(f => f.orig ?? f.value);

// Незбережені виправлення переживають перезавантаження сторінки. Тримаємо одну чернетку.
const DRAFT_KEY = 'site_draft';
const draftId = (c: SiteCase) => `${c.id}:${c.version}`;
function startValues(c: SiteCase): string[] {
  try {
    const d = JSON.parse(storage.get(DRAFT_KEY) || 'null');
    if (d?.id === draftId(c) && d.values?.length === c.fields.length) return d.values.map(String);
  } catch { /* пошкоджену чернетку ігноруємо */ }
  return c.fields.map(f => f.value);
}

function Field({ field, before, value, onChange, inputRef, disabled, missing }: any) {
  const id = useId();
  const empty = isMarkedEmpty(value);
  const text = unmark(value);
  const was = unmark(before);
  const own = useRef<any>(null);
  const changed = clean(value) !== clean(before);
  // Поле росте разом із текстом: довгу назву видно всю, без внутрішнього гортання.
  useLayoutEffect(() => {
    const el = own.current;
    if (!el) return;
    const fit = () => { el.style.height = 'auto'; el.style.height = `${el.scrollHeight + 2}px`; };
    fit();
    window.addEventListener('resize', fit);
    return () => window.removeEventListener('resize', fit);
  }, [value]);
  return (
    <div className={`field${changed ? ' changed' : ''}${missing ? ' missing' : ''}`}>
      <div className="label">
        <label htmlFor={id}>{field.label}</label>
        {field.comment && <em>на бали не впливає</em>}
      </div>
      <textarea
        ref={el => { own.current = el; if (inputRef) inputRef.current = el; }}
        id={id} rows={1} value={text} placeholder={empty ? 'порожнє' : ''} aria-invalid={missing || undefined} maxLength={2000} disabled={disabled} spellCheck={false}
        autoCapitalize="off" autoCorrect="off"
        onChange={e => {
          const v = e.target.value.replace(/\n/g, ' ');
          // Стерли вписане — повертається позначка, з якою поле прийшло.
          onChange(!v.trim() && isMarkedEmpty(before) ? before : v);
        }}
      />
      {missing && <span className="need">Впишіть текст: це поле не може бути порожнім</span>}
      {changed && was !== text && (
        <span className="before">
          Було: {!was ? 'порожньо' : wordDiff(was, text).before.map((p, i) => (
            <React.Fragment key={i}>{i > 0 && ' '}{p.changed ? <s>{p.text}</s> : p.text}</React.Fragment>
          ))}
        </span>
      )}
    </div>
  );
}

const ZOOMS = [1, 1.35, 1.8, 2.5, 3.5];

function Picture({ c, onShape }: { c: SiteCase; onShape: (tall: boolean) => void }) {
  const [zoom, setZoom] = useState(() => Math.min(ZOOMS.length - 1, Math.max(0, Number(storage.get('site_zoom')) || 0)));
  const [state, setState] = useState<'loading' | 'ok' | 'failed'>('loading');
  const [attempt, setAttempt] = useState(0);
  const change = (d: number) => {
    const z = Math.min(ZOOMS.length - 1, Math.max(0, zoom + d));
    setZoom(z);
    storage.set('site_zoom', String(z));
  };
  return (
    <figure className="picture">
      <div className="view" tabIndex={0} aria-label="Фрагмент опису, можна гортати">
        {state === 'failed' ? (
          <p className="failed">
            Картинка не завантажилась. Відкрийте опис або пропустіть справу.{' '}
            <button className="link" onClick={() => { setState('loading'); setAttempt(attempt + 1); }}>Спробувати ще раз</button>
          </p>
        ) : (
          <img
            key={attempt} src={c.image} alt={`Фрагмент опису ${c.title}`}
            style={{ width: `${ZOOMS[zoom] * 100}%` }} className={state}
            onLoad={e => {
              const i = e.currentTarget as HTMLImageElement;
              onShape(i.naturalHeight > i.naturalWidth * 0.8);
              setState('ok');
            }}
            onError={() => setState('failed')}
          />
        )}
      </div>
      <figcaption>
        <span>{c.title}{c.page && `, стор. ${c.page}`}</span>
        <a href={c.opys_url} target="_blank" rel="noreferrer" onClick={e => openExternal(e, c.opys_url)}>
          Переглянути опис <ExternalLink size={14} />
        </a>
        <span className="zoom">
          <button aria-label="Зменшити картинку" disabled={zoom === 0} onClick={() => change(-1)}><Minus size={18} /></button>
          <button aria-label="Збільшити картинку" disabled={zoom === ZOOMS.length - 1} onClick={() => change(1)}><Plus size={18} /></button>
        </span>
      </figcaption>
    </figure>
  );
}

function CaseCard({ c, busy, error, onAnswer }: {
  key?: string; c: SiteCase; busy: boolean; error: string;
  onAnswer: (kind: AnswerKind, answers?: string[]) => void;
}) {
  const before = original(c);
  const [values, setValues] = useState<string[]>(() => startValues(c));
  const [tall, setTall] = useState(false);
  const [tried, setTried] = useState(false);   // спробували зберегти: показуємо, чого бракує
  const [asking, setAsking] = useState(false); // питаємо, чи незаповнені поля справді порожні
  const form = useRef<any>(null);
  const firstField = useRef<any>(null);
  const edited = values.some((v, i) => clean(v) !== clean(before[i]));
  // Самі лише позначки «порожнє» тексту не міняють: це те саме «Усе вірно».
  const textEdited = values.some((v, i) => clean(unmark(v)) !== clean(unmark(before[i])));
  const hasText = before.some((v, i) => !c.fields[i].comment && unmark(v).trim());

  const update = (next: string[]) => {
    setValues(next);
    setAsking(false);
    storage.set(DRAFT_KEY, JSON.stringify({ id: draftId(c), values: next }));
  };
  const missing = requiredMessage(c.fields, values);
  const question = emptyQuestion(c.fields, values);
  const main = () => {
    if (busy) return;
    if (missing && (edited || hasText)) {
      setTried(true);
      // Перше незаповнене поле може бути за межами екрана.
      requestAnimationFrame(() => form.current?.querySelector('.missing')?.scrollIntoView?.({ block: 'center', behavior: 'smooth' }));
      return;
    }
    if (question && (edited || hasText)) return setAsking(true);
    if (edited) onAnswer('edit', values.map(clean));
    else if (hasText) onAnswer('ok');
  };
  const fillBlank = () => {
    setAsking(false);
    const at = c.fields.findIndex((f, i) => canBeEmpty(f) && isBlank(f, values[i]));
    form.current?.querySelectorAll('textarea')[at]?.focus();
  };
  const focusText = () => {
    // Найчастіше помилка в назві, тож курсор ставимо туди.
    const el = firstField.current;
    el?.focus();
    el?.setSelectionRange(el.value.length, el.value.length);
  };
  const titleIndex = Math.max(0, c.fields.findIndex(f => f.role === 'title'));

  return (
    <div className={`case${tall ? ' tall' : ''}`}
      onKeyDown={e => { if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); main(); } }}>
      <Picture c={c} onShape={setTall} />
      <div className="work" ref={form}>
        <p className="hint">
          {textEdited ? 'Перевірте свої виправлення ще раз і підтвердіть справу.'
            : hasText ? 'Порівняйте текст із картинкою. Помилку виправте просто в полі.'
              : 'ШІ не прочитав цю картинку. Внесіть текст самі або натисніть «Це не справа».'}
        </p>
        {c.fields.map((f, i) => (
          <Field key={i} field={f} before={before[i]} value={values[i]} disabled={busy}
            missing={tried && !canBeEmpty(f) && isBlank(f, values[i])}
            inputRef={i === titleIndex ? firstField : undefined}
            onChange={(v: string) => update(values.map((x, j) => (j === i ? v : x)))} />
        ))}
        {(error || (tried && missing)) && <p className="error" role="alert">{error || missing}</p>}
        {asking && question ? (
          <div className="ask">
            <p role="alert">{question}</p>
            <div className="actions">
              <button className="btn main" disabled={busy}
                onClick={() => onAnswer('edit', markBlanks(c.fields, values.map(clean)))}><CheckIcon size={20} /> Так, порожні. Підтвердити справу</button>
              <button className="btn" disabled={busy} onClick={fillBlank}><Pencil size={18} /> Ні, впишу</button>
            </div>
          </div>
        ) : (
        <div className="actions">
          {edited ? (
            <>
              <button className="btn main" disabled={busy} onClick={main}><CheckIcon size={20} /> {textEdited || !hasText ? 'Зберегти й підтвердити справу' : 'Усе вірно, підтвердити справу'}</button>
              <button className="btn" disabled={busy} onClick={() => update(before)}><RotateCcw size={18} /> Скинути</button>
            </>
          ) : (
            <>
              {hasText && <button className="btn main" disabled={busy} onClick={main}><CheckIcon size={20} /> Усе вірно, підтвердити справу</button>}
              <button className={`btn${hasText ? '' : ' main'}`} disabled={busy} onClick={focusText}>
                <Pencil size={18} /> {hasText ? 'Виправити' : 'Внести текст'}
              </button>
            </>
          )}
          <button className="btn no" disabled={busy} onClick={() => onAnswer('no_case')}><Ban size={18} /> Це не справа</button>
          <button className="btn quiet" disabled={busy} onClick={() => onAnswer('skip')}><SkipForward size={18} /> Пропустити</button>
        </div>
        )}
      </div>
    </div>
  );
}

export function CheckScreen({ current, setCurrent, notify, onAnswered }: {
  current: SiteCase | null | undefined; // undefined — ще не питали, null — справ немає
  setCurrent: (c: SiteCase | null | undefined) => void;
  notify: (text: string, tone?: 'ok' | 'warn') => void;
  onAnswered: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [introSeen, setIntroSeen] = useState(() => !!storage.get('site_intro'));
  const working = useRef(false);

  const load = async () => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    setError('');
    try {
      setCurrent((await api.next()).case);
    } catch (e: any) {
      setError(e.message);
    } finally {
      working.current = false;
      setBusy(false);
    }
  };
  useEffect(() => { if (current === undefined) load(); }, []);

  const answer = async (kind: AnswerKind, answers?: string[]) => {
    if (!current || working.current) return;
    working.current = true;
    setBusy(true);
    setError('');
    try {
      const r: AnswerResult = await api.answer({ case_id: current.id, version: current.version, kind, answers });
      if (r.result === 'empty' || r.result === 'blank') return setError(REFUSED[r.result]);
      if (r.result === 'accepted') {
        const marksOnly = answers?.every((v, i) => clean(unmark(v)) === clean(unmark(original(current)[i])));
        notify(kind !== 'edit' || r.kind !== 'ok' ? DONE[kind] : marksOnly ? DONE.ok : SAME_TEXT);
        if (kind !== 'skip') onAnswered();
      } else {
        notify(REFUSED[r.result], 'warn');
      }
      storage.del(DRAFT_KEY);
      // Після «вже відповіли» сервер наступну не видає: просимо окремо.
      setCurrent(r.result === 'duplicate' ? (await api.next()).case : r.case);
      window.scrollTo({ top: 0 });
    } catch (e: any) {
      setError(e instanceof ApiError ? e.message : 'Не вдалося зберегти. Натисніть ще раз.');
    } finally {
      working.current = false;
      setBusy(false);
    }
  };

  if (current) {
    return (
      <>
        {current.first && !introSeen && (
          <section className="intro">
            <h2>Тепер ми перевіряємо те, що прочитав ШІ</h2>
            <p>
              На картинці фрагмент опису, поруч текст до нього. Помилок немає – «Усе вірно». Є помилка – виправте її
              в полі й збережіть. На картинці немає справи – «Це не справа».
            </p>
            <p>Кожна виправлена літера – 1 бал. Усі деталі в розділі <a href="#/rules">Правила</a>.</p>
            <button className="btn" onClick={() => { storage.set('site_intro', '1'); setIntroSeen(true); }}>Зрозуміло</button>
          </section>
        )}
        <CaseCard key={draftId(current)} c={current} busy={busy} error={error} onAnswer={answer} />
      </>
    );
  }
  if (busy || error) {
    return (
      <section className="empty">
        {busy ? <p>Шукаю справу…</p> : (
          <>
            <p className="error" role="alert">{error}</p>
            <button className="btn main" onClick={load}>Спробувати ще раз</button>
          </>
        )}
      </section>
    );
  }
  return (
    <section className="nothing">
      <div className="pic"><Scene /></div>
      <div>
        <h1>Поки що це всі справи</h1>
        <p>Дякуємо! Ви перевірили все, що було для вас. Нові справи з’являться, коли відкриють наступний опис.</p>
        <p className="muted">Справи старого зразка, якщо вони ще є, видає бот.</p>
        <button className="btn main" onClick={load}>Перевірити, чи є нові</button>
      </div>
    </section>
  );
}
