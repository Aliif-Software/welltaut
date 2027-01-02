import { StrictMode, useState } from 'react';
import { createRoot } from 'react-dom/client';

import { App } from './App';

import './standalone.css';

try {
  document.documentElement.classList.toggle('dark', localStorage.getItem('theme') === 'dark');
} catch {
  /* Use the shared light theme when storage is unavailable. */
}

function ThemeControl() {
  const [dark, setDark] = useState(() => document.documentElement.classList.contains('dark'));
  return (
    <button
      aria-pressed={dark}
      onClick={() => {
        const next = document.documentElement.classList.toggle('dark');
        setDark(next);
        try {
          localStorage.setItem('theme', next ? 'dark' : 'light');
        } catch {
          /* Storage can be unavailable. */
        }
      }}
    >
      Dark mode
    </button>
  );
}

const container = document.getElementById('root');
if (container) {
  createRoot(container).render(
    <StrictMode>
      <main>
        <App themeControl={<ThemeControl />} />
      </main>
    </StrictMode>,
  );
}
