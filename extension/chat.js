// Bigin Pilot chat: the client for the local Pilot server (bigin-studio-chat-app/server).
//
// The server owns the conversation (messages, tool activity, permission requests). This file connects to it,
// keeps a copy of its items in `LensChat.state`, and tells the panel when anything changes.
//
// Connecting: the panel asks the launcher (native host com.bigin.copilot, see ../launcher) for your Bigin Studio
// projects and starts the Pilot server of the one you pick. Without the launcher you can still start a server
// by hand: node server/bin/copilot.js <project> --extension-id <id>   (the id is in ../EXTENSION_ID.txt).
// A server uses the first free port from 4545; to pick another, run in the panel's console:
//   localStorage.setItem('copilot-port', '4546')
(function () {
  const FIRST_PORT = 4545;
  const PORT_TRIES = 20;
  const RETRY_MS = 3000;
  const subscribers = new Set();

  const HOST = 'com.bigin.copilot';
  const state = {
    items: [], running: false, settings: { model: '', effort: '', mode: 'auto', redact: true }, project: null, error: '',
    // What the launcher (native host) told us: null until asked, then { available, error, studio, projects, claude, busy }.
    launcher: null,
  };
  let preferredPort = 0;
  let base = '';
  let token = '';
  let source = null;
  let retryTimer = null;
  let connecting = false;

  const notify = () => { for (const fn of [...subscribers]) { try { fn(state); } catch (e) { console.error(e); } } };
  const ports = () => {
    if (preferredPort) return [preferredPort];
    const saved = Number(localStorage.getItem('copilot-port'));
    return saved > 0 ? [saved] : Array.from({ length: PORT_TRIES }, (_, i) => FIRST_PORT + i);
  };

  async function request(path, { method = 'GET', body } = {}) {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { 'x-copilot-token': token, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.ok === false) throw new Error(data?.error?.message || `Request failed (${response.status}).`);
    return data;
  }

  // Asks each candidate port for the token. Only a server started with this extension's id answers.
  async function pair() {
    let refused = false;
    for (const port of ports()) {
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 800);
        const response = await fetch(`http://127.0.0.1:${port}/api/pair`, { method: 'POST', headers: { 'x-copilot-pair': '1' }, signal: controller.signal });
        clearTimeout(timer);
        if (response.ok) { base = `http://127.0.0.1:${port}`; token = (await response.json()).token; return true; }
        refused = true;
      } catch { /* nothing listens here */ }
    }
    state.error = refused
      ? `A Pilot server is running but does not accept this extension. Start it with --extension-id ${chrome.runtime.id}.`
      : 'No Pilot server is running for a project yet.';
    return false;
  }

  // Claude asked to look at the page: the panel's handler does it in the user's tab and the answer goes back.
  async function answerPage({ id, tool, args }) {
    let body;
    try {
      if (typeof LensChat.onPageRequest !== 'function') throw new Error('This panel cannot look at the page.');
      body = { id, ok: true, result: await LensChat.onPageRequest({ tool, args }) };
    } catch (e) { body = { id, ok: false, error: e.message || String(e) }; }
    try { await request('/api/page/result', { method: 'POST', body }); } catch { /* the call timed out meanwhile */ }
  }

  function applyEvent(event) {
    switch (event.channel) {
      case 'hello': Object.assign(state, { items: event.state.items, running: event.state.running, settings: event.state.settings, project: event.state.project, error: '' }); break;
      case 'upsert': {
        const index = state.items.findIndex((item) => item.uid === event.item.uid);
        if (index >= 0) state.items[index] = event.item; else state.items.push(event.item);
        break;
      }
      case 'items': state.items = event.items; break;
      case 'running': state.running = event.running; break;
      case 'settings': state.settings = event.settings; break;
      case 'page-request': answerPage(event); return;
      default: return;
    }
    notify();
  }

  function stream() {
    source = new EventSource(`${base}/api/events?t=${encodeURIComponent(token)}`);
    source.onmessage = (message) => { try { LensChat.connected = true; applyEvent(JSON.parse(message.data)); } catch (e) { console.error(e); } };
    source.onerror = () => {
      // The server went away or restarted (it has a new token then): start over.
      source.close(); source = null;
      LensChat.connected = false; token = '';
      state.running = false; notify();
      scheduleRetry();
    };
  }

  function scheduleRetry() {
    clearTimeout(retryTimer);
    retryTimer = setTimeout(() => LensChat.connect(), RETRY_MS);
  }

  // One message to the launcher (the native host). Rejects when the host is not installed.
  function native(message) {
    return new Promise((resolve, reject) => {
      try {
        chrome.runtime.sendNativeMessage(HOST, message, (reply) => {
          if (chrome.runtime.lastError) { reject(new Error(chrome.runtime.lastError.message)); return; }
          if (!reply || reply.ok === false) { reject(Object.assign(new Error(reply?.error?.message || 'The launcher failed.'), { code: reply?.error?.code })); return; }
          resolve(reply);
        });
      } catch (e) { reject(e); }
    });
  }

  async function refreshLauncher() {
    const launcher = state.launcher || { available: null, error: '', studio: { running: false }, projects: [], claude: null, busy: false };
    state.launcher = launcher;
    try {
      await native({ type: 'hello' });
      const [suggest, assistants] = await Promise.all([native({ type: 'suggest' }), native({ type: 'assistants' })]);
      Object.assign(launcher, { available: true, error: '', studio: suggest.studio, projects: suggest.projects, claude: assistants.claude });
      watchServers(suggest.projects);
    } catch (e) {
      Object.assign(launcher, { available: false, error: e.message || String(e), projects: [], claude: null });
    }
    notify();
  }

  // A light refresh of what Bigin Studio and the launcher report (open tabs, dev servers, running Pilot servers).
  // It tells the panel only when something changed, so the list does not redraw for nothing.
  let syncing = false;
  async function syncLauncher() {
    const launcher = state.launcher;
    if (syncing || !launcher || launcher.available !== true || launcher.busy) return;
    syncing = true;
    try {
      const suggest = await native({ type: 'suggest' });
      if (launcher.busy) return;
      const mark = () => JSON.stringify([launcher.studio, launcher.projects, [...crashed], [...alerts.keys()]]);
      const before = mark();
      launcher.studio = suggest.studio; launcher.projects = suggest.projects;
      watchServers(suggest.projects);
      if (mark() !== before) notify();
    } catch { /* the next tick tries again */ } finally { syncing = false; }
  }
  // Every 2 s while the project list shows, every 6 s behind a chat (the badge and hint depend on it); never while hidden.
  let lastSync = 0;
  setInterval(() => {
    if (document.hidden) return;
    const gap = LensChat.connected ? 6000 : 2000;
    if (Date.now() - lastSync < gap - 100) return;
    lastSync = Date.now();
    syncLauncher();
  }, 1000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) { lastSync = Date.now(); syncLauncher(); } });
  window.addEventListener('focus', () => { lastSync = Date.now(); syncLauncher(); });

  // Starts (or finds) the Pilot server for a project folder, then connects to it.
  async function startProject(dir) {
    const launcher = state.launcher;
    launcher.busy = true; launcher.busyDir = dir; launcher.error = ''; notify();
    try {
      const reply = await native({ type: 'start', dir });
            preferredPort = reply.port;
      closeStream();
      await LensChat.connect();
    } catch (e) { launcher.error = e.message || String(e); }
    launcher.busy = false; launcher.busyDir = '';
    await refreshLauncher();
  }

  // Projects whose dev server was just asked to start with "Start dev server", until it is up (or 90 s pass): the card shows "Booting server".
  // Bigin Studio's API forgets a dev server the moment it crashes (no "error" status is left to read), so a crash is inferred:
  // a start that was seen (Studio reported its port) and then vanished without ever running, or that never showed up in 20 s.
  const booting = new Map(); // dir -> { at, seen }
  const crashed = new Set();
  const isBooting = (dir) => { const b = booting.get(dir); if (b && Date.now() - b.at > 90000) booting.delete(dir); return booting.has(dir); };
  const isCrashed = (dir) => crashed.has(dir);
  // A dev server that was up and is no longer, without the panel's own Stop: the panel tells the user on every tab until it is
  // dismissed or the server runs again. (Studio forgets a crashed server, so "stopped" and "crashed" look the same from here.)
  const wasUp = new Set(), userStopped = new Set(), alerts = new Map(); // dir -> { at }
  const serverAlert = (dir) => alerts.get(dir) || null;
  const dismissAlert = (dir) => { if (alerts.delete(dir)) notify(); };
  function watchServers(projects) {
    for (const p of projects || []) {
      if (p.liveServerRunning) { wasUp.add(p.path); alerts.delete(p.path); userStopped.delete(p.path); }
      else if (wasUp.delete(p.path) && !userStopped.delete(p.path)) alerts.set(p.path, { at: Date.now() });
      if (p.liveServerRunning || p.livePort != null) crashed.delete(p.path); // up, or starting again (maybe from Studio itself)
      const b = booting.get(p.path);
      if (!b) continue;
      if (p.liveServerRunning) { booting.delete(p.path); continue; }
      if (p.livePort != null) { b.seen = true; continue; }
      if (b.seen || Date.now() - b.at > 20000) { booting.delete(p.path); crashed.add(p.path); }
    }
  }

  async function startServices(dir) {
    const launcher = state.launcher;
    launcher.busy = true; launcher.busyDir = dir; launcher.error = ''; notify();
    crashed.delete(dir); alerts.delete(dir); userStopped.delete(dir);
    try { await native({ type: 'studio-start', dir }); booting.set(dir, { at: Date.now(), seen: false }); } catch (e) { launcher.error = e.message || String(e); }
    launcher.busy = false; launcher.busyDir = '';
    await refreshLauncher();
  }

  // Opens the Bigin Studio app and waits for it to be ready (the launcher waits up to 30 s).
  async function launchStudio() {
    const launcher = state.launcher;
    launcher.busy = true; launcher.busyDir = ''; launcher.launching = true; launcher.error = ''; notify();
    try { await native({ type: 'studio-launch' }); } catch (e) { launcher.error = e.message || String(e); }
    launcher.busy = false; launcher.launching = false;
    await refreshLauncher();
  }

  async function stopProject(dir) {
    const launcher = state.launcher;
    launcher.busy = true; launcher.busyDir = dir; launcher.error = ''; notify();
    try { await native({ type: 'stop', dir }); } catch (e) { launcher.error = e.message || String(e); }
    launcher.busy = false; launcher.busyDir = '';
    await refreshLauncher();
  }

  async function stopServices(dir) {
    const launcher = state.launcher;
    launcher.busy = true; launcher.busyDir = dir; launcher.error = ''; notify();
    booting.delete(dir); crashed.delete(dir); alerts.delete(dir); userStopped.add(dir);
    try { await native({ type: 'studio-stop', dir }); } catch (e) { launcher.error = e.message || String(e); }
    launcher.busy = false; launcher.busyDir = '';
    await refreshLauncher();
    await new Promise((r) => setTimeout(r, 1500)); if (!state.launcher.busy) await refreshLauncher();
  }

  // Asks Bigin Studio to open the project's tab (Studio also starts its dev server when it opens one).
  async function openInStudio(dir) {
    const launcher = state.launcher;
    launcher.busy = true; launcher.busyDir = dir; launcher.error = ''; notify();
    try { await native({ type: 'studio-open', dir }); } catch (e) { launcher.error = e.message || String(e); }
    launcher.busy = false; launcher.busyDir = '';
    await refreshLauncher();
    for (const wait of [1500, 3500]) { await new Promise((r) => setTimeout(r, wait)); if (!state.launcher.busy) await refreshLauncher(); }
  }

  function closeStream() {
    clearTimeout(retryTimer);
    if (source) { source.onerror = null; source.close(); source = null; }
    LensChat.connected = false; token = '';
  }

  const LensChat = {
    connected: false,
    state,
    subscribe(fn) { subscribers.add(fn); return () => subscribers.delete(fn); },

    // With the launcher, the panel opens on the project list and connects only when you pick a project.
    // Without it, it looks for a server you started by hand.
    async connect() {
      if (connecting || source) return;
      connecting = true;
      try {
        if (!state.launcher) await refreshLauncher();
        const viaLauncher = state.launcher.available === true;
        if (viaLauncher && !preferredPort) { notify(); return; }
        if (await pair()) stream();
        else { notify(); scheduleRetry(); }
      } finally { connecting = false; }
    },

    // Back to the project picker (the server keeps running).
    disconnect() { closeStream(); preferredPort = 0; state.items = []; state.project = null; state.error = 'Pick a project.'; notify(); refreshLauncher(); },
    refreshLauncher,
    native,
    startProject,
    isBooting, isCrashed, serverAlert, dismissAlert, startServices, openInStudio, stopProject, stopServices, syncLauncher, launchStudio,

    // Called when the user presses send. The server keeps the conversation, so only the new message goes
    // over, with what Bigin Pilot knows about the page. The reply arrives through the event stream.
    //   messages: the conversation so far (the last one is the new message)
    //   context:  { route, selected, changes, brief }
    async send({ messages, context, images }) {
      if (!this.connected) throw new Error(state.error || 'Chat is not connected yet.');
      const text = messages[messages.length - 1]?.text || '';
      await request('/api/chat/send', {
        method: 'POST',
        body: {
          text,
          brief: context?.brief || '',
          elements: Array.isArray(context?.elements) ? context.elements : [],
          page: context?.route ? { url: String(context.route) } : undefined,
          images: images && images.length ? images : undefined,
          now: new Date().toISOString(),
        },
      });
    },

    answer: (id, behavior, always = false, answers) => request('/api/chat/answer', { method: 'POST', body: { id, behavior, always, answers } }),
    stop: () => request('/api/chat/stop', { method: 'POST', body: {} }),
    newChat: () => request('/api/chat/new', { method: 'POST', body: {} }),
    models: () => request('/api/chat/models'),
    sessions: () => request('/api/chat/sessions'),
    resume: (id) => request('/api/chat/resume', { method: 'POST', body: { id } }),
    retry: () => request('/api/chat/retry', { method: 'POST', body: {} }),
    gitStatus: () => request('/api/git/status'),
    gitRevertHunk: (path, index, hunk) => request('/api/git/revert-hunk', { method: 'POST', body: { path, index, hunk } }),
    gitRevert: (paths) => request('/api/git/revert', { method: 'POST', body: { paths } }),
    changeDiff: (uid, file) => request(`/api/chat/change-diff?uid=${encodeURIComponent(uid)}&path=${encodeURIComponent(file)}`),
    undoChanges: (uid) => request('/api/chat/undo', { method: 'POST', body: { uid } }),
    gitDiff: (file) => request(`/api/git/diff?path=${encodeURIComponent(file)}`),
    setSettings: (settings) => request('/api/chat/settings', { method: 'POST', body: settings }),

    // Optional: called by the "Save changes" button with { route, brief }.
    // Not defined, so Save changes copies the brief for Claude to the clipboard.
    // async save({ route, brief }) {},
  };

  window.LensChat = LensChat;
  LensChat.connect();
})();
