// مکث یوتیوب — content script (runs at document_start)
(() => {
  'use strict';

  if (window.top !== window) return; // only the top frame

  const DEFAULTS = {
    pauseSeconds: 30,
    pauseOnSameTabNav: false,
    pauseOnShortsSwitch: true,
    hideHomeAndShorts: false,
    watchReminderMinutes: 0
  };

  const MESSAGES = [
    'آیا مطمئنی کار مهم‌تری نداری و واقعاً می‌خوای یوتیوب ببینی؟',
    'می‌تونی کار مفیدتری انجام بدی؛ الان واقعاً وقت یوتیوبه؟',
    'می‌تونی وقتتو صرف کار باارزش‌تری بکنی.',
    'یه نفس عمیق بکش… واقعاً برای هدف مشخصی اومدی اینجا یا فقط از روی عادت؟',
    '۳۰ ثانیه صبر کن و فکر کن: این ویدیو نیم ساعت دیگه هم مهمه؟',
    'زمانت باارزش‌تر از اینه که بی‌هدف توی یوتیوب بگذره.',
    'هر بار که یوتیوب رو از روی عادت باز می‌کنی، یه قدم از هدفت دور می‌شی. یه لحظه مکث کن.',
    'کاری که قرار بود انجام بدی هنوز منتظرته. اول اون رو تموم کن، بعد با خیال راحت استراحت کن.',
    'انتخاب با خودته: چند دقیقه دیگه خوشحال می‌شی که این تب رو بستی؟',
    'تمرکزت دارایی باارزشه؛ نذار الگوریتم برات تصمیم بگیره.'
  ];
  const REMINDER_MESSAGE = 'زمان تماشات تموم شد؛ وقتشه برگردی سراغ کارهای مهم‌تر!';

  const FA_DIGITS = ['۰', '۱', '۲', '۳', '۴', '۵', '۶', '۷', '۸', '۹'];
  const fa = (n) => String(n).replace(/\d/g, (d) => FA_DIGITS[+d]);

  let settings = Object.assign({}, DEFAULTS);
  let settingsLoaded = false;

  // ---------------- State ----------------
  let locked = true;          // overlay active?
  let reason = 'open';        // 'open' | 'reminder'
  let totalMs = DEFAULTS.pauseSeconds * 1000;
  let remainingMs = totalMs;
  let lastTick = 0;
  let finished = false;       // countdown reached 0

  let watchMs = 0;            // visible watch time since unlock / last reminder
  let lastWatchTick = 0;

  let host = null;
  let shadow = null;
  let ui = null;
  let rafId = 0;
  let lastUrl = location.href;
  let lastVideoKey = videoKey(location.href);
  let lastShortId = shortId(location.href);

  // ---------------- Early veil: never flash the video ----------------
  // A tiny style at document_start paints the page dark until our overlay host exists.
  const veil = document.createElement('style');
  veil.id = 'ymp-early-veil';
  veil.textContent = 'html{background:#0b0d12 !important;} html::before{content:"";position:fixed;inset:0;background:#0b0d12;z-index:2147483646;pointer-events:none;}';
  (document.head || document.documentElement).appendChild(veil);

  function removeVeil() {
    if (veil.parentNode) veil.parentNode.removeChild(veil);
  }

  function videoKey(url) {
    try {
      const u = new URL(url);
      if (u.pathname === '/watch') return 'watch:' + (u.searchParams.get('v') || '');
      if (u.pathname.startsWith('/shorts/')) return u.pathname;
      return u.pathname + u.search;
    } catch (_) {
      return url;
    }
  }

  function shortId(url) {
    try {
      const m = new URL(url, location.href).pathname.match(/^\/shorts\/([^/?#]+)/);
      return m ? m[1] : null;
    } catch (_) {
      return null;
    }
  }

  // ---------------- Media blocking ----------------
  function pauseAllMedia() {
    if (!locked) return;
    const media = document.querySelectorAll('video, audio');
    for (const m of media) {
      try {
        if (!m.paused) m.pause();
        if (!m.muted) { m.dataset.ympMuted = '1'; m.muted = true; }
      } catch (_) {}
    }
    if (document.fullscreenElement) {
      try { document.exitFullscreen().catch(() => {}); } catch (_) {}
    }
  }

  function restoreMedia() {
    const media = document.querySelectorAll('video[data-ymp-muted], audio[data-ymp-muted]');
    for (const m of media) {
      try { m.muted = false; delete m.dataset.ympMuted; } catch (_) {}
    }
  }

  const onMediaPlay = (e) => {
    if (!locked) return;
    const t = e.target;
    if (t && (t instanceof HTMLMediaElement)) {
      try { t.pause(); t.muted = true; t.dataset.ympMuted = '1'; } catch (_) {}
    }
  };
  document.addEventListener('play', onMediaPlay, true);
  document.addEventListener('playing', onMediaPlay, true);

  // Block keyboard shortcuts that could start playback (space / k) while locked,
  // but never interfere with typing in inputs.
  document.addEventListener('keydown', (e) => {
    if (!locked) return;
    const t = e.target;
    const typing = t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable);
    if (typing) return;
    if (e.key === ' ' || e.key === 'k' || e.key === 'K' || e.key === 'MediaPlayPause') {
      e.stopImmediatePropagation();
      e.preventDefault();
      pauseAllMedia();
      return;
    }
    // On Shorts, block navigation keys so the user can't skip to another Short while locked.
    if (isShortsPage() && SHORTS_NAV_KEYS.has(e.key)) {
      e.stopImmediatePropagation();
      e.preventDefault();
    }
  }, true);

  const SHORTS_NAV_KEYS = new Set(['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End', 'j', 'J']);

  function isShortsPage() {
    return /^\/shorts(\/|$)/.test(location.pathname);
  }

  // Block wheel / touch scrolling on Shorts while locked (would move to next/prev Short).
  const blockScrollWhileLocked = (e) => {
    if (!locked || !isShortsPage()) return;
    if (e.cancelable) e.preventDefault();
    e.stopPropagation();
  };
  window.addEventListener('wheel', blockScrollWhileLocked, { capture: true, passive: false });
  window.addEventListener('mousewheel', blockScrollWhileLocked, { capture: true, passive: false });
  window.addEventListener('DOMMouseScroll', blockScrollWhileLocked, { capture: true, passive: false });
  window.addEventListener('touchmove', blockScrollWhileLocked, { capture: true, passive: false });

  // ---------------- Hide home & Shorts ----------------
  const hideStyle = document.createElement('style');
  hideStyle.id = 'ymp-hide-style';
  hideStyle.textContent = [
    'ytd-browse[page-subtype="home"] #primary,',
    'ytd-browse[page-subtype="home"] ytd-rich-grid-renderer,',
    'ytd-rich-section-renderer,',
    'ytd-reel-shelf-renderer,',
    'ytd-rich-shelf-renderer[is-shorts],',
    'grid-shelf-view-model,',
    'ytd-guide-entry-renderer:has(a[title="Shorts"]),',
    'ytd-guide-entry-renderer:has(a[href^="/shorts"]),',
    'ytd-mini-guide-entry-renderer:has(a[title="Shorts"]),',
    'ytd-mini-guide-entry-renderer:has(a[href^="/shorts"]),',
    'ytd-reel-video-renderer,',
    'ytd-shorts { visibility: hidden !important; }',
    'ytd-browse[page-subtype="home"] #primary { display:none !important; }'
  ].join('\n');

  function applyHideSetting() {
    if (settings.hideHomeAndShorts) {
      if (!hideStyle.parentNode) (document.head || document.documentElement).appendChild(hideStyle);
    } else if (hideStyle.parentNode) {
      hideStyle.parentNode.removeChild(hideStyle);
    }
  }

  // ---------------- Overlay UI (Shadow DOM) ----------------
  const OVERLAY_CSS = [
    ':host{all:initial;}',
    '.wrap{position:fixed;inset:0;z-index:2147483647;display:flex;align-items:center;justify-content:center;',
    'background:rgba(9,11,16,.78);-webkit-backdrop-filter:blur(22px) saturate(120%);backdrop-filter:blur(22px) saturate(120%);',
    'font-family:"Vazirmatn","Segoe UI",Tahoma,"Iranian Sans","Noto Sans Arabic",sans-serif;direction:rtl;',
    'color:#eef0f4;opacity:0;transition:opacity .35s ease;padding:24px;box-sizing:border-box;}',
    '.wrap.show{opacity:1;}',
    '.wrap.hide{opacity:0;pointer-events:none;}',
    '.card{width:min(520px,100%);text-align:center;padding:40px 36px 32px;border-radius:28px;',
    'background:linear-gradient(180deg,rgba(28,32,42,.92),rgba(18,21,29,.92));',
    'border:1px solid rgba(255,255,255,.08);box-shadow:0 30px 80px rgba(0,0,0,.55),inset 0 1px 0 rgba(255,255,255,.06);',
    'transform:translateY(8px) scale(.985);transition:transform .4s cubic-bezier(.2,.8,.2,1);}',
    '.wrap.show .card{transform:none;}',
    '.brand{display:inline-flex;align-items:center;gap:8px;font-size:13px;letter-spacing:.2px;color:#f0b46a;',
    'background:rgba(240,180,106,.1);border:1px solid rgba(240,180,106,.22);padding:5px 12px;border-radius:999px;margin-bottom:22px;}',
    '.brand i{width:8px;height:8px;border-radius:50%;background:#f0b46a;display:inline-block;box-shadow:0 0 10px #f0b46a;}',
    '.ring{position:relative;width:168px;height:168px;margin:0 auto 24px;}',
    'svg{width:100%;height:100%;transform:rotate(-90deg);}',
    '.track{fill:none;stroke:rgba(255,255,255,.08);stroke-width:8;}',
    '.bar{fill:none;stroke:url(#g);stroke-width:8;stroke-linecap:round;transition:stroke-dashoffset .2s linear;}',
    '.ring.paused .bar{opacity:.55;}',
    '.num{position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;}',
    '.num b{font-size:54px;font-weight:700;line-height:1;font-variant-numeric:tabular-nums;color:#fff;}',
    '.num span{font-size:13px;color:#9aa3b2;margin-top:6px;}',
    '.msg{font-size:22px;line-height:1.9;font-weight:600;margin:0 0 10px;color:#f5f6f8;min-height:2em;}',
    '.hint{font-size:13px;color:#8d96a6;margin:0 0 26px;min-height:1.4em;transition:color .2s;}',
    '.hint.paused{color:#f0b46a;}',
    '.btns{display:flex;flex-direction:column;gap:12px;}',
    'button{font:inherit;cursor:pointer;border-radius:16px;padding:15px 20px;font-size:17px;font-weight:700;',
    'border:1px solid transparent;transition:transform .15s ease,background .2s,opacity .2s,box-shadow .2s;}',
    'button:active{transform:scale(.98);}',
    '.close{background:linear-gradient(135deg,#f2b56e,#e8895a);color:#1a120a;box-shadow:0 10px 26px rgba(232,137,90,.32);}',
    '.close:hover{box-shadow:0 14px 32px rgba(232,137,90,.45);}',
    '.cont{background:rgba(255,255,255,.05);color:#c9cfda;border-color:rgba(255,255,255,.1);font-weight:600;font-size:15px;}',
    '.cont:disabled{cursor:not-allowed;opacity:.55;}',
    '.cont.ready{background:rgba(255,255,255,.1);color:#fff;border-color:rgba(255,255,255,.22);}',
    '.cont.ready:hover{background:rgba(255,255,255,.16);}',
    '.usage{display:inline-block;margin:14px 0 0;font-size:12.5px;color:#b9c0cc;background:rgba(255,255,255,.05);',
    'border:1px solid rgba(255,255,255,.09);padding:6px 14px;border-radius:999px;transition:opacity .3s;opacity:0;}',
    '.usage.ready{opacity:1;}',
    '.btns{margin-top:22px;}',
    '@media (max-width:480px){.card{padding:30px 20px 24px;}.msg{font-size:19px;}.ring{width:140px;height:140px;}}',
    '@media (prefers-reduced-motion:reduce){.wrap,.card,.bar{transition:none;}}'
  ].join('');

  function ensureHost() {
    const root = document.documentElement;
    if (!root) return false;
    if (host && host.isConnected) return true;
    if (!host) {
      host = document.createElement('ymp-overlay-host');
      host.id = 'ymp-overlay-host';
      host.style.cssText = 'all:initial;position:fixed;inset:0;z-index:2147483647;display:block;';
      shadow = host.attachShadow({ mode: 'closed' });
      const style = document.createElement('style');
      style.textContent = OVERLAY_CSS;
      const wrap = document.createElement('div');
      wrap.className = 'wrap';
      wrap.setAttribute('dir', 'rtl');
      wrap.setAttribute('lang', 'fa');
      wrap.innerHTML =
        '<div class="card" role="dialog" aria-modal="true" aria-live="polite">' +
          '<div class="brand"><i></i>مکث یوتیوب</div>' +
          '<div class="ring">' +
            '<svg viewBox="0 0 168 168" aria-hidden="true">' +
              '<defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1">' +
                '<stop offset="0%" stop-color="#f2b56e"/><stop offset="100%" stop-color="#e8895a"/>' +
              '</linearGradient></defs>' +
              '<circle class="track" cx="84" cy="84" r="74"/>' +
              '<circle class="bar" cx="84" cy="84" r="74"/>' +
            '</svg>' +
            '<div class="num"><b>۳۰</b><span>ثانیه</span></div>' +
          '</div>' +
          '<p class="msg"></p>' +
          '<p class="hint"></p>' +
          '<div class="usage" aria-live="polite"></div>' +
          '<div class="btns">' +
            '<button type="button" class="close">بستن این تب</button>' +
            '<button type="button" class="cont" disabled>ادامه به یوتیوب</button>' +
          '</div>' +
        '</div>';
      shadow.appendChild(style);
      shadow.appendChild(wrap);
      ui = {
        wrap,
        ring: wrap.querySelector('.ring'),
        bar: wrap.querySelector('.bar'),
        num: wrap.querySelector('.num b'),
        numLabel: wrap.querySelector('.num span'),
        msg: wrap.querySelector('.msg'),
        hint: wrap.querySelector('.hint'),
        usage: wrap.querySelector('.usage'),
        close: wrap.querySelector('.close'),
        cont: wrap.querySelector('.cont')
      };
      const C = 2 * Math.PI * 74;
      ui.bar.style.strokeDasharray = String(C);
      ui.circumference = C;
      ui.close.addEventListener('click', onCloseTab);
      ui.cont.addEventListener('click', onContinue);
      // keep clicks/keys inside overlay from reaching YouTube
      for (const ev of ['click', 'mousedown', 'mouseup', 'pointerdown', 'wheel', 'touchstart']) {
        wrap.addEventListener(ev, (e) => e.stopPropagation());
      }
    }
    root.appendChild(host);
    return true;
  }

  let lastMsgGlobal = -1;
  try {
    chrome.storage.local.get({ lastMsg: -1 }).then(({ lastMsg }) => { lastMsgGlobal = lastMsg; }).catch(() => {});
  } catch (_) {}

  function pickMessage() {
    let last = lastMsgGlobal;
    try {
      const v = sessionStorage.getItem('ymp_last_msg');
      if (v !== null) last = parseInt(v, 10);
    } catch (_) {}
    let idx = Math.floor(Math.random() * MESSAGES.length);
    if (MESSAGES.length > 1 && idx === last) {
      idx = (idx + 1 + Math.floor(Math.random() * (MESSAGES.length - 1))) % MESSAGES.length;
    }
    lastMsgGlobal = idx;
    try { sessionStorage.setItem('ymp_last_msg', String(idx)); } catch (_) {}
    try { chrome.storage.local.set({ lastMsg: idx }).catch(() => {}); } catch (_) {}
    return MESSAGES[idx];
  }

  // ---------------- Countdown control ----------------
  function isActiveTab() {
    return document.visibilityState === 'visible';
  }

  // Start optimistic: the address bar may hold focus right after navigation, which would
  // make hasFocus() false even though the user is looking at the tab. Blur/focus events correct it.
  let windowFocused = true;
  // Count only while the tab is visible AND the browser window has focus.
  function shouldTick() {
    return locked && isActiveTab() && windowFocused;
  }

  function lock(why) {
    reason = why || 'open';
    locked = true;
    finished = false;
    totalMs = Math.max(5, Math.min(300, Number(settings.pauseSeconds) || 30)) * 1000;
    remainingMs = totalMs;
    lastTick = performance.now();
    if (!ensureHost()) return;
    host.style.display = 'block';
    ui.msg.textContent = reason === 'reminder' ? REMINDER_MESSAGE : pickMessage();
    ui.wrap.classList.remove('hide');
    requestAnimationFrame(() => ui.wrap.classList.add('show'));
    document.documentElement.style.setProperty('overflow', 'hidden', 'important');
    removeVeil();
    pauseAllMedia();
    render();
    startLoop();
    trackFlush();
    updateUsageBadge();
  }

  function unlock() {
    trackCollect();
    locked = false;
    trackMark = performance.now();
    trackWasActive = isActivelyWatching();
    if (ui) {
      ui.wrap.classList.remove('show');
      ui.wrap.classList.add('hide');
      setTimeout(() => { if (!locked && host) host.style.display = 'none'; }, 380);
    }
    document.documentElement.style.removeProperty('overflow');
    removeVeil();
    restoreMedia();
    watchMs = 0;
    lastWatchTick = performance.now();
    startLoop();
  }

  function render() {
    if (!ui) return;
    const secs = Math.max(0, Math.ceil(remainingMs / 1000));
    ui.num.textContent = fa(secs);
    const frac = totalMs > 0 ? Math.max(0, Math.min(1, remainingMs / totalMs)) : 0;
    // ring empties as time passes
    ui.bar.style.strokeDashoffset = String(ui.circumference * (1 - frac));
    const paused = locked && !shouldTick();
    ui.ring.classList.toggle('paused', paused);
    ui.hint.classList.toggle('paused', paused);
    if (finished) {
      ui.num.textContent = '✓';
      ui.numLabel.textContent = 'آماده';
      ui.hint.textContent = 'حالا آگاهانه تصمیم بگیر.';
      ui.cont.disabled = false;
      ui.cont.classList.add('ready');
      ui.cont.textContent = 'ورود به یوتیوب';
    } else {
      ui.numLabel.textContent = 'ثانیه';
      ui.cont.disabled = true;
      ui.cont.classList.remove('ready');
      ui.cont.textContent = 'ادامه به یوتیوب (' + fa(secs) + ' ثانیه)';
      if (paused) {
        ui.hint.textContent = document.visibilityState !== 'visible'
          ? 'شمارش متوقف است تا این تب را باز کنی.'
          : '⏸ شمارش متوقف شد — وقتی به این پنجره برگردی ادامه پیدا می‌کند.';
      } else {
        ui.hint.textContent = 'چند لحظه صبر کن و به هدفت فکر کن…';
      }
    }
  }

  function loop(now) {
    rafId = 0;
    const t = now || performance.now();
    if (locked) {
      const dt = Math.max(0, t - lastTick);
      lastTick = t;
      if (!finished && shouldTick()) {
        remainingMs -= dt;
        if (remainingMs <= 0) {
          remainingMs = 0;
          finished = true;
        }
      }
      pauseAllMedia();
      if (host && !host.isConnected && document.documentElement) document.documentElement.appendChild(host);
      render();
    } else {
      const dt = Math.max(0, t - lastWatchTick);
      lastWatchTick = t;
      const limit = Number(settings.watchReminderMinutes) || 0;
      if (limit > 0 && document.visibilityState === 'visible') {
        watchMs += dt;
        if (watchMs >= limit * 60 * 1000) {
          lock('reminder');
          return;
        }
      }
    }
    schedule();
  }

  function schedule() {
    if (rafId) return;
    if (locked || (Number(settings.watchReminderMinutes) || 0) > 0) {
      rafId = requestAnimationFrame(loop);
    }
  }
  function startLoop() {
    lastTick = performance.now();
    lastWatchTick = performance.now();
    schedule();
  }

  // Background tabs throttle rAF; also use an interval as a safety net.
  setInterval(() => {
    if (locked) {
      pauseAllMedia();
      if (!rafId) loop(performance.now());
    } else if (!rafId && (Number(settings.watchReminderMinutes) || 0) > 0) {
      loop(performance.now());
    }
  }, 500);

  document.addEventListener('visibilitychange', () => {
    // Reset the tick baseline so hidden time is never subtracted.
    const now = performance.now();
    if (locked) { lastTick = now; pauseAllMedia(); render(); }
    lastWatchTick = now;
    if (document.visibilityState === 'visible') {
      windowFocused = true;
    }
    startLoop();
  });
  window.addEventListener('blur', () => { trackCollect(); windowFocused = false; trackWasActive = isActivelyWatching(); lastTick = performance.now(); if (locked) render(); });
  window.addEventListener('focus', () => { trackCollect(); windowFocused = true; trackWasActive = isActivelyWatching(); lastTick = performance.now(); if (locked) render(); });

  // ---------------- Today's usage badge on the overlay ----------------
  function fmtDuration(seconds) {
    const mins = Math.floor((Number(seconds) || 0) / 60);
    if (mins < 1) return null;
    const h = Math.floor(mins / 60), m = mins % 60;
    if (h && m) return fa(h) + ' ساعت و ' + fa(m) + ' دقیقه';
    if (h) return fa(h) + ' ساعت';
    return fa(m) + ' دقیقه';
  }

  function updateUsageBadge() {
    if (!ui || !ui.usage) return;
    try {
      chrome.runtime.sendMessage({ action: 'getTodayStat' }, (res) => {
        if (chrome.runtime.lastError || !res || !ui || !ui.usage) return;
        const d = fmtDuration(res.watchSeconds);
        ui.usage.textContent = d ? 'امروز تا الان: ' + d + ' توی یوتیوب بودی' : 'امروز هنوز وقتت رو تو یوتیوب نگذروندی';
        ui.usage.classList.add('ready');
      });
    } catch (_) {}
  }

  // ---------------- Active watch-time tracking ----------------
  // Counts only while: overlay is NOT active, tab is visible, and window is focused.
  let trackMark = performance.now();
  let trackWasActive = false;   // state during the interval that just ended
  let pendingByDate = {};   // { 'YYYY-MM-DD': seconds } not yet acknowledged by background
  let lastFlush = performance.now();
  let entryRecorded = false;

  function localDateKey(d) {
    const p = (n) => String(n).padStart(2, '0');
    return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  }

  function isActivelyWatching() {
    return !locked && document.visibilityState === 'visible' && windowFocused;
  }

  function trackCollect() {
    const now = performance.now();
    let dt = Math.max(0, now - trackMark);
    trackMark = now;
    // Attribute the interval that just ended to the state it was spent in, so the
    // moments right before a tab-hide / blur / lock are still counted correctly.
    if (trackWasActive && dt <= 60000) {   // >60s gap = sleep/frozen tab, ignore
      const k = localDateKey(new Date());
      pendingByDate[k] = (pendingByDate[k] || 0) + dt / 1000;
    }
    trackWasActive = isActivelyWatching();
  }

  function trackFlush() {
    trackCollect();
    const batch = pendingByDate;
    pendingByDate = {};
    lastFlush = performance.now();
    for (const [date, secs] of Object.entries(batch)) {
      if (!(secs > 0.05)) continue;
      try {
        chrome.runtime.sendMessage({ action: 'addWatchTime', seconds: secs, date }, () => {
          if (chrome.runtime.lastError) {
            // service worker unavailable: keep it for the next flush
            pendingByDate[date] = (pendingByDate[date] || 0) + secs;
          }
        });
      } catch (_) {
        pendingByDate[date] = (pendingByDate[date] || 0) + secs;
      }
    }
  }

  function recordEntryOnce() {
    if (entryRecorded) return;
    if (document.visibilityState !== 'visible') return; // background-opened tab: count when first viewed
    entryRecorded = true;
    try { chrome.runtime.sendMessage({ action: 'recordEntry' }, () => void chrome.runtime.lastError); } catch (_) {}
  }

  setInterval(() => {
    trackCollect();
    if (performance.now() - lastFlush >= 5000) trackFlush();
  }, 1000);

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') trackFlush();
    else { trackCollect(); recordEntryOnce(); }
  });
  window.addEventListener('blur', () => { trackFlush(); });
  window.addEventListener('pagehide', () => { trackFlush(); });
  document.addEventListener('freeze', () => { trackFlush(); });

  // ---------------- Buttons ----------------
  function onCloseTab() {
    ui.close.disabled = true;
    ui.close.textContent = 'در حال بستن…';
    try {
      chrome.runtime.sendMessage({ action: 'closeTab' }, (res) => {
        if (chrome.runtime.lastError || !res || !res.ok) {
          // fallback
          try { window.close(); } catch (_) {}
          ui.close.disabled = false;
          ui.close.textContent = 'بستن این تب';
        }
      });
    } catch (_) {
      try { window.close(); } catch (__) {}
    }
  }

  function onContinue() {
    if (!finished || remainingMs > 0) return;
    unlock();
  }

  // ---------------- Shorts next/prev detection ----------------
  // YouTube may change /shorts/<id> without firing yt-navigate-finish, so this is also
  // polled frequently. Any change from one Short ID to another (next, previous, or back
  // to a previously seen Short) re-triggers the full mindful pause.
  function checkShortsSwitch() {
    const id = shortId(location.href);
    if (id === lastShortId) return;
    const prev = lastShortId;
    lastShortId = id;
    if (!prev || !id) return;            // entering or leaving Shorts is handled elsewhere
    if (!settings.pauseOnShortsSwitch) return;
    lock('shorts');                      // also restarts the countdown if already locked
  }
  setInterval(checkShortsSwitch, 200);

  // ---------------- SPA navigation ----------------
  function onNavigate() {
    checkShortsSwitch();
    const href = location.href;
    if (href === lastUrl) return;
    lastUrl = href;
    const key = videoKey(href);
    const prevKey = lastVideoKey;
    const changed = key !== lastVideoKey;
    lastVideoKey = key;
    if (!changed) return;
    if (locked) return; // already pausing
    const fromShort = /^\/shorts\//.test(prevKey);
    const toShort = shortId(href) !== null;
    if (fromShort && toShort) return; // Shorts -> Shorts is governed by pauseOnShortsSwitch only
    if (settings.pauseOnSameTabNav) {
      const u = new URL(href);
      if (u.pathname === '/watch' || u.pathname.startsWith('/shorts/')) lock('open');
    }
  }
  document.addEventListener('yt-navigate-finish', onNavigate, true);
  window.addEventListener('popstate', () => setTimeout(onNavigate, 0));
  window.addEventListener('yt-page-data-updated', onNavigate, true);
  setInterval(onNavigate, 800);

  // ---------------- Keep overlay alive if YouTube rewrites DOM ----------------
  const domObserver = new MutationObserver(() => {
    if (locked && host && !host.isConnected && document.documentElement) {
      document.documentElement.appendChild(host);
    }
    if (locked) pauseAllMedia();
  });
  domObserver.observe(document, { childList: true, subtree: true });

  // ---------------- Settings ----------------
  function normalize(s) {
    const out = Object.assign({}, DEFAULTS, s || {});
    out.pauseSeconds = Math.max(5, Math.min(300, parseInt(out.pauseSeconds, 10) || 30));
    out.pauseOnSameTabNav = !!out.pauseOnSameTabNav;
    out.pauseOnShortsSwitch = out.pauseOnShortsSwitch !== false;
    out.hideHomeAndShorts = !!out.hideHomeAndShorts;
    out.watchReminderMinutes = [0, 10, 15, 20, 30].includes(Number(out.watchReminderMinutes)) ? Number(out.watchReminderMinutes) : 0;
    return out;
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'sync') return;
    const next = Object.assign({}, settings);
    for (const k of Object.keys(DEFAULTS)) if (changes[k]) next[k] = changes[k].newValue;
    settings = normalize(next);
    applyHideSetting();
    if (!locked) startLoop();
  });

  // Start: show overlay immediately with defaults (no flash), then apply stored settings.
  function boot() {
    if (!document.documentElement) {
      requestAnimationFrame(boot);
      return;
    }
    lock('open');
    recordEntryOnce();
    chrome.storage.sync.get(DEFAULTS).then((s) => {
      settings = normalize(s);
      settingsLoaded = true;
      applyHideSetting();
      // If the user hasn't started waiting yet (tab in background) adjust duration to the saved value.
      if (locked && !finished) {
        const newTotal = settings.pauseSeconds * 1000;
        if (newTotal !== totalMs) {
          const elapsed = totalMs - remainingMs;
          totalMs = newTotal;
          remainingMs = Math.max(0, newTotal - elapsed);
          if (remainingMs === 0) finished = true;
          render();
        }
      }
    }).catch(() => { settingsLoaded = true; });
  }
  boot();
})();
