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

  // Pricing page Monthly / Yearly focus toggle
  const btnMonthly = document.getElementById('bill-monthly');
  const btnYearly = document.getElementById('bill-yearly');
  const cardMonthly = document.getElementById('card-monthly');
  const cardYearly = document.getElementById('card-yearly');

  function setPlanHighlight(plan) {
    if (!btnMonthly || !btnYearly || !cardMonthly || !cardYearly) return;
    const isYearly = plan !== 'monthly';
    btnYearly.classList.toggle('active', isYearly);
    btnMonthly.classList.toggle('active', !isYearly);
    cardYearly.classList.toggle('price-highlighted', isYearly);
    cardMonthly.classList.toggle('price-highlighted', !isYearly);
  }

  if (btnMonthly && btnYearly) {
    const params = new URLSearchParams(location.search);
    setPlanHighlight(params.get('plan') === 'monthly' ? 'monthly' : 'yearly');
    btnMonthly.addEventListener('click', () => setPlanHighlight('monthly'));
    btnYearly.addEventListener('click', () => setPlanHighlight('yearly'));
  }
})();
