import {StrictMode, Suspense, lazy} from 'react';
import {createRoot} from 'react-dom/client';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';

// Роутера в проєкті немає, екран обираємо за адресою. Кожен екран вантажиться окремо:
// учасникам не потрібен код адмінки й розпізнавання.
const Site = lazy(() => import('./site/Site.tsx'));
const App = lazy(() => import('./App.tsx'));

// Службові розділи: адмінка, підготовка справ, інструмент розпізнавання.
const isTool = () => /^#(telegram-admin|cases-prep|recognition)$/.test(window.location.hash);

const tool = isTool();
// Перехід між сайтом і службовими розділами — перезавантаженням: стилі в них різні.
window.addEventListener('hashchange', () => { if (isTool() !== tool) window.location.reload(); });
const Screen = tool ? App : Site;

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ErrorBoundary>
      <Suspense fallback={null}><Screen /></Suspense>
    </ErrorBoundary>
  </StrictMode>,
);
