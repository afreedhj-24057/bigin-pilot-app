import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createCopilotServer, PAGE_TOOLS, READ_PAGE_TOOLS, ACT_PAGE_TOOLS } from '../src/server.js';
import { ClaudeChat } from '../src/claude.js';

const EXT = 'a'.repeat(32);
const MCP = fileURLToPath(new URL('../bin/page-mcp.js', import.meta.url));

async function start(t) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'page-tools-')));
  const app = createCopilotServer({ projectDir: dir, cwd: dir, extensionId: EXT, token: 'tok123' });
  const port = await app.listen({ from: 0, tries: 1 });
  t.after(async () => { await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  const base = `http://127.0.0.1:${port}`;
  const post = (url, body) => fetch(`${base}${url}`, { method: 'POST', headers: { 'x-copilot-token': 'tok123', 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { app, base, port, post };
}

// An SSE client that collects events, standing in for the panel.
async function panel(base) {
  const controller = new AbortController();
  const response = await fetch(`${base}/api/events?t=tok123`, { signal: controller.signal });
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  const events = []; const waiting = [];
  (async () => {
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await reader.read(); if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let index;
        while ((index = buffer.indexOf('\n\n')) >= 0) {
          const frame = buffer.slice(0, index); buffer = buffer.slice(index + 2);
          if (!frame.startsWith('data: ')) continue;
          const event = JSON.parse(frame.slice(6)); events.push(event);
          for (const w of [...waiting]) if (w.match(event)) { waiting.splice(waiting.indexOf(w), 1); w.resolve(event); }
        }
      }
    } catch { /* closed */ }
  })();
  const next = (channel) => events.find((e) => e.channel === channel && !e.seen && (e.seen = true)) || new Promise((resolve) => waiting.push({ match: (e) => e.channel === channel && (e.seen = true), resolve }));
  return { next, close: () => controller.abort() };
}

test('with seeing the page off (the default) and no panel open there is nobody to ask; unknown tools are 400', async (t) => {
  const { post } = await start(t);
  const off = await post('/api/page/call', { tool: 'page_read', args: {} });
  assert.equal(off.status, 409);
  assert.equal((await off.json()).error.code, 'NO_PANEL');
  assert.equal((await post('/api/page/call', { tool: 'page_nope', args: {} })).status, 400);
  assert.ok(!READ_PAGE_TOOLS.some((tool) => /click|type|key|scroll|select|navigate/.test(tool)), 'the allow-listed tools only look');
  assert.deepEqual(ACT_PAGE_TOOLS, ['page_click', 'page_type', 'page_key', 'page_scroll', 'page_select', 'page_navigate']);
});

test('with seeing on but no panel open, the call says so', async (t) => {
  const { post } = await start(t);
  await post('/api/chat/settings', { redact: false });
  const reply = await post('/api/page/call', { tool: 'page_info', args: {} });
  assert.deepEqual([reply.status, (await reply.json()).error.code], [409, 'NO_PANEL']);
});

test('a call reaches the panel, and its answer comes back (text and image), through the real MCP script', async (t) => {
  const { base, port, post } = await start(t);
  await post('/api/chat/settings', { redact: false });
  const viewer = await panel(base);
  t.after(() => viewer.close());
  await viewer.next('hello');

  const mcp = spawn(process.execPath, [MCP], { env: { ...process.env, PILOT_URL: `http://127.0.0.1:${port}`, PILOT_TOKEN: 'tok123' }, stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => mcp.kill());
  const answers = new Map(); let buffer = '';
  mcp.stdout.on('data', (chunk) => { buffer += chunk; let i; while ((i = buffer.indexOf('\n')) >= 0) { const m = JSON.parse(buffer.slice(0, i)); buffer = buffer.slice(i + 1); answers.get(m.id)?.(m); } });
  const rpc = (id, method, params) => new Promise((resolve) => { answers.set(id, resolve); mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); });

  const init = await rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
  assert.equal(init.result.serverInfo.name, 'pilot');
  const list = await rpc(2, 'tools/list', {});
  assert.deepEqual(list.result.tools.map((tool) => tool.name), PAGE_TOOLS);

  const readCall = rpc(3, 'tools/call', { name: 'page_read', arguments: { selector: '.deal' } });
  const request = await viewer.next('page-request');
  assert.deepEqual([request.tool, request.args], ['page_read', { selector: '.deal' }]);
  await post('/api/page/result', { id: request.id, ok: true, result: { text: 'Deal: Acme' } });
  const read = await readCall;
  assert.deepEqual(read.result.content, [{ type: 'text', text: 'Deal: Acme' }]);

  const shotCall = rpc(4, 'tools/call', { name: 'page_screenshot', arguments: {} });
  const shot = await viewer.next('page-request');
  await post('/api/page/result', { id: shot.id, ok: true, result: { image: { data: 'AAAA', mime: 'image/jpeg' } } });
  assert.deepEqual((await shotCall).result.content, [{ type: 'image', data: 'AAAA', mimeType: 'image/jpeg' }]);
  // The user sees what Claude saw: the screenshot is also an item in the conversation.
  const state = await (await fetch(`${base}/api/state`, { headers: { 'x-copilot-token': 'tok123' } })).json();
  assert.deepEqual(state.state.items.filter((item) => item.kind === 'shot').map((item) => item.image), [{ data: 'AAAA', mime: 'image/jpeg' }]);

  const failCall = rpc(5, 'tools/call', { name: 'page_element', arguments: { selector: '#x' } });
  const bad = await viewer.next('page-request');
  await post('/api/page/result', { id: bad.id, ok: false, error: 'No element matches.' });
  const failed = await failCall;
  assert.equal(failed.result.isError, true);
  assert.match(failed.result.content[0].text, /No element matches/);

  assert.equal((await rpc(6, 'tools/call', { name: 'page_click', arguments: {} })).result.isError, true);
});

test('an image of the wrong type is dropped, and an answer for an unknown request is 409', async (t) => {
  const { base, post } = await start(t);
  await post('/api/chat/settings', { redact: false });
  const viewer = await panel(base); t.after(() => viewer.close());
  await viewer.next('hello');
  const call = post('/api/page/call', { tool: 'page_screenshot', args: {} });
  const request = await viewer.next('page-request');
  await post('/api/page/result', { id: request.id, ok: true, result: { text: 'hi', image: { data: 'AAAA', mime: 'text/html' } } });
  assert.deepEqual((await (await call).json()).result, { text: 'hi', image: null });
  assert.equal((await post('/api/page/result', { id: 'pg-999', ok: true, result: {} })).status, 409);
});

test('Claude is started with the page tools allowed, only when a tool set is given', () => {
  const withTools = new ClaudeChat({ cwd: '/x', mcp: () => ({ command: 'node', args: ['/m.js'], env: { PILOT_URL: 'http://127.0.0.1:1', PILOT_TOKEN: 't' }, tools: READ_PAGE_TOOLS }) }).args();
  const config = JSON.parse(withTools[withTools.indexOf('--mcp-config') + 1]);
  assert.deepEqual(Object.keys(config.mcpServers), ['pilot']);
  assert.equal(withTools[withTools.indexOf('--allowedTools') + 1], READ_PAGE_TOOLS.map((tool) => `mcp__pilot__${tool}`).join(','));
  assert.equal(new ClaudeChat({ cwd: '/x' }).args().includes('--mcp-config'), false);
});

test('acting tools always ask, and "always allow" is not remembered for clicks, typing, keys or selects', () => {
  const sent = [];
  const chat = new ClaudeChat({ cwd: '/x' });
  chat.write = (message) => sent.push(message);
  const ask = (id, tool) => chat.onControlRequest({ request_id: id, request: { subtype: 'can_use_tool', tool_name: `mcp__pilot__${tool}`, input: { selector: 'button' } } });
  ask('1', 'page_click'); chat.answer({ id: '1', behavior: 'allow', always: true });
  ask('2', 'page_click');
  assert.equal(chat.pending.has('2'), true, 'the second click asks again');
  ask('3', 'page_scroll'); chat.answer({ id: '3', behavior: 'allow', always: true });
  ask('4', 'page_scroll');
  assert.equal(chat.pending.has('4'), false, 'scrolling can be allowed for the chat');
  assert.ok(!READ_PAGE_TOOLS.includes('page_click'));
});

test('a picked element is written out for Claude with its placement, design and markup', () => {
  const chat = new ClaudeChat({ cwd: '/x' });
  const text = chat.buildContent({ text: 'Make it blue', elements: [{ tag: 'button', label: 'Add deal', selector: 'body > div.deal > button.add', zcqa: 'add-deal', region: 'page header', component: 'DealList', classes: ['add', 'btn'], placement: { width: 80, height: 32, parents: ['div.deal', 'main'], position: '2 of 3 in its parent' }, css: 'color: red;\nfont-size: 14px;', html: '<button class="add">Add deal</button>' }] });
  for (const part of ['## Selected elements', '<button> "Add deal"', 'Selector: body > div.deal > button.add', 'data-zcqa="add-deal"', 'region page header', 'inside DealList', '80x32px', 'color: red;', '<button class="add">Add deal</button>']) assert.ok(text.includes(part), part);
});

test('model aliases and all five effort levels are accepted; odd model names are not', () => {
  const chat = new ClaudeChat({ cwd: '/x' });
  for (const effort of ['low', 'medium', 'high', 'xhigh', 'max']) chat.setSettings({ effort });
  for (const model of ['sonnet', 'opus', 'haiku', 'fable', 'claude-sonnet-5-5', 'sonnet[1m]', '']) chat.setSettings({ model });
  assert.throws(() => chat.setSettings({ model: '--dangerously-skip-permissions' }), /Unknown model/);
  assert.throws(() => chat.setSettings({ effort: 'warp' }), /Unknown effort/);
});

test('a "needs usage credits" reply tells the user to pick another model', () => {
  const chat = new ClaudeChat({ cwd: '/x' });
  let finished;
  chat.finishTurn = (info) => { finished = info; };
  chat.onResult({ is_error: true, result: 'Fable 5.2 requires usage credits. Switch to another model to continue.' });
  assert.match(finished.error, /requires usage credits/);
  assert.match(finished.error, /Pick another model/);
});

test('with the eye off, a page call asks the user: deny fails it, allow turns the eye on and carries on', async (t) => {
  const { base, post } = await start(t);
  const viewer = await panel(base);
  t.after(() => viewer.close());
  const state = async () => (await (await fetch(`${base}/api/state`, { headers: { 'x-copilot-token': 'tok123' } })).json()).state;
  const pendingAccess = async () => { for (let i = 0; i < 50; i += 1) { const item = (await state()).items.find((x) => x.kind === 'access' && x.status === 'pending'); if (item) return item; await new Promise((r) => setTimeout(r, 40)); } throw new Error('no access card'); };

  // Deny
  const first = post('/api/page/call', { tool: 'page_screenshot', args: {} });
  const ask = await pendingAccess();
  assert.equal(ask.tool, 'page_screenshot');
  const second = post('/api/page/call', { tool: 'page_info', args: {} }); // a second call shares the one question
  await post('/api/chat/answer', { id: ask.id, behavior: 'deny' });
  for (const call of [first, second]) { const r = await call; assert.equal(r.status, 403); assert.equal((await r.json()).error.code, 'PAGE_DENIED'); }
  assert.equal((await state()).settings.redact, true);

  // Allow
  const third = post('/api/page/call', { tool: 'page_read', args: {} });
  const ask2 = await pendingAccess();
  await post('/api/chat/answer', { id: ask2.id, behavior: 'allow' });
  const request = await viewer.next('page-request');
  assert.equal(request.tool, 'page_read');
  assert.equal((await state()).settings.redact, false);
  await post('/api/page/result', { id: request.id, ok: true, result: { text: 'hello' } });
  assert.equal((await third).status, 200);
  // The eye is on now: the next call does not ask again.
  const fourth = post('/api/page/call', { tool: 'page_info', args: {} });
  const request2 = await viewer.next('page-request');
  await post('/api/page/result', { id: request2.id, ok: true, result: { text: 'x' } });
  assert.equal((await fourth).status, 200);
  assert.deepEqual((await state()).items.filter((x) => x.kind === 'access').map((x) => x.status), ['denied', 'allowed']);
});
