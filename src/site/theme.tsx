// Тема сайту: як у системі (у Telegram — як у застосунку), світла або темна.
// Ту саму тему ще до завантаження стилів ставить короткий скрипт в index.html.
import React, { useEffect, useState } from 'react';
import { Moon, Sun } from 'lucide-react';
import { storage } from './api';

export type ThemeChoice = 'auto' | 'light' | 'dark';
const KEY = 'site_theme';
const EVENT = 'site-theme';

const system = () => window.matchMedia?.('(prefers-color-scheme: dark)');
let telegram: 'light' | 'dark' | null = null;

export const themeChoice = (): ThemeChoice => {
  const v = storage.get(KEY);
  return v === 'light' || v === 'dark' ? v : 'auto';
};
export const currentTheme = (): 'light' | 'dark' => {
  const c = themeChoice();
  return c !== 'auto' ? c : telegram ?? (system()?.matches ? 'dark' : 'light');
};
function apply() {
  document.documentElement.dataset.theme = currentTheme();
  // Колір смуги браузера на телефоні — як верх сторінки.
  const bar = document.querySelector('meta[name="theme-color"]');
  bar?.setAttribute('content', currentTheme() === 'dark' ? '#17133d' : '#ffe9d4');
  window.dispatchEvent(new window.Event(EVENT));
}
export function setTheme(c: ThemeChoice) {
  if (c === 'auto') storage.del(KEY); else storage.set(KEY, c);
  apply();
}
export function setTelegramTheme(t: 'light' | 'dark') { telegram = t; apply(); }
export function setupTheme() {
  apply();
  system()?.addEventListener?.('change', apply);
}

function useTheme() {
  const [, redraw] = useState(0);
  useEffect(() => {
    const on = () => redraw(n => n + 1);
    window.addEventListener(EVENT, on);
    return () => window.removeEventListener(EVENT, on);
  }, []);
  return { choice: themeChoice(), theme: currentTheme() };
}

export function ThemeButton() {
  const { theme } = useTheme();
  const next = theme === 'dark' ? 'light' : 'dark';
  const label = next === 'dark' ? 'Увімкнути темну тему' : 'Увімкнути світлу тему';
  return (
    <button type="button" className="theme" aria-label={label} title={label} onClick={() => setTheme(next)}>
      {theme === 'dark' ? <Sun size={20} /> : <Moon size={20} />}
    </button>
  );
}

const OPTIONS: Array<[ThemeChoice, string]> = [['auto', 'Автоматично'], ['light', 'Світла'], ['dark', 'Темна']];
export function ThemePicker() {
  const { choice } = useTheme();
  return (
    <fieldset className="themes">
      <legend>Тема сайту</legend>
      {OPTIONS.map(([id, label]) => (
        <label key={id}>
          <input type="radio" name="theme" checked={choice === id} onChange={() => setTheme(id)} />
          <span>{label}</span>
        </label>
      ))}
    </fieldset>
  );
}
