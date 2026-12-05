import { createRoot } from 'react-dom/client';
import './index.css';
import App from './App';

const rootEl = document.getElementById('root')!;
rootEl.textContent = '';
createRoot(rootEl).render(<App />);

if ('serviceWorker' in navigator && (typeof __STATIC_BUILD__ === 'undefined' || !__STATIC_BUILD__)) {
  window.addEventListener('load', () => {
    void navigator.serviceWorker.register('/sw.js').catch(() => {
      // Ignore SW registration failures in private or restricted contexts
    });
  });
}
