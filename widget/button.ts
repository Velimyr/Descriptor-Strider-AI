// Кнопка «Описовий Блукач» для сайтів партнерів: веде на наш сайт. Бандлиться у
// dist/widget/widget.js, тег на сайтах партнерів лишається той самий:
//   <script src="https://…/widget.js" data-partner-key="blkch_…" async></script>
// Колір, текст, вигляд і місце кнопки беремо з налаштувань партнера в адмінці.
// Колишній віджет із перевіркою справ (entry.tsx, App.tsx) — @deprecated.
import { COLOR_PRESETS, computeFloaterStyle, darken } from './theme';
import type { FloaterPosition } from './api';
import logoUrl from './logo.png';

const DEFAULT_TEXT = 'Описовий Блукач';

const CSS = `
a {
  position: fixed; z-index: 2147483646; box-sizing: border-box;
  display: flex; align-items: center; gap: 8px; padding: 12px 18px; border-radius: 9999px;
  background: var(--accent); color: #fff; text-decoration: none;
  font: 600 14px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  box-shadow: 0 4px 20px rgba(0,0,0,.15); transition: box-shadow .15s ease, background .15s ease;
}
a:hover { background: var(--hover); box-shadow: 0 8px 28px rgba(0,0,0,.25); }
a:focus-visible { outline: 3px solid var(--accent); outline-offset: 3px; }
img { width: 28px; height: 28px; border-radius: 50%; object-fit: cover; display: block; background: #fff; }
a.image { width: 64px; height: 64px; padding: 0; justify-content: center; }
a.image img { width: 48px; height: 48px; }
`;

interface Look {
  buttonColor?: string;
  buttonColorCustom?: string;
  buttonText?: string;
  buttonDisplayMode?: 'text' | 'image';
  position?: FloaterPosition;
  verticalOffset?: number;
}

async function loadLook(base: string, key: string): Promise<Look> {
  try {
    const res = await fetch(`${base}/api/public/v1/partner-config`, { headers: { 'X-Partner-Key': key } });
    if (res.ok) return (await res.json()).customization || {};
    console.warn('[blukach] partner-config:', res.status);
  } catch (e) {
    console.warn('[blukach] partner-config failed', e);
  }
  return {}; // без налаштувань кнопка все одно працює, лише зі стандартним виглядом
}

async function init() {
  const script = Array.from(document.scripts).find(s => s.dataset.partnerKey);
  if (!script) return console.warn('[blukach] no script with data-partner-key found');
  if (document.getElementById('blukach-widget-host')) return;
  const base = (script.dataset.apiBase || new URL(script.src || location.href).origin).replace(/\/+$/, '');

  const host = document.createElement('div');
  host.id = 'blukach-widget-host';
  document.body.appendChild(host);
  const look = await loadLook(base, script.dataset.partnerKey!);

  const preset = COLOR_PRESETS[look.buttonColor || ''] || COLOR_PRESETS.purple;
  const custom = /^#[0-9a-fA-F]{6}$/.test(look.buttonColorCustom || '') ? look.buttonColorCustom! : '';
  const text = look.buttonText || DEFAULT_TEXT;
  const image = look.buttonDisplayMode === 'image';

  const link = document.createElement('a');
  link.href = `${base}/`;
  link.target = '_blank';
  link.rel = 'noopener';
  link.title = text;
  link.setAttribute('aria-label', `${text} (відкриється в новій вкладці)`);
  link.style.setProperty('--accent', custom || preset.accent);
  link.style.setProperty('--hover', custom ? darken(custom) : preset.hover);
  for (const [k, v] of Object.entries(computeFloaterStyle(look.position, look.verticalOffset))) {
    link.style.setProperty(k, typeof v === 'number' ? `${v}px` : String(v));
  }
  const img = document.createElement('img');
  img.src = logoUrl;
  img.alt = '';
  link.append(img);
  if (image) link.className = 'image';
  else link.append(text);

  const style = document.createElement('style');
  style.textContent = CSS;
  host.attachShadow({ mode: 'open' }).append(style, link);
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
