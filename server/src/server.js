// The Pilot HTTP server: one per project, bound to 127.0.0.1, driving one ClaudeChat.
//
// Auth model (any website can call localhost, so every route is authenticated):
//   - A random 48-hex token per server start, sent as `x-copilot-token` (SSE: `?t=`), compared in constant time.
//   - The Host header must be this server's own loopback address.
//   - A request with an Origin header is accepted only from `chrome-extension://<extensionId>`; with no
//     extensionId configured, no browser origin is accepted at all. Requests with no Origin (curl, the launcher)
//     are fine because they still need the token. (Pairing is a POST because Chrome sends no Origin on GETs from an
//     extension page that has host permissions, but does send it on POSTs.)
//   - POST /api/pair hands the token to that one extension origin (header `x-copilot-pair: 1`), nobody else.
import { createServer } from 'node:http';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { ClaudeChat } from './claude.js';
import { listSessions, loadSession } from './history.js';
import { gitStatus, gitDiff, gitRevert, gitRevertHunk, treeDiff, undoTurn } from './git.js';

export const VERSION = '1.0.0';
const MAX_BODY = 25 * 1024 * 1024; // a few screenshots as base64
const SSE_PING_MS = 25000;
export const READ_PAGE_TOOLS = ['page_info', 'page_screenshot', 'page_read', 'page_element', 'page_console']; // these only look: Claude may use them freely
// These change the page. They are never on Claude's allow-list, so each use shows an approval card in the chat first.
export const ACT_PAGE_TOOLS = ['page_click', 'page_type', 'page_key', 'page_scroll', 'page_select', 'page_navigate'];
export const PAGE_TOOLS = [...READ_PAGE_TOOLS, ...ACT_PAGE_TOOLS];
const PAGE_WAIT_MS = 25000;
const MAX_PAGE_TEXT = 60000;
const MAX_PAGE_IMAGE = 6 * 1024 * 1024; // base64 characters

const fail = (status, code, message) => Object.assign(new Error(message), { status, code });

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
}

export function projectKey(dir) {
  return createHash('sha256').update(dir).digest('hex').slice(0, 16);
}

export function createCopilotServer({ projectDir, cwd, chat, extensionId = '', token = randomBytes(24).toString('hex'), logger = console } = {}) {
  const claude = chat || new ClaudeChat({ cwd });
  const clients = new Set();
  let server = null;
  let port = null;
  const allowedOrigin = extensionId ? `chrome-extension://${extensionId}` : null;

  // ---- events -----------------------------------------------------------------------------------

  const publish = (event) => {
    const frame = `data: ${JSON.stringify(event)}\n\n`;
    for (const client of clients) client.write(frame);
  };
  claude.on('upsert', (item) => publish({ channel: 'upsert', item }));
  claude.on('reset-items', (items) => publish({ channel: 'items', items }));
  claude.on('running', (running) => publish({ channel: 'running', running }));
  claude.on('settings', (settings) => publish({ channel: 'settings', settings }));
  claude.on('turn-end', (info) => publish({ channel: 'turn-end', ...info }));

  // ---- page tools: Claude asks, the panel looks at the user's tab and answers ----------------------
  const pagePending = new Map();
  let pageSeq = 0;
  async function callPage(tool, args) {
    if (!PAGE_TOOLS.includes(tool)) throw fail(400, 'BAD_REQUEST', 'Unknown page tool.');
    // The eye is off: ask the user in the chat instead of just failing.
    if (claude.settings.redact !== false) {
      if (!clients.size) throw fail(409, 'NO_PANEL', 'The Bigin Pilot panel is not open, so the user cannot be asked.');
      const allowed = await claude.askPageAccess(tool);
      if (!allowed) throw fail(403, 'PAGE_DENIED', 'The user did not allow Claude to see the page. Do not ask again unless they bring it up; work from the code instead.');
    }
    if (!clients.size) throw fail(409, 'NO_PANEL', 'The Bigin Pilot panel is not open, so the page cannot be looked at.');
    const id = `pg-${++pageSeq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { pagePending.delete(id); reject(fail(504, 'PAGE_TIMEOUT', 'The page did not answer in time.')); }, PAGE_WAIT_MS);
      pagePending.set(id, { resolve, reject, timer });
      publish({ channel: 'page-request', id, tool, args: args && typeof args === 'object' ? args : {} });
    });
  }
  function pageResult({ id, ok, result, error }) {
    const entry = pagePending.get(id);
    if (!entry) throw fail(409, 'NOT_PENDING', 'No such request.');
    pagePending.delete(id); clearTimeout(entry.timer);
    if (ok !== true) { entry.reject(fail(422, 'PAGE_ERROR', String(error || 'The page could not be read.').slice(0, 400))); return; }
    const text = typeof result?.text === 'string' ? result.text.slice(0, MAX_PAGE_TEXT) : '';
    const image = result?.image && typeof result.image.data === 'string' && result.image.data.length <= MAX_PAGE_IMAGE && /^image\/(png|jpeg|webp)$/.test(result.image.mime || '')
      ? { data: result.image.data, mime: result.image.mime } : null;
    // The user sees what Claude saw: a screenshot is added to the conversation as its own item.
    if (image) claude.upsert({ kind: 'shot', uid: `shot:${id}`, image });
    entry.resolve({ text, image });
  }

  const state = () => ({ project: { key: projectKey(projectDir || cwd), name: String(projectDir || cwd).split('/').filter(Boolean).pop() }, ...claude.snapshot() });

  // ---- request handling ----------------------------------------------------------------------

  function corsHeaders(request) {
    const origin = request.headers.origin;
    if (!origin || origin !== allowedOrigin) return {};
    return {
      'access-control-allow-origin': origin,
      'access-control-allow-headers': 'content-type, x-copilot-token, x-copilot-pair',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      vary: 'origin'
    };
  }

  function checkRequest(request, url) {
    const host = String(request.headers.host || '').toLowerCase();
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) throw fail(403, 'FORBIDDEN', 'Request refused.');
    const origin = request.headers.origin;
    if (origin !== undefined && origin !== allowedOrigin) throw fail(403, 'FORBIDDEN', 'Request refused.');
    if (request.method === 'OPTIONS') return 'preflight';
    if (url.pathname === '/api/pair') {
      if (!allowedOrigin || origin !== allowedOrigin || request.headers['x-copilot-pair'] !== '1') throw fail(403, 'FORBIDDEN', 'Request refused.');
      return 'pair';
    }
    const given = request.headers['x-copilot-token'] ?? (url.pathname === '/api/events' ? url.searchParams.get('t') : null);
    if (!given || !safeEqual(given, token)) throw fail(401, 'UNAUTHORIZED', 'Missing or invalid token.');
    return 'ok';
  }

  function readJson(request) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      request.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY) { reject(fail(413, 'PAYLOAD_TOO_LARGE', 'Request body too large.')); request.destroy(); return; }
        chunks.push(chunk);
      });
      request.on('end', () => {
        if (!chunks.length) { resolve({}); return; }
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch { reject(fail(400, 'BAD_REQUEST', 'Invalid JSON.')); }
      });
      request.on('error', () => reject(fail(400, 'BAD_REQUEST', 'Invalid request.')));
    });
  }

  function openEvents(request, response, headers) {
    response.writeHead(200, { ...headers, 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
    response.write(`data: ${JSON.stringify({ channel: 'hello', state: state() })}\n\n`);
    clients.add(response);
    const timer = setInterval(() => response.write(': ping\n\n'), SSE_PING_MS);
    timer.unref?.();
    request.on('close', () => { clearInterval(timer); clients.delete(response); });
  }

  async function route(request, response, url, headers) {
    const method = request.method;
    const pathname = url.pathname;
    const reply = (status, body) => {
      const text = JSON.stringify(body);
      response.writeHead(status, { ...headers, 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store' });
      response.end(text);
    };
    const need = (expected) => { if (method !== expected) throw fail(405, 'METHOD_NOT_ALLOWED', 'Method not allowed.'); };

    switch (pathname) {
      case '/api/ping': need('GET'); return reply(200, { ok: true, version: VERSION });
      case '/api/pair': need('POST'); return reply(200, { ok: true, token });
      case '/api/state': need('GET'); return reply(200, { ok: true, state: state() });
      case '/api/events': need('GET'); return openEvents(request, response, headers);
      case '/api/git/status': { need('GET'); const result = await gitStatus(projectDir || cwd); return reply(result.ok ? 200 : 422, result); }
      case '/api/git/diff': { need('GET'); const result = await gitDiff(projectDir || cwd, url.searchParams.get('path')); return reply(result.ok ? 200 : (result.status || 422), result); }
      case '/api/git/revert': { need('POST'); const body = await readJson(request); const result = await gitRevert(projectDir || cwd, body.paths); return reply(result.ok ? 200 : (result.status || 422), result); }
      case '/api/git/revert-hunk': { need('POST'); const body = await readJson(request); const result = await gitRevertHunk(projectDir || cwd, body.path, body.index, body.hunk); return reply(result.ok ? 200 : (result.status || 422), result); }
      case '/api/chat/change-diff': {
        // One file of a "files changed" card in the chat: the diff between the tree before and after that turn.
        need('GET');
        const card = claude.items.find((item) => item.kind === 'changes' && item.uid === url.searchParams.get('uid'));
        const file = card?.files.find((item) => item.path === url.searchParams.get('path'));
        if (!file) throw fail(404, 'NOT_FOUND', 'That change is no longer available.');
        const result = await treeDiff(claude.cwd, card.before, card.after, file);
        return reply(result.ok ? 200 : (result.status || 422), result);
      }
      case '/api/chat/undo': {
        need('POST');
        if (claude.running) throw fail(409, 'BUSY', 'Claude is still working.');
        const body = await readJson(request);
        const card = claude.items.find((item) => item.kind === 'changes' && item.uid === body.uid);
        if (!card) throw fail(404, 'NOT_FOUND', 'That change is no longer available.');
        const result = await undoTurn(claude.cwd, card.before, card.after, card.files.filter((file) => !(card.reverted || []).includes(file.path)));
        if (result.ok) claude.upsert({ ...card, reverted: [...(card.reverted || []), ...result.reverted] });
        return reply(result.ok ? 200 : (result.status || 422), result);
      }
      case '/api/page/call': { need('POST'); const body = await readJson(request); return reply(200, { ok: true, result: await callPage(body.tool, body.args) }); }
      case '/api/page/result': { need('POST'); pageResult(await readJson(request)); return reply(200, { ok: true }); }
      case '/api/chat/send': need('POST'); claude.send(await readJson(request)); return reply(200, { ok: true });
      case '/api/chat/stop': need('POST'); claude.stop(); return reply(200, { ok: true });
      case '/api/chat/new': need('POST'); claude.newChat(); return reply(200, { ok: true });
      case '/api/chat/models': {
        need('GET');
        try { const models = await claude.models(); return reply(200, { ok: true, models, commands: claude.commandsList || [] }); }
        catch { return reply(200, { ok: true, models: [], commands: claude.commandsList || [] }); } // the panel then uses its built-in list
      }
      case '/api/chat/sessions': need('GET'); return reply(200, { ok: true, current: claude.sessionId, sessions: await listSessions(claude.cwd) });
      case '/api/chat/resume': {
        need('POST');
        const body = await readJson(request);
        const items = typeof body.id === 'string' ? await loadSession(claude.cwd, body.id) : null;
        if (!items) throw fail(404, 'NOT_FOUND', 'That conversation was not found.');
        claude.resume(body.id, items);
        return reply(200, { ok: true });
      }
      case '/api/chat/retry': need('POST'); claude.retry(); return reply(200, { ok: true });
      case '/api/chat/answer': {
        need('POST');
        const body = await readJson(request);
        if (typeof body.id !== 'string' || !['allow', 'deny'].includes(body.behavior)) throw fail(400, 'BAD_REQUEST', 'Invalid answer.');
        const answers = body.answers && typeof body.answers === 'object' && !Array.isArray(body.answers)
          ? Object.fromEntries(Object.entries(body.answers).filter(([k, v]) => typeof v === 'string' && v.trim()).slice(0, 8).map(([k, v]) => [k.slice(0, 500), v.slice(0, 1000)]))
          : undefined;
        claude.answer({ id: body.id, behavior: body.behavior, always: body.always === true, message: typeof body.message === 'string' ? body.message : '', answers });
        return reply(200, { ok: true });
      }
      case '/api/chat/settings': need('POST'); claude.setSettings(await readJson(request)); return reply(200, { ok: true, settings: claude.settings });
      default: throw fail(404, 'NOT_FOUND', 'Not found.');
    }
  }

  async function handle(request, response) {
    let headers = {};
    try {
      const url = new URL(request.url, 'http://127.0.0.1');
      const kind = checkRequest(request, url);
      headers = corsHeaders(request);
      if (kind === 'preflight') { response.writeHead(204, headers); response.end(); return; }
      await route(request, response, url, headers);
    } catch (error) {
      if (response.headersSent) { try { response.end(); } catch { /* closed */ } return; }
      const known = Number.isInteger(error?.status);
      const status = known ? error.status : error?.code === 'BUSY' ? 409 : (error?.code === 'BAD_REQUEST' || error?.code === 'NOT_PENDING') ? (error.code === 'NOT_PENDING' ? 409 : 400) : 500;
      const code = error?.code && typeof error.code === 'string' && /^[A-Z_]+$/.test(error.code) ? error.code : 'OPERATION_FAILED';
      if (status === 500) logger.error?.('[Bigin Pilot] request failed:', error);
      const message = status === 500 ? 'The operation failed.' : error.message;
      const text = JSON.stringify({ ok: false, error: { code, message } });
      response.writeHead(status, { ...headers, 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text) });
      response.end(text);
    }
  }

  // ---- lifecycle -------------------------------------------------------------------------------

  // Listens on the first free port from `from` (up to `tries` ports). Resolves to the port.
  async function listen({ from = 4545, tries = 20 } = {}) {
    server = createServer((request, response) => { handle(request, response).catch(() => { try { response.destroy(); } catch { /* closed */ } }); });
    server.on('clientError', (_error, socket) => socket.destroy());
    for (let candidate = from; candidate < from + tries; candidate += 1) {
      try {
        await new Promise((resolve, reject) => { server.once('error', reject); server.listen(candidate, '127.0.0.1', () => { server.off('error', reject); resolve(); }); });
        port = server.address().port;
        return port;
      } catch (error) {
        if (error.code !== 'EADDRINUSE') throw error;
      }
    }
    throw new Error(`No free port from ${from} to ${from + tries - 1}.`);
  }

  async function close() {
    for (const client of clients) { try { client.end(); } catch { /* closed */ } }
    clients.clear();
    for (const [id, entry] of pagePending) { clearTimeout(entry.timer); entry.reject(fail(503, 'CLOSED', 'The server stopped.')); pagePending.delete(id); }
    claude.dispose();
    const current = server;
    server = null;
    if (!current) return;
    await new Promise((resolve) => { current.close(() => resolve()); current.closeAllConnections?.(); });
  }

  return { listen, close, claude, token, get port() { return port; } };
}
