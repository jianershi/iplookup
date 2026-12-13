import { createRoot } from 'react-dom/client';
import './index.css';
import App from './App';

function mountApp() {
  const rootEl = document.getElementById('root')!;
  rootEl.textContent = '';
  createRoot(rootEl).render(<App />);
}

// Keep the Worker preview readable until the app stylesheet finishes loading.
// On a failed stylesheet download the preview still shows the IP and a working refresh link.
const appCss = document.querySelector<HTMLLinkElement>('link[data-css-pending]');
if (appCss) {
  appCss.addEventListener(
    'load',
    () => {
      appCss.media = 'all';
      appCss.removeAttribute('data-css-pending');
      mountApp();
    },
    { once: true },
  );
} else {
  mountApp();
}

if ('serviceWorker' in navigator && (typeof __STATIC_BUILD__ === 'undefined' || !__STATIC_BUILD__)) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('/sw.js').catch(() => {
      // Ignore SW registration failures in private or restricted contexts
    });
  });
}
