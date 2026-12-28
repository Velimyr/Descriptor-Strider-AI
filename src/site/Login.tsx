// Вхід через бота: сайт показує число, людина підтверджує його в Telegram.
import React, { useEffect, useState } from 'react';
import { Send } from 'lucide-react';
import { LoginCode, api } from './api';
import { Scene } from './Scene';
import { ThemeButton } from './theme';

// Телефон може вивантажити вкладку, поки людина в Telegram, тому код пам'ятаємо.
const KEY = 'site_login';
const WAIT_MS = 10 * 60_000;
function saved(): LoginCode | null {
  try {
    const c = JSON.parse(sessionStorage.getItem(KEY) || 'null');
    return c && Date.now() - c.at < WAIT_MS ? c : null;
  } catch { return null; }
}
function remember(c: LoginCode | null) {
  try { c ? sessionStorage.setItem(KEY, JSON.stringify(c)) : sessionStorage.removeItem(KEY); } catch { /* необов'язково */ }
}

export function Login({ onDone, note }: { onDone: () => void; note?: string }) {
  const [code, setCode] = useState<LoginCode | null>(saved);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const start = async () => {
    setBusy(true);
    setError('');
    try {
      const c = { ...(await api.loginStart()), at: Date.now() };
      remember(c);
      setCode(c);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!code) return;
    let live = true;
    let timer: any;
    const stop = (text = '') => { remember(null); setCode(null); setError(text); };
    const poll = async () => {
      clearTimeout(timer);
      if (!live) return;
      if (Date.now() - code.at > WAIT_MS) return stop('Час входу минув. Почніть ще раз.');
      // Поки вкладку не видно, сервер не турбуємо: повернеться — спитаємо одразу.
      if (!document.hidden) {
        try {
          const s = await api.loginStatus(code);
          if (!live) return;
          if (s === 'ok') { remember(null); return onDone(); }
          if (s === 'expired') return stop('Код входу прострочено або вже використано. Почніть ще раз.');
        } catch { /* зв'язок зник — спробуємо далі */ }
      }
      // Перші дві хвилини питаємо частіше, далі рідше.
      if (live) timer = setTimeout(poll, Date.now() - code.at < 120_000 ? 2500 : 8000);
    };
    const onShow = () => { if (!document.hidden) poll(); };
    timer = setTimeout(poll, 2500);
    document.addEventListener('visibilitychange', onShow);
    return () => { live = false; clearTimeout(timer); document.removeEventListener('visibilitychange', onShow); };
  }, [code]);

  return (
    <main className="login">
      <div className="hero"><Scene /></div>
      <ThemeButton />
      <div className="panel">
        <h1>Описовий Блукач</h1>
        <p>
          Проєкт розпізнавання описів фонду 442 ЦДІАК України «Канцелярія київського, подільського і волинського
          генерал-губернатора» силами української генеалогічної спільноти.
        </p>
        {note && <p className="error" role="alert">{note}</p>}
        {code ? (
          <div className="confirm">
            <p>Відкрийте бота й натисніть там «Старт». Він запитає, чи бачите ви це число:</p>
            <p className="number">{code.number}</p>
            <a className="btn main" href={code.link} target="_blank" rel="noreferrer"><Send size={18} /> Відкрити бота</a>
            <p className="muted" role="status">Чекаю на підтвердження. Сторінка відкриється сама.</p>
            <button className="link" onClick={() => { remember(null); setCode(null); }}>Почати ще раз</button>
          </div>
        ) : (
          <button className="btn main" disabled={busy} onClick={start}><Send size={18} /> Увійти через Telegram</button>
        )}
        {error && <p className="error" role="alert">{error}</p>}
      </div>
    </main>
  );
}
