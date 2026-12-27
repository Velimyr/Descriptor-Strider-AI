// Розділи сайту, крім самої перевірки: бали, рейтинг, прогрес, правила, профіль.
import React, { useEffect, useState } from 'react';
import { LogOut, Trash2 } from 'lucide-react';
import { AI_RULES } from '../lib/aiRules';
import { AnswerKind, Keywords, Me, Profile, api } from './api';
import { Journey } from './Scene';
import { ThemePicker } from './theme';

const NUM = new Intl.NumberFormat('uk-UA', { maximumFractionDigits: 2 });
export const num = (n: number) => NUM.format(n);
export const signed = (n: number) => (n > 0 ? `+${num(n)}` : n < 0 ? `−${num(-n)}` : '0');

const MONTHS = ['січень', 'лютий', 'березень', 'квітень', 'травень', 'червень', 'липень', 'серпень', 'вересень',
  'жовтень', 'листопад', 'грудень'];
const monthName = (m: string) => `${MONTHS[Number(m.slice(5)) - 1]} ${m.slice(0, 4)}`;

export function useLoad<T>(fn: () => Promise<T>, deps: any[] = []) {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState('');
  const [again, setAgain] = useState(0);
  useEffect(() => {
    let live = true;
    setError('');
    fn().then(d => live && setData(d), e => live && setError(e.message));
    return () => { live = false; };
  }, [...deps, again]);
  return { data, setData, error, retry: () => setAgain(again + 1) };
}

export function Wait({ error, retry }: { error: string; retry: () => void }) {
  if (!error) return <p className="muted">Завантажую…</p>;
  return (
    <div>
      <p className="error" role="alert">{error}</p>
      <button className="btn" onClick={retry}>Спробувати ще раз</button>
    </div>
  );
}

// ---------- бали ----------

const KIND: Record<AnswerKind, string> = { ok: 'усе вірно', edit: 'виправлення', no_case: 'це не справа', skip: 'пропуск' };

export function PointsScreen({ me }: { me: Me | null }) {
  const { data, error, retry } = useLoad(api.points);
  return (
    <>
      <h1>Мої бали</h1>
      {me && (
        <dl className="figures">
          <div><dt>Цього місяця</dt><dd>{num(me.month)}</dd></div>
          <div><dt>Місце цього місяця</dt><dd>{me.month > 0 ? me.rank : '—'}</dd></div>
          <div><dt>Справ сьогодні</dt><dd>{num(me.today)}</dd></div>
          <div><dt>За весь час</dt><dd>{num(me.total)}</dd></div>
        </dl>
      )}
      {!data ? <Wait error={error} retry={retry} /> : (
        <>
          <h2>Ще не підтверджені</h2>
          {data.pending_cases || data.old_pending ? (
            <ul className="plain">
              {data.pending_cases > 0 && (
                <li>За ШІ-перевірку: <b>{signed(data.pending_points)}</b> (справ: {num(data.pending_cases)}). Ще можуть змінитися.</li>
              )}
              {data.old_pending > 0 && <li>За справи старого зразка: <b>{signed(data.old_pending)}</b></li>}
            </ul>
          ) : <p className="muted">Усі ваші бали вже підтверджено.</p>}
          <h2>Останні перевірені справи</h2>
          {data.recent.length === 0 && <p className="muted">Остаточно перевірених справ ще немає.</p>}
          <ul className="recent">
            {data.recent.map((r, i) => (
              <li key={i}>
                <b className={r.points < 0 ? 'minus' : 'plus'}>{signed(r.points)}</b>
                <div>
                  <p>{r.title}{r.number && `, № ${r.number}`} <span className="muted">– {KIND[r.kind]}{r.damage !== null && `, шкода ${signed(r.damage)}`}</span></p>
                  {!r.is_case && r.kind !== 'no_case' && <p className="muted">Картинку визнано «не справою».</p>}
                  {r.is_case && r.kind === 'no_case' && <p className="muted">Це все-таки була справа.</p>}
                  {r.diffs.map((d, j) => (
                    <dl className="diff" key={j}>
                      <dt>{d.label}</dt>
                      <dd>у вас: <i>{d.mine || 'порожньо'}</i></dd>
                      <dd>у підсумку: <mark>{d.final || 'порожньо'}</mark></dd>
                    </dl>
                  ))}
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
      <p><a href="#/rules">За що нараховують і знімають бали</a></p>
    </>
  );
}

// ---------- рейтинг ----------

export function RatingScreen({ me }: { me: Me | null }) {
  const [month, setMonth] = useState('');
  const { data, error, retry } = useLoad(() => api.rating(month), [month]);
  const listed = !!me && !!data?.top.some(t => t.name === me.name);
  const isCurrent = !!data && (!month || month === data.months[0] || !data.months.includes(month));
  // Поточного місяця ще може не бути в списку, якщо ніхто не набрав балів.
  const options = data ? Array.from(new Set([data.month, ...data.months])).sort().reverse() : [];
  return (
    <>
      <div className="head">
        <h1>Рейтинг</h1>
        {options.length > 0 && (
          <select aria-label="Місяць" value={month || data!.month} onChange={e => setMonth(e.target.value)}>
            {options.map(m => <option key={m} value={m}>{monthName(m)}</option>)}
          </select>
        )}
      </div>
      {!data ? <Wait error={error} retry={retry} /> : data.top.length === 0 ? (
        <p className="muted">Цього місяця балів ще ніхто не набрав. Перше місце вільне.</p>
      ) : (
        <>
          <ol className="rating">
            {data.top.map((t, i) => (
              <li key={i} className={`${i < 3 ? 'top' : ''}${me && t.name === me.name ? ' mine' : ''}`}>
                <span className="place">{i + 1}</span>
                <span className="name">
                  {t.sign && <i className="sign">{t.sign}</i>}{t.name}{me && t.name === me.name && <em>ви</em>}
                  {t.title && <small>🏆 переможець: {t.title}</small>}
                </span>
                <b>{num(t.points)}</b>
              </li>
            ))}
          </ol>
          {me && !listed && isCurrent && me.month > 0 && <p>Ваше місце: <b>{me.rank}</b>, балів: <b>{num(me.month)}</b></p>}
          <p className="muted">Учасників: {num(data.total)}. Рейтинг оновлюється раз на кілька хвилин.</p>
        </>
      )}
    </>
  );
}

// ---------- прогрес ----------

export function ProgressScreen() {
  const { data, error, retry } = useLoad(api.progress);
  if (!data) return <><h1>Прогрес</h1><Wait error={error} retry={retry} /></>;
  const { fund } = data;
  const pct = fund.total ? Math.round((fund.done / fund.total) * 1000) / 10 : 0;
  return (
    <>
      <h1>Прогрес</h1>
      <section className="fund">
        <div className="told">
          <p>Фонд {fund.number}: готово описів</p>
          <p className="big">{num(fund.done)} <span>з {num(fund.total)}</span></p>
          <p>
            {num(pct)}%.{' '}
            {fund.remaining === 0 ? 'Фонд завершено.' : !fund.eta_from ? 'Дати завершення поки не видно: замало перевірених справ.'
              : fund.eta_from === fund.eta_to ? `За нинішнього темпу завершимо ${fund.eta_from}.`
                : `За нинішнього темпу завершимо між ${fund.eta_from} і ${fund.eta_to}.`}
          </p>
        </div>
        <Journey pct={pct} />
      </section>
      <h2>Описи в роботі</h2>
      {data.open.length === 0 && <p className="muted">Зараз відкритих описів немає.</p>}
      <ul className="opysy">
        {data.open.map(d => (
          <li key={d.name}>
            <span>{d.name}</span>
            <span className="muted">{num(d.done)} з {num(d.total)}</span>
            <div className="bar"><i style={{ width: `${d.pct}%` }} /></div>
          </li>
        ))}
      </ul>
    </>
  );
}

// ---------- правила ----------

export function RulesScreen() {
  return (
    <>
      <h1>Правила і бали</h1>
      <ol className="rules">
        {AI_RULES.map(r => <li key={r.title}><h2>{r.title}</h2><p>{r.text}</p></li>)}
      </ol>
    </>
  );
}

// ---------- профіль ----------

function KeywordsBlock({ notify }: { notify: (t: string, tone?: 'ok' | 'warn') => void }) {
  const { data, setData, error, retry } = useLoad<Keywords>(api.keywords);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const run = async (fn: () => Promise<Keywords>, done: (k: Keywords) => void) => {
    setBusy(true);
    setProblem('');
    try {
      const k = await fn();
      setData(k);
      done(k);
    } catch (e: any) {
      setProblem(e.message);
    } finally {
      setBusy(false);
    }
  };
  const add = (e: any) => {
    e.preventDefault();
    run(() => api.addKeywords(text.split(/[,;\n]/).map(v => v.trim()).filter(Boolean)), k => {
      setText('');
      notify(k.matched ? `Збережено. Знайдено справ зі збігом: ${k.matched}. Бот надішле їх у Telegram` : 'Збережено');
    });
  };
  return (
    <section>
      <h2>Ключові слова</h2>
      <p>
        Додайте прізвище чи назву села, і бот напише вам, коли вони трапляться в перевіреній справі. Кожні 100 балів
        за місяць вмикають один блок слів.
      </p>
      {!data ? <Wait error={error} retry={retry} /> : (
        <>
          <ul className="words">
            {data.blocks.map(b => (
              <li key={b.id}>
                <span>{b.variants.join(', ')}</span>
                <em>{b.active ? 'працює' : 'чекає на бали'}</em>
                <button aria-label={`Видалити ${b.variants[0]}`} disabled={busy}
                  onClick={() => run(() => api.removeKeywords(b.id), () => notify('Видалено'))}><Trash2 size={18} /></button>
              </li>
            ))}
          </ul>
          <form onSubmit={add} className="row">
            <label className="field">
              <span className="label">Варіанти одного слова через кому, до {data.max}</span>
              <input id="kw" value={text} onChange={e => setText(e.target.value)} placeholder="Кумановка, кумановки, кумановкой" />
            </label>
            <button className="btn" disabled={busy || !text.trim()}>Додати</button>
          </form>
          {problem && <p className="error" role="alert">{problem}</p>}
        </>
      )}
    </section>
  );
}

function ProfileForm({ profile, onSaved, notify }: any) {
  const [p, setP] = useState<Profile>(profile);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const save = async (patch: Partial<Profile>, done: string) => {
    setBusy(true);
    setProblem('');
    try {
      await api.saveProfile(patch);
      setP({ ...p, ...patch });
      notify(done);
      onSaved();
    } catch (e: any) {
      setProblem(e.message);
    } finally {
      setBusy(false);
    }
  };
  const input = (key: 'name' | 'city' | 'region' | 'facebook', label: string, max: number, extra = {}) => (
    <label className="field">
      <span className="label">{label}</span>
      <input id={`p-${key}`} value={p[key]} maxLength={max} onChange={e => setP({ ...p, [key]: e.target.value })} {...extra} />
    </label>
  );
  return (
    <>
      <form onSubmit={e => {
        e.preventDefault();
        save({ name: p.name, city: p.city, region: p.region, facebook: p.facebook }, 'Профіль збережено');
      }}>
        {input('name', 'Ім’я в рейтингу', 32, { required: true })}
        {input('city', 'Місто', 80)}
        {input('region', 'Область', 80)}
        {input('facebook', 'Сторінка у Facebook', 256, { inputMode: 'url', placeholder: 'facebook.com/…' })}
        {problem && <p className="error" role="alert">{problem}</p>}
        <button className="btn main" disabled={busy}>Зберегти</button>
      </form>
      <section>
        <h2>Справи в Telegram</h2>
        <p>{p.paused ? 'Бот зараз не надсилає вам справи сам.' : 'Бот сам надсилає вам справи в Telegram.'} На сайт це не впливає.</p>
        <button className="btn" disabled={busy}
          onClick={() => save({ paused: !p.paused }, p.paused ? 'Бот знову надсилатиме справи' : 'Бот більше не надсилатиме справи сам')}>
          {p.paused ? 'Відновити' : 'Призупинити'}
        </button>
      </section>
    </>
  );
}

export function ProfileScreen({ onSaved, notify, logout }: {
  onSaved: () => void; notify: (t: string, tone?: 'ok' | 'warn') => void; logout?: () => void;
}) {
  const { data, error, retry } = useLoad(api.profile);
  return (
    <>
      <h1>Профіль</h1>
      {data ? <ProfileForm profile={data} onSaved={onSaved} notify={notify} /> : <Wait error={error} retry={retry} />}
      <section style={{ marginTop: 40 }}><ThemePicker /></section>
      <KeywordsBlock notify={notify} />
      <p className="muted">Фото, контакт і ключ Gemini додаються в боті: «Налаштування».</p>
      {logout && <button className="btn quiet" onClick={logout}><LogOut size={18} /> Вийти</button>}
    </>
  );
}
