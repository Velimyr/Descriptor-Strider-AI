// Сайт усередині Telegram (Mini App). Дані запуску приходять в адресі після «#».
import { setTelegramTheme } from './theme';

const launch = new URLSearchParams(window.location.hash.slice(1));
export const initData = launch.get('tgWebAppData') || '';
export const inTelegram = !!initData;

const webApp = () => (window as any).Telegram?.WebApp;

// Скрипт Telegram вантажимо лише всередині Telegram: звичайному браузеру він не потрібен.
export function setupTelegram() {
  if (!inTelegram) return;
  const s = document.createElement('script');
  s.src = 'https://telegram.org/js/telegram-web-app.js';
  s.onload = () => {
    const w = webApp();
    if (!w) return;
    const theme = () => setTelegramTheme(w.colorScheme === 'dark' ? 'dark' : 'light');
    theme();
    w.onEvent?.('themeChanged', theme);
    w.ready?.();
    w.expand?.();
    // Інакше гортання тексту вниз закриває вікно разом із незбереженими правками.
    if (w.isVersionAtLeast?.('7.7')) w.disableVerticalSwipes?.();
  };
  document.head.appendChild(s);
}

// Посилання назовні: у вікні Telegram звичайне target=_blank спрацьовує не скрізь.
export function openExternal(e: any, url: string) {
  const w = webApp();
  if (!inTelegram || !w?.openLink) return;
  e.preventDefault();
  w.openLink(url);
}
