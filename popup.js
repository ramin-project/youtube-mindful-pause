// مکث یوتیوب — popup
(() => {
  'use strict';
  const DEFAULTS = {
    pauseSeconds: 30,
    pauseOnSameTabNav: false,
    pauseOnShortsSwitch: true,
    hideHomeAndShorts: false,
    watchReminderMinutes: 0
  };
  const FA = ['۰', '۱', '۲', '۳', '۴', '۵', '۶', '۷', '۸', '۹'];
  const fa = (n) => String(n).replace(/\d/g, (d) => FA[+d]);
  // JS getDay(): 0=Sunday ... 6=Saturday
  const DAY_NAMES = ['یکشنبه', 'دوشنبه', 'سه‌شنبه', 'چهارشنبه', 'پنجشنبه', 'جمعه', 'شنبه'];
  const DAY_SHORT = ['۱ش', '۲ش', '۳ش', '۴ش', '۵ش', 'ج', 'ش'];

  const $ = (id) => document.getElementById(id);
  const els = {
    pauseSeconds: $('pauseSeconds'),
    pauseOnSameTabNav: $('pauseOnSameTabNav'),
    pauseOnShortsSwitch: $('pauseOnShortsSwitch'),
    hideHomeAndShorts: $('hideHomeAndShorts'),
    watchReminderMinutes: $('watchReminderMinutes'),
    closedToday: $('closedToday'),
    enteredToday: $('enteredToday'),
    todayTime: $('todayTime'),
    weekSum: $('weekSum'),
    weekAvg: $('weekAvg'),
    totalTime: $('totalTime'),
    chart: $('chart'),
    resetStats: $('resetStats'),
    confirmReset: $('confirmReset'),
    confirmYes: $('confirmYes'),
    confirmNo: $('confirmNo'),
    saved: $('saved')
  };

  let savedTimer = 0;
  function flashSaved(text) {
    els.saved.textContent = text || 'ذخیره شد ✓';
    clearTimeout(savedTimer);
    savedTimer = setTimeout(() => { els.saved.textContent = ''; }, 1600);
  }

  function clampSeconds(v) {
    let n = parseInt(v, 10);
    if (!Number.isFinite(n)) n = DEFAULTS.pauseSeconds;
    return Math.max(5, Math.min(300, n));
  }

  // «۱ ساعت و ۱۵ دقیقه» / «۱۲ دقیقه» / «کمتر از ۱ دقیقه» / «۰ دقیقه»
  function fmtDuration(seconds, zeroText) {
    const s = Math.max(0, Number(seconds) || 0);
    if (s < 1) return zeroText || '۰ دقیقه';
    const mins = Math.floor(s / 60);
    if (mins < 1) return 'کمتر از ۱ دقیقه';
    const h = Math.floor(mins / 60), m = mins % 60;
    if (h && m) return fa(h) + ' ساعت و ' + fa(m) + ' دقیقه';
    if (h) return fa(h) + ' ساعت';
    return fa(m) + ' دقیقه';
  }

  function fmtShort(seconds) {
    const s = Math.max(0, Number(seconds) || 0);
    if (s < 1) return '';
    const mins = Math.round(s / 60);
    if (mins < 1) return '‹۱';
    if (mins < 60) return fa(mins);
    const h = Math.floor(mins / 60), m = mins % 60;
    return m ? fa(h) + ':' + fa(String(m).padStart(2, '0')) : fa(h) + 'س';
  }

  async function load() {
    const s = Object.assign({}, DEFAULTS, await chrome.storage.sync.get(DEFAULTS));
    els.pauseSeconds.value = clampSeconds(s.pauseSeconds);
    els.pauseOnSameTabNav.checked = !!s.pauseOnSameTabNav;
    els.pauseOnShortsSwitch.checked = s.pauseOnShortsSwitch !== false;
    els.hideHomeAndShorts.checked = !!s.hideHomeAndShorts;
    els.watchReminderMinutes.value = String([0, 10, 15, 20, 30].includes(Number(s.watchReminderMinutes)) ? Number(s.watchReminderMinutes) : 0);
    await refreshStats();
  }

  function renderChart(days) {
    els.chart.textContent = '';
    const max = Math.max(60, ...days.map((d) => d.watchSeconds || 0));
    days.forEach((d, i) => {
      const isToday = i === days.length - 1;
      const col = document.createElement('div');
      col.className = 'bar-col' + (isToday ? ' today' : '');
      const val = document.createElement('div');
      val.className = 'bar-val';
      val.textContent = fmtShort(d.watchSeconds);
      const bar = document.createElement('div');
      const pct = Math.max(0, Math.min(100, ((d.watchSeconds || 0) / max) * 100));
      bar.className = 'bar' + ((d.watchSeconds || 0) < 1 ? ' zero' : '') + (isToday ? ' today' : '');
      bar.style.height = (d.watchSeconds > 0 ? Math.max(4, pct * 0.72) : 3) + 'px';
      const day = document.createElement('div');
      day.className = 'bar-day';
      day.textContent = isToday ? 'امروز' : DAY_SHORT[d.weekday];
      const tip = document.createElement('div');
      tip.className = 'tip';
      tip.textContent = DAY_NAMES[d.weekday] + ' ' + fa(d.key.slice(5).replace('-', '/')) + ' — ' + fmtDuration(d.watchSeconds);
      col.title = tip.textContent;
      col.append(tip, val, bar, day);
      els.chart.appendChild(col);
    });
  }

  async function refreshStats() {
    let s = null;
    try { s = await chrome.runtime.sendMessage({ action: 'getStats' }); } catch (_) {}
    if (!s || !s.today) return;
    els.todayTime.textContent = fmtDuration(s.today.watchSeconds);
    els.closedToday.textContent = fa(s.today.closedCount || 0);
    els.enteredToday.textContent = fa(s.today.enteredCount || 0);
    els.weekSum.textContent = 'مجموع: ' + fmtDuration(s.weekWatchSeconds);
    els.weekAvg.textContent = 'میانگین روزانه: ' + fmtDuration(s.weekAvgSeconds);
    els.totalTime.textContent = fmtDuration(s.totalWatchSeconds);
    renderChart(s.days || []);
  }

  els.pauseSeconds.addEventListener('change', async () => {
    const v = clampSeconds(els.pauseSeconds.value);
    els.pauseSeconds.value = v;
    await chrome.storage.sync.set({ pauseSeconds: v });
    flashSaved();
  });
  els.pauseOnSameTabNav.addEventListener('change', async () => {
    await chrome.storage.sync.set({ pauseOnSameTabNav: els.pauseOnSameTabNav.checked });
    flashSaved();
  });
  els.pauseOnShortsSwitch.addEventListener('change', async () => {
    await chrome.storage.sync.set({ pauseOnShortsSwitch: els.pauseOnShortsSwitch.checked });
    flashSaved();
  });
  els.hideHomeAndShorts.addEventListener('change', async () => {
    await chrome.storage.sync.set({ hideHomeAndShorts: els.hideHomeAndShorts.checked });
    flashSaved();
  });
  els.watchReminderMinutes.addEventListener('change', async () => {
    await chrome.storage.sync.set({ watchReminderMinutes: Number(els.watchReminderMinutes.value) || 0 });
    flashSaved();
  });

  els.resetStats.addEventListener('click', () => { els.confirmReset.hidden = false; });
  els.confirmNo.addEventListener('click', () => { els.confirmReset.hidden = true; });
  els.confirmYes.addEventListener('click', async () => {
    try { await chrome.runtime.sendMessage({ action: 'resetStats' }); } catch (_) {}
    els.confirmReset.hidden = true;
    await refreshStats();
    flashSaved('آمار پاک شد ✓');
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && (changes.dailyStats || changes.closedStats)) refreshStats();
  });

  // keep "today" fresh while the popup stays open
  setInterval(refreshStats, 5000);

  load();
})();
