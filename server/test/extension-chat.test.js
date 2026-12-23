// Runs the extension's chat.js (as Chrome would, with a browser-like fetch and EventSource) against a real
// Pilot server driving the fake claude.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { ClaudeChat } from '../src/claude.js';
import { createCopilotServer } from '../src/server.js';

const FAKE = fileURLToPath(new URL('./fake-claude.mjs', import.meta.url));
const CHAT_JS = fileURLToPath(new URL('../../extension/chat.js', import.meta.url));
const EXT_ID = 'abcdefghijklmnopabcdefghijklmnop';
const until = async (check, ms = 5000) => { const end = Date.now() + ms; while (Date.now() < end) { if (check()) return; await new Promise((r) => setTimeout(r, 15)); } throw new Error('timed out'); };

// A page's fetch adds the Origin header; an SSE reader stands in for EventSource.
function browserGlobals(port) {
  const origin = `chrome-extension://${EXT_ID}`;
  const fetchWithOrigin = (url, options = {}) => fetch(url, { ...options, headers: { origin, ...(options.headers || {}) } });
  class EventSource {
    constructor(url) {
      this.controller = new AbortController();
      fetchWithOrigin(url, { signal: this.controller.signal }).then(async (response) => {
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          let index;
          while ((index = buffer.indexOf('\n\n')) >= 0) {
            const frame = buffer.slice(0, index); buffer = buffer.slice(index + 2);
            if (frame.startsWith('data: ')) this.onmessage?.({ data: frame.slice(6) });
          }
        }
        this.onerror?.();
      }).catch(() => { if (!this.controller.signal.aborted) this.onerror?.(); });
    }
    close() { this.controller.abort(); }
  }
  const store = new Map([['copilot-port', String(port)]]);
  return { fetch: fetchWithOrigin, EventSource, localStorage: { getItem: (k) => store.get(k) ?? null }, chrome: { runtime: { id: EXT_ID } }, AbortController, setTimeout, clearTimeout, setInterval: () => 0, clearInterval() {}, addEventListener() {}, document: { hidden: false, addEventListener() {} }, console, URL };
}

test('chat.js pairs, streams a reply, and drives a permission request', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'copilot-ext-'));
  const chat = new ClaudeChat({ cwd: dir, bin: FAKE });
  const app = createCopilotServer({ projectDir: dir, cwd: dir, chat, extensionId: EXT_ID, logger: { error() {} } });
  await app.listen({ from: 0 });
  const context = vm.createContext({ ...browserGlobals(app.port) });
  context.window = context;
  vm.runInContext(fs.readFileSync(CHAT_JS, 'utf8'), context);
  const LensChat = context.window.LensChat;
  t.after(async () => { LensChat.connected = false; clearTimeout(0); await app.close(); fs.rmSync(dir, { recursive: true, force: true }); });

  await until(() => LensChat.connected);
  assert.equal(LensChat.state.items.length, 0);
  assert.equal(LensChat.state.settings.mode, 'auto');

  await LensChat.send({ messages: [{ role: 'user', text: 'hello' }], context: { brief: '# brief', route: '/contacts', selected: { tag: 'button' } } });
  await until(() => LensChat.state.items.some((i) => i.kind === 'assistant' && !i.streaming));
  assert.equal(JSON.stringify(LensChat.state.items.map((i) => i.kind)), '["user","assistant"]');
  assert.equal(LensChat.state.running, false);

  await LensChat.send({ messages: [{ role: 'user', text: 'edit it' }], context: {} });
  await until(() => LensChat.state.items.some((i) => i.kind === 'request' && i.status === 'pending'));
  const request = LensChat.state.items.find((i) => i.kind === 'request');
  await LensChat.answer(request.id, 'allow');
  await until(() => !LensChat.state.running && LensChat.state.items.some((i) => i.kind === 'tool' && i.status === 'done'));

  await LensChat.setSettings({ mode: 'plan' });
  await until(() => LensChat.state.settings.mode === 'plan');
  await LensChat.newChat();
  await until(() => LensChat.state.items.length === 0);
});

test('chat.js reports a helpful error when no server answers', async () => {
  const context = vm.createContext({ ...browserGlobals(1) });
  context.window = context;
  vm.runInContext(fs.readFileSync(CHAT_JS, 'utf8'), context);
  const LensChat = context.window.LensChat;
  await until(() => LensChat.state.error);
  assert.match(LensChat.state.error, /No Pilot server is running/);
  assert.equal(LensChat.connected, false);
  await assert.rejects(() => LensChat.send({ messages: [{ role: 'user', text: 'x' }], context: {} }), /No Pilot server is running/);
});
