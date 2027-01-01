'use strict';
(() => {
  const THEME_KEY = 'rd_theme_v1';
  const readTheme = () => {
    try { return JSON.parse(localStorage.getItem(THEME_KEY)) || 'light'; }
    catch { return 'light'; }
  };
  const writeTheme = (t) => {
    try { localStorage.setItem(THEME_KEY, JSON.stringify(t)); } catch {}
  };

  document.documentElement.setAttribute('data-theme', readTheme());
  const toggle = document.getElementById('theme-toggle');
  if (toggle) {
    toggle.addEventListener('click', () => {
      const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
      document.documentElement.setAttribute('data-theme', next);
      writeTheme(next);
    });
  }

  // Quick Start tabs
  const tabs = document.querySelectorAll('.code-tab');
  const panes = document.querySelectorAll('.code-pane');
  tabs.forEach((tab) => {
    tab.addEventListener('click', () => {
      const id = tab.dataset.tab;
      tabs.forEach((t) => t.classList.toggle('active', t === tab));
      panes.forEach((p) => p.classList.toggle('hidden', p.dataset.pane !== id));
    });
  });

  // Copy command buttons
  document.querySelectorAll('.copy-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const target = document.getElementById(btn.dataset.copy);
      if (!target) return;
      try {
        await navigator.clipboard.writeText(target.textContent);
        const orig = btn.textContent;
        btn.textContent = 'Copied';
        setTimeout(() => { btn.textContent = orig; }, 1400);
      } catch {
        btn.textContent = 'Select manually';
        setTimeout(() => { btn.textContent = 'Copy'; }, 1400);
      }
    });
  });
})();
