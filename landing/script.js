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

  // OS auto-detection on Download page
  const macCard = document.getElementById('dl-mac-card');
  const winCard = document.getElementById('dl-win-card');
  if (macCard && winCard) {
    const ua = navigator.userAgent || '';
    const isWin = /Windows/i.test(ua);
    const isMac = /Macintosh|Mac OS X/i.test(ua);
    if (isWin) {
      winCard.classList.add('dl-detected');
      document.getElementById('badge-win')?.classList.remove('hidden');
    } else if (isMac) {
      macCard.classList.add('dl-detected');
      document.getElementById('badge-mac')?.classList.remove('hidden');
    }
  }

  // Graceful check for download buttons so users never hit a blank 404
  const notice = document.getElementById('dl-notice');
  document.querySelectorAll('.dl-trigger').forEach((link) => {
    link.addEventListener('click', async (e) => {
      const url = link.getAttribute('href');
      if (!url || !url.startsWith('/downloads/')) return;
      e.preventDefault();
      try {
        const res = await fetch(url, { method: 'HEAD' });
        if (res.ok) {
          window.location.href = url;
          return;
        }
      } catch {}
      if (notice) {
        notice.textContent = `The ${link.dataset.os || 'desktop'} installer package is being finalized for release. Meanwhile, you can use the Web Viewer right now.`;
        notice.classList.remove('hidden');
      }
    });
  });
})();
