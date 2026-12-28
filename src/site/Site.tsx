// Сайт Блукача: та сама перевірка, бали й рейтинг, що й у боті. Вхід лише через бота.
import React, { useEffect, useRef, useState } from 'react';
import { BookOpen, ChartNoAxesColumn, CircleUser, ScanText, Star, Swords, Trophy } from 'lucide-react';
import { ApiError, Me, SiteCase, api, session, setOnExpired } from './api';
import { CheckScreen } from './Check';
import { Login } from './Login';
import { PointsScreen, ProfileScreen, ProgressScreen, RatingScreen, RulesScreen, num } from './Sections';
import { HpBar, VillainScreen } from './Villain';
import { Mark, Scene } from './Scene';
import { inTelegram, initData, setupTelegram } from './telegram';
import { ThemeButton, setupTheme } from './theme';
import './site.css';

setupTheme();

// short — підпис для вузького меню на телефоні.
const PAGES: Array<{ id: string; label: string; short?: string; icon: typeof Star }> = [
  { id: 'check', label: 'Перевірка', icon: ScanText },
  { id: 'villain', label: 'Архівний поганець', short: 'Поганець', icon: Swords },
  { id: 'points', label: 'Бали', icon: Star },
  { id: 'rating', label: 'Рейтинг', icon: Trophy },
  { id: 'progress', label: 'Прогрес', icon: ChartNoAxesColumn },
  { id: 'rules', label: 'Правила', icon: BookOpen },
  { id: 'profile', label: 'Профіль', icon: CircleUser },
];
const pageFromHash = () => {
  const id = window.location.hash.replace(/^#\/?/, '');
  return PAGES.some(p => p.id === id) ? id : 'check';
};

function NameForm({ onSaved }: { onSaved: () => void }) {
  const [name, setName] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  return (
    <form className="empty" onSubmit={async e => {
      e.preventDefault();
      setBusy(true);
      setError('');
      try { await api.saveProfile({ name }); onSaved(); } catch (x: any) { setError(x.message); setBusy(false); }
    }}>
      <h2>Як вас показувати в рейтингу?</h2>
      <label className="field">
        <span className="label">Ім’я або псевдонім</span>
        <input id="new-name" value={name} maxLength={32} required onChange={e => setName(e.target.value)} />
      </label>
      {error && <p className="error" role="alert">{error}</p>}
      <button className="btn main" disabled={busy || !name.trim()}>Почати перевірку</button>
    </form>
  );
}

export default function Site() {
  // Усередині Telegram входимо щоразу заново: у застосунку міг змінитися акаунт.
  const [auth, setAuth] = useState<'entering' | 'in' | 'out'>(inTelegram ? 'entering' : session.get() ? 'in' : 'out');
  const [authNote, setAuthNote] = useState('');
  const [page, setPage] = useState(pageFromHash);
  const [me, setMe] = useState<Me | null>(null);
  const [meError, setMeError] = useState('');
  const [current, setCurrent] = useState<SiteCase | null | undefined>(undefined);
  const [toast, setToast] = useState<{ text: string; tone: string } | null>(null);
  const toastTimer = useRef<any>(null);

  const notify = (text: string, tone: 'ok' | 'warn' = 'ok') => {
    clearTimeout(toastTimer.current);
    setToast({ text, tone });
    toastTimer.current = setTimeout(() => setToast(null), 5000);
  };
  const loadMe = () => {
    setMeError('');
    api.me().then(setMe, (e: ApiError) => { if (e.status !== 401) setMeError(e.message); });
  };
  const leave = (note = '') => {
    session.clear();
    setMe(null);
    setCurrent(undefined);
    setAuthNote(note);
    setAuth('out');
  };
  const enterTelegram = () => {
    setAuth('entering');
    api.loginWebApp(initData).then(() => { setAuthNote(''); setAuth('in'); }, (e: ApiError) => leave(
      e.code === 'start_bot' ? 'Спершу натисніть «Старт» у чаті з ботом, а тоді відкрийте сайт знову.'
        : e.code === 'bad_init_data' ? 'Закрийте це вікно й відкрийте сайт із бота ще раз.' : e.message
    ));
  };

  useEffect(() => {
    setupTelegram();
    setOnExpired(() => leave('Сесія завершилася. Увійдіть ще раз.'));
    if (inTelegram) enterTelegram();
    const onHash = () => { setPage(pageFromHash()); window.scrollTo({ top: 0 }); };
    window.addEventListener('hashchange', onHash);
    return () => window.removeEventListener('hashchange', onHash);
  }, []);
  // Бали в шапці освіжаємо на вході й коли відкривають «Бали» чи «Рейтинг».
  useEffect(() => { if (auth === 'in') loadMe(); }, [auth, page === 'points' || page === 'rating' || page === 'villain']);

  if (auth === 'entering') return <div className="site"><p className="splash">Входжу через Telegram…</p></div>;
  if (auth === 'out') {
    return (
      <div className="site">
        {inTelegram ? (
          <main className="splash">
            <p role="alert">{authNote}</p>
            <button className="btn main" onClick={enterTelegram}>Спробувати ще раз</button>
          </main>
        ) : <Login note={authNote} onDone={() => { setAuthNote(''); setAuth('in'); }} />}
      </div>
    );
  }
  return (
    <div className="site app">
      <header className="side">
        <a className="brand" href="#/check"><Mark size={58} /><span>Описовий Блукач</span></a>
        {me && (
          <a className="score" href="#/points" title="Мої бали">
            <b>{num(me.month)}</b> <span>балів за місяць</span>
          </a>
        )}
        <nav aria-label="Розділи">
          {PAGES.map(({ id, label, short, icon: Icon }) => (
            <a key={id} href={`#/${id}`} aria-current={page === id ? 'page' : undefined}>
              <Icon size={22} /><span className={short && 'wide'}>{label}</span>{short && <span className="narrow">{short}</span>}
              {id === 'villain' && !!me?.ready && <b className="badge" title="Бонуси, які можна ввімкнути">{me.ready}</b>}
            </a>
          ))}
        </nav>
        {me?.villain && (
          <a className="foe" href="#/villain">
            <span>{me.villain.name}</span>
            <HpBar hp={me.villain.hp} max={me.villain.max_hp} />
          </a>
        )}
        <ThemeButton />
        <div className="land"><Scene sky={false} /></div>
      </header>
      <main className={`page ${page}`}>
        {!me ? (
          meError ? (
            <section className="empty">
              <p className="error" role="alert">{meError}</p>
              <button className="btn main" onClick={loadMe}>Спробувати ще раз</button>
            </section>
          ) : <p className="muted">Завантажую…</p>
        ) : (
          <>
            {page === 'check' && (me.name
              ? <CheckScreen current={current} setCurrent={setCurrent} notify={notify}
                  onAnswered={() => setMe(m => m && { ...m, today: m.today + 1 })} />
              : <NameForm onSaved={loadMe} />)}
            {page === 'villain' && <VillainScreen notify={notify} onChanged={loadMe} />}
            {page === 'points' && <PointsScreen me={me} />}
            {page === 'rating' && <RatingScreen me={me} />}
            {page === 'progress' && <ProgressScreen />}
            {page === 'rules' && <RulesScreen />}
            {page === 'profile' && <ProfileScreen onSaved={loadMe} notify={notify} logout={inTelegram ? undefined : () => leave()} />}
          </>
        )}
      </main>
      <div className="toasts" role="status">{toast && <p className={toast.tone}>{toast.text}</p>}</div>
    </div>
  );
}
