// مکث یوتیوب — service worker
const DEFAULTS = {
  pauseSeconds: 30,
  pauseOnSameTabNav: false,
  pauseOnShortsSwitch: true,
  hideHomeAndShorts: false,
  watchReminderMinutes: 0
};

chrome.runtime.onInstalled.addListener(async () => {
  const cur = await chrome.storage.sync.get(DEFAULTS);
  await chrome.storage.sync.set(cur);
});

function dateKey(d) {
  const p = (n) => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
}
function todayKey() { return dateKey(new Date()); }

// ---------------------------------------------------------------------------
// Per-day stats in chrome.storage.local:
//   dailyStats = { 'YYYY-MM-DD': { watchSeconds, closedCount, enteredCount } }
// All writes are serialized through one queue in the service worker, so
// concurrent tabs can never overwrite each other's increments.
// Legacy v1.0 stored closes in closedStats ({date: count}); it is migrated once.
// ---------------------------------------------------------------------------
let statQueue = Promise.resolve();
function enqueue(fn) {
  const run = statQueue.then(fn);
  statQueue = run.catch(() => {});
  return run;
}

async function loadStats() {
  const data = await chrome.storage.local.get({ dailyStats: {}, closedStats: null });
  const stats = data.dailyStats && typeof data.dailyStats === 'object' ? data.dailyStats : {};
  if (data.closedStats && typeof data.closedStats === 'object') {
    for (const [k, v] of Object.entries(data.closedStats)) {
      const day = stats[k] || { watchSeconds: 0, closedCount: 0, enteredCount: 0 };
      day.closedCount = (day.closedCount || 0) + (Number(v) || 0);
      stats[k] = day;
    }
    await chrome.storage.local.set({ dailyStats: stats });
    await chrome.storage.local.remove('closedStats');
  }
  return stats;
}

function dayOf(stats, key) {
  const d = stats[key] || {};
  return {
    watchSeconds: Number(d.watchSeconds) || 0,
    closedCount: Number(d.closedCount) || 0,
    enteredCount: Number(d.enteredCount) || 0
  };
}

function addToDay(field, amount, key) {
  return enqueue(async () => {
    const stats = await loadStats();
    const k = key && /^\d{4}-\d{2}-\d{2}$/.test(key) ? key : todayKey();
    const day = dayOf(stats, k);
    day[field] += amount;
    stats[k] = day;
    await chrome.storage.local.set({ dailyStats: stats });
    return day;
  });
}

function buildSummary(stats) {
  const today = new Date();
  const tKey = dateKey(today);
  const days = [];
  for (let i = 6; i >= 0; i--) {
    const d = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
    const k = dateKey(d);
    days.push({ key: k, weekday: d.getDay(), ...dayOf(stats, k) });
  }
  let totalWatchSeconds = 0, totalClosed = 0, totalEntered = 0, recordedDays = 0;
  for (const v of Object.values(stats)) {
    totalWatchSeconds += Number(v && v.watchSeconds) || 0;
    totalClosed += Number(v && v.closedCount) || 0;
    totalEntered += Number(v && v.enteredCount) || 0;
    recordedDays++;
  }
  const weekWatchSeconds = days.reduce((a, d) => a + d.watchSeconds, 0);
  return {
    today: { key: tKey, ...dayOf(stats, tKey) },
    days,
    weekWatchSeconds,
    weekAvgSeconds: weekWatchSeconds / 7,
    totalWatchSeconds,
    totalClosed,
    totalEntered,
    recordedDays
  };
}

function getSummary() {
  return enqueue(async () => buildSummary(await loadStats()));
}

function isYouTubeSender(sender) {
  if (!sender || sender.id !== chrome.runtime.id) return false;
  const url = (sender.tab && sender.tab.url) || sender.url || '';
  try {
    const h = new URL(url).hostname;
    return h === 'youtube.com' || h.endsWith('.youtube.com');
  } catch (_) {
    return false;
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.action !== 'string') return false;
  if (!sender || sender.id !== chrome.runtime.id) return false;

  if (msg.action === 'closeTab') {
    if (!isYouTubeSender(sender) || !sender.tab || sender.tab.id == null) {
      sendResponse({ ok: false });
      return false;
    }
    const tabId = sender.tab.id;
    addToDay('closedCount', 1).then(() => chrome.tabs.remove(tabId))
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg.action === 'addWatchTime') {
    if (!isYouTubeSender(sender)) { sendResponse({ ok: false }); return false; }
    const secs = Number(msg.seconds);
    // sanity bound: a single flush should never exceed a few minutes
    if (!Number.isFinite(secs) || secs <= 0 || secs > 600) { sendResponse({ ok: false }); return false; }
    addToDay('watchSeconds', secs, msg.date)
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg.action === 'recordEntry') {
    if (!isYouTubeSender(sender)) { sendResponse({ ok: false }); return false; }
    addToDay('enteredCount', 1)
      .then(() => sendResponse({ ok: true }))
      .catch(() => sendResponse({ ok: false }));
    return true;
  }

  if (msg.action === 'getTodayStat') {
    getSummary().then((s) => sendResponse({
      count: s.today.closedCount,
      watchSeconds: s.today.watchSeconds,
      enteredCount: s.today.enteredCount
    })).catch(() => sendResponse({ count: 0, watchSeconds: 0 }));
    return true;
  }

  if (msg.action === 'getStats') {
    getSummary().then((s) => sendResponse(s)).catch(() => sendResponse(null));
    return true;
  }

  if (msg.action === 'resetStats') {
    // only from extension pages (popup), never from web content
    if (sender.tab && isYouTubeSender(sender)) { sendResponse({ ok: false }); return false; }
    enqueue(async () => {
      await chrome.storage.local.remove(['dailyStats', 'closedStats']);
    }).then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false }));
    return true;
  }

  return false;
});
