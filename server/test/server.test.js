import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ClaudeChat } from '../src/claude.js';
import { createCopilotServer } from '../src/server.js';

const FAKE = fileURLToPath(new URL('./fake-claude.mjs', import.meta.url));
const EXT_ID = 'abcdefghijklmnopabcdefghijklmnop';

async function start(t, { bin = FAKE, extensionId = EXT_ID, settings } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-'));
  const log = path.join(dir, 'argv.log');
  process.env.FAKE_CLAUDE_LOG = log;
  const chat = new ClaudeChat({ cwd: dir, bin, settings });
  const app = createCopilotServer({ projectDir: dir, cwd: dir, chat, extensionId, logger: { error() {} } });
  await app.listen({ from: 0 });
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return { app, chat, log, call: (opts) => call(app, opts) };
}

function call(app, { method = 'GET', url, body, headers = {}, token = app.token, host } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1', port: app.port, path: url, method,
      headers: { host: host || `127.0.0.1:${app.port}`, ...(token ? { 'x-copilot-token': token } : {}), ...(body !== undefined ? { 'content-type': 'application/json' } : {}), ...headers }
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => { const text = Buffer.concat(chunks).toString(); resolve({ status: res.statusCode, headers: res.headers, body: text ? JSON.parse(text) : null }); });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

const until = async (check, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const value = check(); if (value) return value; await new Promise((r) => setTimeout(r, 15)); }
  throw new Error('timed out');
};
const turnDone = (chat) => until(() => !chat.running);
const argvs = (log) => fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('ping needs the token; wrong or missing token is 401', async (t) => {
  const { call: c, app } = await start(t);
  assert.equal((await c({ url: '/api/ping' })).body.ok, true);
  assert.equal((await c({ url: '/api/ping', token: null })).status, 401);
  assert.equal((await c({ url: '/api/ping', token: 'nope' })).status, 401);
  assert.equal(app.token.length, 48);
});

test('foreign Host and foreign Origin are refused, even with the token', async (t) => {
  const { call: c } = await start(t);
  assert.equal((await c({ url: '/api/ping', host: 'evil.example' })).status, 403);
  assert.equal((await c({ url: '/api/ping', headers: { origin: 'https://evil.example' } })).status, 403);
  assert.equal((await c({ url: '/api/ping', headers: { origin: 'chrome-extension://someoneelse' } })).status, 403);
});

test('pairing: only the configured extension origin gets the token, and a CORS header back', async (t) => {
  const { call: c, app } = await start(t);
  const origin = `chrome-extension://${EXT_ID}`;
  const ok = await c({ method: 'POST', url: '/api/pair', token: null, headers: { origin, 'x-copilot-pair': '1' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.token, app.token);
  assert.equal(ok.headers['access-control-allow-origin'], origin);
  assert.equal((await c({ method: 'POST', url: '/api/pair', token: null })).status, 403); // no origin
  assert.equal((await c({ method: 'POST', url: '/api/pair', token: null, headers: { origin } })).status, 403); // no pair header
  assert.equal((await c({ method: 'POST', url: '/api/pair', token: null, headers: { origin: 'chrome-extension://other', 'x-copilot-pair': '1' } })).status, 403);
  const preflight = await c({ method: 'OPTIONS', url: '/api/chat/send', token: null, headers: { origin } });
  assert.equal(preflight.status, 204);
});

test('without an extension id nothing can pair and no browser origin is accepted', async (t) => {
  const { call: c } = await start(t, { extensionId: '' });
  const origin = `chrome-extension://${EXT_ID}`;
  assert.equal((await c({ method: 'POST', url: '/api/pair', token: null, headers: { origin, 'x-copilot-pair': '1' } })).status, 403);
  assert.equal((await c({ url: '/api/ping', headers: { origin } })).status, 403);
});

test('send streams text, ends the turn and keeps the conversation', async (t) => {
  const { call: c, chat } = await start(t);
  const deltas = [];
  chat.on('delta', (d) => deltas.push(d.text));
  assert.equal((await c({ method: 'POST', url: '/api/chat/send', body: { text: 'hi' } })).status, 200);
  await turnDone(chat);
  assert.deepEqual(deltas, ['Hello ', 'there']);
  const { state } = (await c({ url: '/api/state' })).body;
  assert.equal(state.running, false);
  assert.deepEqual(state.items.map((i) => i.kind), ['user', 'assistant']);
  assert.match(state.items[1].text, /^Hello there \(\d+ chars\)$/);
  assert.match(state.sessionId, /^sess-/);
});

test('a second send while Claude is working is 409; an empty message is 400', async (t) => {
  const { call: c, chat } = await start(t);
  assert.equal((await c({ method: 'POST', url: '/api/chat/send', body: { text: '   ' } })).status, 400);
  await c({ method: 'POST', url: '/api/chat/send', body: { text: 'hang' } });
  const second = await c({ method: 'POST', url: '/api/chat/send', body: { text: 'again' } });
  assert.deepEqual([second.status, second.body.error.code], [409, 'BUSY']);
  await c({ method: 'POST', url: '/api/chat/stop', body: {} });
  await turnDone(chat);
});

test('permission: allow runs the tool, deny is reported, always-allow skips the next ask', async (t) => {
  const { call: c, chat } = await start(t);
  await c({ method: 'POST', url: '/api/chat/send', body: { text: 'edit please' } });
  const request = await until(() => chat.items.find((i) => i.kind === 'request' && i.status === 'pending'));
  assert.equal(request.toolName, 'Edit');
  assert.equal((await c({ method: 'POST', url: '/api/chat/answer', body: { id: request.id, behavior: 'allow', always: true } })).status, 200);
  await turnDone(chat);
  assert.equal(chat.items.find((i) => i.kind === 'tool').status, 'done');
  assert.equal(chat.items.find((i) => i.uid === request.uid).status, 'allowed');
  // Answering twice is refused.
  assert.equal((await c({ method: 'POST', url: '/api/chat/answer', body: { id: request.id, behavior: 'allow' } })).status, 409);
  // Same tool again: no new pending request.
  await c({ method: 'POST', url: '/api/chat/send', body: { text: 'edit again' } });
  await turnDone(chat);
  assert.equal(chat.items.filter((i) => i.kind === 'request').length, 1);
  assert.equal(chat.items.filter((i) => i.kind === 'tool').length, 2);
});

test('permission deny tells Claude and the item is marked denied', async (t) => {
  const { call: c, chat } = await start(t);
  await c({ method: 'POST', url: '/api/chat/send', body: { text: 'edit please' } });
  const request = await until(() => chat.items.find((i) => i.kind === 'request' && i.status === 'pending'));
  await c({ method: 'POST', url: '/api/chat/answer', body: { id: request.id, behavior: 'deny' } });
  await turnDone(chat);
  assert.equal(chat.items.find((i) => i.uid === request.uid).status, 'denied');
  assert.equal(chat.items.find((i) => i.kind === 'assistant').text, 'Denied.');
  assert.equal((await c({ method: 'POST', url: '/api/chat/answer', body: { id: 'x', behavior: 'maybe' } })).status, 400);
});

test('stop interrupts a hanging turn and cancels pending permission asks', async (t) => {
  const { call: c, chat } = await start(t);
  await c({ method: 'POST', url: '/api/chat/send', body: { text: 'hang' } });
  await until(() => chat.proc);
  await c({ method: 'POST', url: '/api/chat/stop', body: {} });
  await turnDone(chat);
  assert.equal(chat.items.at(-1).text, 'Stopped.');
});

test('when the process dies mid-turn the turn fails, and the next send resumes the session', async (t) => {
  const { call: c, chat, log } = await start(t);
  await c({ method: 'POST', url: '/api/chat/send', body: { text: 'hi' } });
  await turnDone(chat);
  const session = chat.sessionId;
  await c({ method: 'POST', url: '/api/chat/send', body: { text: 'die now' } });
  await turnDone(chat);
  assert.equal(chat.items.at(-1).level, 'error');
  assert.match(chat.items.at(-1).text, /stopped unexpectedly/);
  await c({ method: 'POST', url: '/api/chat/send', body: { text: 'hi again' } });
  await turnDone(chat);
  const runs = argvs(log);
  assert.equal(runs.length, 2); // the first process died on 'die'; the next send started a second one
  assert.equal(runs[0].includes('--resume'), false);
  assert.equal(runs[1][runs[1].indexOf('--resume') + 1], session);
});

test('a sign-in failure is reported as such', async (t) => {
  const { call: c, chat } = await start(t);
  await c({ method: 'POST', url: '/api/chat/send', body: { text: 'auth' } });
  await turnDone(chat);
  assert.match(chat.items.at(-1).text, /not signed in/i);
});

test('a missing claude binary is reported as not installed', async (t) => {
  const { call: c, chat } = await start(t, { bin: '/nonexistent/claude-binary' });
  await c({ method: 'POST', url: '/api/chat/send', body: { text: 'hi' } });
  await turnDone(chat);
  assert.match(chat.items.at(-1).text, /not installed/i);
});

test('settings: a mode change applies from the next process and is validated', async (t) => {
  const { call: c, chat, log } = await start(t);
  await c({ method: 'POST', url: '/api/chat/send', body: { text: 'hi' } });
  await turnDone(chat);
  assert.equal((await c({ method: 'POST', url: '/api/chat/settings', body: { mode: 'bypass' } })).status, 400);
  assert.equal((await c({ method: 'POST', url: '/api/chat/settings', body: { mode: 'plan', model: 'sonnet', effort: 'high' } })).status, 200);
  assert.equal((await c({ method: 'POST', url: '/api/chat/settings', body: { effort: 'warp' } })).status, 400);
  await c({ method: 'POST', url: '/api/chat/send', body: { text: 'hi' } });
  await turnDone(chat);
  const runs = argvs(log);
  assert.equal(runs[0][runs[0].indexOf('--permission-mode') + 1], 'auto');
  assert.equal(runs[1][runs[1].indexOf('--permission-mode') + 1], 'plan');
  assert.equal(runs[1][runs[1].indexOf('--model') + 1], 'sonnet');
  assert.equal(runs[1][runs[1].indexOf('--effort') + 1], 'high');
  assert.equal(runs[0].includes('--effort'), false);
});

test('new chat forgets the conversation: no --resume afterwards', async (t) => {
  const { call: c, chat, log } = await start(t);
  await c({ method: 'POST', url: '/api/chat/send', body: { text: 'hi' } });
  await turnDone(chat);
  await c({ method: 'POST', url: '/api/chat/new', body: {} });
  assert.deepEqual(chat.items, []);
  await c({ method: 'POST', url: '/api/chat/send', body: { text: 'hi' } });
  await turnDone(chat);
  assert.equal(argvs(log)[1].includes('--resume'), false);
});

test('page text is left out unless redaction is switched off; images are validated', async (t) => {
  const { chat } = await start(t);
  const page = { url: 'http://localhost:3000/x', title: 'T', text: 'Customer: Jane Doe' };
  const redacted = chat.buildContent({ text: 'hi', page });
  assert.equal(String(redacted).includes('Jane Doe'), false);
  assert.match(redacted, /http:\/\/localhost:3000\/x/);
  chat.setSettings({ redact: false });
  assert.match(chat.buildContent({ text: 'hi', page }), /Jane Doe/);
  const blocks = chat.buildContent({ text: 'hi', images: [{ mediaType: 'image/png', data: 'AAAA' }, { mediaType: 'text/html', data: 'AAAA' }, { mediaType: 'image/png', data: '<script>' }] });
  assert.equal(blocks.filter((b) => b.type === 'image').length, 1);
});

test('limits: at most 10 elements are attached', async (t) => {
  const { chat } = await start(t);
  const text = chat.buildContent({ text: 'hi', elements: Array.from({ length: 25 }, (_, i) => `el${i}`) });
  assert.equal(text.split('\n').filter((l) => l.startsWith('- el')).length, 10);
});

test('SSE: first event is hello with state, then upserts stream in', async (t) => {
  const { app, call: c, chat } = await start(t);
  const events = [];
  const req = http.get({ host: '127.0.0.1', port: app.port, path: `/api/events?t=${app.token}`, headers: { host: `127.0.0.1:${app.port}` } }, (res) => {
    res.setEncoding('utf8');
    res.on('data', (chunk) => { for (const frame of chunk.split('\n\n')) if (frame.startsWith('data: ')) events.push(JSON.parse(frame.slice(6))); });
  });
  t.after(() => req.destroy());
  await until(() => events.length >= 1);
  assert.equal(events[0].channel, 'hello');
  assert.equal(events[0].state.running, false);
  await c({ method: 'POST', url: '/api/chat/send', body: { text: 'hi' } });
  await turnDone(chat);
  await until(() => events.some((e) => e.channel === 'turn-end'));
  assert.ok(events.some((e) => e.channel === 'upsert' && e.item.kind === 'assistant'));
  assert.ok(events.some((e) => e.channel === 'running' && e.running === true));
  // The SSE endpoint also needs the token.
  const denied = await c({ url: '/api/events', token: null });
  assert.equal(denied.status, 401);
});

test('unknown routes and wrong methods', async (t) => {
  const { call: c } = await start(t);
  assert.equal((await c({ url: '/nope' })).status, 404);
  assert.equal((await c({ method: 'POST', url: '/api/ping', body: {} })).status, 405);
});

test('sessions and resume: an unknown conversation is 404, a saved one is resumed', async (t) => {
  const { chat, call } = await start(t);
  const list = await call({ url: '/api/chat/sessions' });
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.sessions, []);
  const missing = await call({ method: 'POST', url: '/api/chat/resume', body: { id: '99999999-2222-3333-4444-555555555555' } });
  assert.equal(missing.status, 404);
  chat.resume('99999999-2222-3333-4444-555555555555', [{ kind: 'user', uid: 'user:1', text: 'hi' }]);
  assert.equal(chat.sessionId, '99999999-2222-3333-4444-555555555555');
  assert.equal(chat.items.length, 1);
  assert.ok(chat.args().includes('--resume'));
});

test('new chat goes back to the default mode, model and effort', async (t) => {
  const { chat, call } = await start(t);
  assert.equal((await call({ method: 'POST', url: '/api/chat/settings', body: { mode: 'plan', model: 'sonnet', effort: 'high', redact: false } })).status, 200);
  assert.equal((await call({ method: 'POST', url: '/api/chat/new', body: {} })).status, 200);
  assert.deepEqual(chat.settings, { model: '', effort: '', mode: 'auto', redact: false });
});

test('question: the picked answer goes back to Claude, an empty submit is refused, skip is reported', async (t) => {
  const { call: c, chat } = await start(t);
  await c({ method: 'POST', url: '/api/chat/send', body: { text: 'ask me' } });
  const request = await until(() => chat.items.find((i) => i.kind === 'request' && i.status === 'pending'));
  assert.equal(request.toolName, 'AskUserQuestion');
  assert.equal((await c({ method: 'POST', url: '/api/chat/answer', body: { id: request.id, behavior: 'allow' } })).status, 400);
  assert.equal((await c({ method: 'POST', url: '/api/chat/answer', body: { id: request.id, behavior: 'allow', always: true, answers: { 'Which file?': 'HTML' } } })).status, 200);
  await turnDone(chat);
  assert.equal(chat.items.find((i) => i.kind === 'assistant').text, 'Chose HTML.');
  assert.deepEqual(chat.items.find((i) => i.uid === request.uid).answers, { 'Which file?': 'HTML' });
  // "Always allow" is never honoured for questions: the next one still asks.
  await c({ method: 'POST', url: '/api/chat/send', body: { text: 'ask again' } });
  const second = await until(() => chat.items.find((i) => i.kind === 'request' && i.status === 'pending'));
  await c({ method: 'POST', url: '/api/chat/answer', body: { id: second.id, behavior: 'deny' } });
  await turnDone(chat);
  assert.match(chat.items.filter((i) => i.kind === 'assistant').pop().text, /skipped this question/);
});

test('slash command is sent as typed, with no page context appended', async (t) => {
  const { chat } = await start(t);
  const content = chat.buildContent({ text: '/hi bob', brief: 'a change', page: { url: 'http://x' }, now: '2026-01-01T00:00:00Z' });
  assert.equal(content, '/hi bob');
  assert.match(chat.buildContent({ text: 'hello', now: '2026-01-01T00:00:00Z' }), /Sent at/);
});
