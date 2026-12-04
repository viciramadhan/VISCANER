import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { registerSW } from 'virtual:pwa-register';
import App from './App.tsx';
import './index.css';

// Register PWA service worker for offline asset caching & Android/Desktop installability
registerSW({
  immediate: true,
  onOfflineReady() {
    console.info('[VISCANER PWA] Siap digunakan dalam mode offline.');
  },
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>
);
