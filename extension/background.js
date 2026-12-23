// Opens Bigin Pilot, and fetches the page's stylesheets for its class browser.
//
// Clicking the toolbar icon (or Alt+Shift+L) opens Bigin Pilot in Chrome's side panel, beside the page. Browsers that
// do not show side panels for extensions (Arc) can use a window of its own instead, docked beside the browser window.
// Settings > "Open Bigin Pilot in" keeps the choice in chrome.storage.local as `panelPlace` ('side' or 'window').
// Both load panel.html?tab=<id>, which works with that one tab; the window's adds &window=1.

const PANEL = chrome.runtime.getURL('panel.html');
const WIDTH = 420;      // the window's width, about that of a wide side panel
const MIN_PAGE = 640;   // the browser window is not made narrower than this to make room

let place = 'side';
const placeLoaded = chrome.storage.local.get('panelPlace').then(({ panelPlace }) => {
  place = panelPlace === 'window' ? 'window' : 'side';
  return applyPlace();
}, () => {});
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.panelPlace) { place = changes.panelPlace.newValue === 'window' ? 'window' : 'side'; applyPlace(); }
});

// In side-panel mode Chrome itself opens the panel on a click; in window mode the click comes to onClicked below.
function applyPlace() {
  const side = chrome.sidePanel;
  if (typeof side?.setPanelBehavior !== 'function') return Promise.resolve();
  return side.setPanelBehavior({ openPanelOnActionClick: place === 'side' }).catch((e) => console.warn(e));
}
applyPlace();

chrome.action.onClicked.addListener(async (tab) => {
  await placeLoaded;
  if (place === 'window' || typeof chrome.sidePanel?.open !== 'function') openWindow(tab).catch((e) => console.warn(e));
});

// ---------- Window mode ----------

// Bigin Pilot's windows: [{ windowId, tab (the tab it works with) }]. Asked each time, since the worker may have slept.
async function pilotWindows() {
  const all = await chrome.windows.getAll({ populate: true, windowTypes: ['popup'] }).catch(() => []);
  const found = [];
  for (const w of all) {
    for (const t of w.tabs || []) {
      if (!t.url?.startsWith(PANEL)) continue;
      const q = new URL(t.url).searchParams;
      if (q.get('window') === '1') found.push({ windowId: w.id, tab: Number(q.get('tab')) });
    }
  }
  return found;
}

async function focusWindow(id) {
  try {
    if ((await chrome.windows.get(id)).state === 'minimized') await chrome.windows.update(id, { state: 'normal' });
    await chrome.windows.update(id, { focused: true });
  } catch { /* gone meanwhile */ }
}

// One window per browser window: clicking the icon again on the same tab brings it to the front; on another tab of that
// browser window, the window moves over to that tab. Otherwise a new one opens at the right side of the browser window.
async function openWindow(tab) {
  const url = `${PANEL}?tab=${tab.id}&window=1`;
  const windows = await pilotWindows();
  const own = windows.find((w) => w.tab === tab.id);
  if (own) { await focusWindow(own.windowId); return; }
  for (const w of windows) {
    const worksWith = await chrome.tabs.get(w.tab).catch(() => null);
    if (worksWith?.windowId !== tab.windowId) continue;
    const [pt] = (await chrome.tabs.query({ windowId: w.windowId })) || [];
    if (pt) await chrome.tabs.update(pt.id, { url });
    await focusWindow(w.windowId);
    return;
  }
  const main = await chrome.windows.get(tab.windowId).catch(() => null);
  const size = { width: WIDTH, height: Math.max(480, main?.height || 800) };
  const bounds = main ? { ...size, left: Math.max(0, (main.left || 0) + (main.width || 0) - WIDTH), top: main.top || 0 } : size;
  try { await chrome.windows.create({ url, type: 'popup', focused: true, ...bounds }); }
  catch { await chrome.windows.create({ url, type: 'popup', focused: true, ...size }); } // bounds the browser would not take
}

// Beside the browser window where the screen has room for it, else the browser window gets narrower by its width, as it
// would for a side panel. Never over the page. The browser window's size from before is kept, to give back on close.
async function dock(panelWindowId, tabId, screen) {
  const worksWith = await chrome.tabs.get(tabId).catch(() => null);
  const main = worksWith ? await chrome.windows.get(worksWith.windowId).catch(() => null) : null;
  if (!main) return;
  const right = screen.left + screen.width;
  const top = Math.max(screen.top, main.top ?? screen.top);
  const height = Math.min(main.height ?? screen.height, screen.top + screen.height - top);
  const mainRight = (main.left ?? 0) + (main.width ?? 0);
  let left = mainRight;                              // beside the browser window
  if (left + WIDTH > right) {                        // no room beside it: make the browser window narrower
    const width = right - WIDTH - (main.left ?? 0);
    left = right - WIDTH;
    if (width >= MIN_PAGE) {
      const saved = await chrome.storage.session.get('docks').then((v) => v.docks || {}).catch(() => ({}));
      saved[panelWindowId] = { main: main.id, state: main.state, left: main.left, top: main.top, width: main.width, height: main.height };
      await chrome.storage.session.set({ docks: saved }).catch(() => {});
      await chrome.windows.update(main.id, { state: 'normal', left: main.left, top: main.top, width, height: main.height }).catch(() => {});
    }
  }
  await chrome.windows.update(panelWindowId, { left, top, width: WIDTH, height }).catch(() => {});
}

chrome.windows.onRemoved.addListener(async (id) => {
  const docks = await chrome.storage.session.get('docks').then((v) => v.docks || {}).catch(() => ({}));
  const rec = docks[id];
  if (!rec) return;
  delete docks[id];
  await chrome.storage.session.set({ docks }).catch(() => {});
  const main = await chrome.windows.get(rec.main).catch(() => null);
  if (!main) return;
  const back = rec.state === 'maximized' || rec.state === 'fullscreen' ? { state: rec.state } : { state: 'normal', left: rec.left, top: rec.top, width: rec.width, height: rec.height };
  chrome.windows.update(main.id, back).catch(() => {});
});

// A tab that closes takes its Pilot window along, as it would its side panel.
chrome.tabs.onRemoved.addListener(async (tabId) => {
  for (const w of await pilotWindows()) if (w.tab === tabId) chrome.windows.remove(w.windowId).catch(() => {});
});

chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (msg?.type === 'css') {
    // The page's own stylesheets are cross-origin, so the page cannot read their rules; fetch the text here.
    const urls = (msg.urls || []).filter((u) => /^https?:/.test(u)).slice(0, 14);
    Promise.all(urls.map((u) => fetch(u, { credentials: 'omit' }).then((r) => (r.ok ? r.text() : '')).catch(() => '')))
      .then((texts) => reply({ texts: texts.filter((t) => t && t.length < 8000000) }))
      .catch((e) => reply({ error: e.message }));
    return true;
  }
  // The window has opened and knows the screen: fit it in beside the browser window.
  if (msg?.pilotDock && sender.tab?.windowId != null && Number.isInteger(msg.pilotDock.tab)) {
    const s = msg.pilotDock.screen || {};
    if (['left', 'top', 'width', 'height'].every((k) => Number.isFinite(s[k]))) dock(sender.tab.windowId, msg.pilotDock.tab, s).catch(() => {});
    return false;
  }
  // Settings > "Open Bigin Pilot in": to a window now (the side panel that asked closes itself) or back to the side panel
  // (the click in the panel has just asked Chrome for it, so this window is no longer needed).
  if (msg?.pilotPlace && Number.isInteger(msg.pilotPlace.tab) && ['side', 'window'].includes(msg.pilotPlace.place)) {
    const { tab: tabId, place: next } = msg.pilotPlace;
    (async () => {
      await chrome.storage.local.set({ panelPlace: next });
      place = next; await applyPlace();
      const tab = await chrome.tabs.get(tabId).catch(() => null);
      if (next === 'window' && tab) {
        await openWindow(tab); // the side panel that asked closes itself when it hears back
      } else {
        for (const w of await pilotWindows()) if (w.tab === tabId) chrome.windows.remove(w.windowId).catch(() => {});
      }
      reply({ ok: true });
    })().catch((e) => reply({ ok: false, error: e.message }));
    return true;
  }
  return false;
});
