// Drives one Claude Code CLI conversation: `claude -p` with stream-json in and out.
//
// The CLI process is started lazily and respawned with --resume <sessionId>, so killing it (a settings
// change, a crash, "stop") never loses the conversation. Everything the panel shows is kept as a list of
// items (user, assistant, tool, request, notice). Each change is emitted as 'upsert' with the whole item, so
// a client that connects late just receives the list and a client that is connected applies the upserts.
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { killTree, onLines, spawnTree, splitCommand } from './proc.js';
import { systemPrompt } from './prompt.js';
import { snapshotTree, diffSummary } from './git.js';

export const AUTH_RE = /authentication_error|authentication_failed|OAuth (?:access )?token (?:has )?(?:expired|been revoked)|Invalid API key|Please run \/login|Not logged in/i;
// The same four modes as Claude Code's own mode menu: Manual, Accept edits, Plan, Auto (the CLI's --permission-mode values).
export const MODES = { manual: 'manual', edits: 'acceptEdits', plan: 'plan', auto: 'auto' };
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const DEFAULT_SETTINGS = { model: '', effort: '', mode: 'auto', redact: true };

const MAX_TEXT = 200000;
const MAX_ELEMENTS = 10;
const MAX_IMAGES = 20;
const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

const NOT_INSTALLED = 'Claude Code is not installed or not on PATH. Install it, then try again.';
const CREDITS_RE = /requires usage credits|usage credits/i;
const NOT_SIGNED_IN = 'Claude Code is not signed in. Run `claude` in a terminal and sign in, then try again.';

const fail = (code, message) => Object.assign(new Error(message), { code });
const clip = (value, max) => String(value ?? '').slice(0, max);

// A picked element, written out for Claude: what it is, where it is, how it is styled, and its markup.
function formatElement(element) {
  if (typeof element === 'string') return element;
  if (!element || typeof element !== 'object') return String(element);
  const text = (value, max) => clip(String(value ?? ''), max);
  const lines = [`<${text(element.tag, 30)}> "${text(element.label, 80)}"`];
  lines.push(`  Selector: ${text(element.selector, 400)}${element.zcqa ? `  (data-zcqa="${text(element.zcqa, 80)}")` : ''}`);
  if (element.region || element.component) lines.push(`  Placement: ${[element.region && `region ${text(element.region, 60)}`, element.component && `inside ${text(element.component, 80)}`].filter(Boolean).join(', ')}`);
  const place = element.placement;
  if (place && typeof place === 'object') lines.push(`  Position: ${place.position ? `${text(place.position, 60)}; ` : ''}${[place.width, place.height].every(Number.isFinite) ? `${place.width}x${place.height}px` : ''}${Array.isArray(place.parents) ? `; parents: ${place.parents.slice(0, 5).map((p) => text(p, 80)).join(' < ')}` : ''}`);
  if (Array.isArray(element.classes) && element.classes.length) lines.push(`  Classes: ${element.classes.slice(0, 20).map((c) => text(c, 60)).join(' ')}`);
  if (typeof element.css === 'string' && element.css) lines.push(`  Computed design:\n${text(element.css, 1200).split(';').map((l) => l.trim()).filter(Boolean).map((l) => `    ${l};`).join('\n')}`);
  if (typeof element.html === 'string' && element.html) lines.push(`  HTML: ${text(element.html, 900)}`);
  return lines.join('\n');
}

// MCP servers whose tools drive another browser (a server name alone covers all its tools).
const OTHER_BROWSERS = ['mcp__plugin_chrome-devtools-mcp_chrome-devtools', 'mcp__chrome-devtools', 'mcp__plugin_playwright_playwright', 'mcp__playwright', 'mcp__claude-in-chrome', 'mcp__Claude_Browser', 'mcp__remote-devices__Claude_Browser', 'mcp__puppeteer'];

const NEVER_ALWAYS = /^(mcp__pilot__page_(click|type|key|select|navigate)|AskUserQuestion)$/;

export class ClaudeChat extends EventEmitter {
  // `mcp`: a function returning { command, args, env, tools } for the page tools, evaluated each time Claude starts.
  // `changes`: { snapshot(dir), summarize(dir, before, after) } finds what a turn edited (null switches it off).
  constructor({ cwd, bin = 'claude', settings = {}, spawnProc = spawnTree, mcp = null, changes = { snapshot: snapshotTree, summarize: diffSummary } } = {}) {
    super();
    this.changes = changes;
    this.mcp = mcp;
    this.cwd = cwd;
    this.bin = bin;
    this.settings = { ...DEFAULT_SETTINGS, ...settings };
    this.spawnProc = spawnProc;
    this.reset();
  }

  reset() {
    this.gen = (this.gen || 0) + 1; // a turn that is still being wrapped up when the chat is reset must not report into the new chat
    this.baseline = null;
    this.finishing = false;
    this.sessionId = '';
    this.items = [];
    this.pending = new Map(); // request id -> request item
    this.pendingAccess = new Map(); // id -> { item, resolve, promise }: Claude asked to see the page while the eye is off
    this.alwaysAllow = new Set();
    this.running = false;
    this.current = null; // assistant item being streamed
    this.lastUserText = '';
    this.pageUrl = '';
    this.notices = 0;
  }

  // ---- state ----------------------------------------------------------------------------------

  snapshot() {
    return { running: this.running, sessionId: this.sessionId, settings: { ...this.settings }, items: this.items };
  }

  upsert(item) {
    const index = this.items.findIndex((existing) => existing.uid === item.uid);
    if (index >= 0) this.items[index] = item; else this.items.push(item);
    this.emit('upsert', item);
    return item;
  }

  notice(text, level = 'info') {
    return this.upsert({ kind: 'notice', uid: `notice:${++this.notices}`, level, text });
  }

  setRunning(running) {
    if (this.running === running) return;
    this.running = running;
    this.emit('running', running);
  }

  // ---- process --------------------------------------------------------------------------------

  args() {
    const args = [
      '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
      '--permission-prompt-tool', 'stdio',
      '--append-system-prompt', systemPrompt({ pageUrl: this.pageUrl, pageTools: Boolean(this.mcp) })
    ];
    const page = this.mcp?.();
    if (page) {
      args.push('--mcp-config', JSON.stringify({ mcpServers: { pilot: { command: page.command, args: page.args, env: page.env } } }));
      args.push('--allowedTools', page.tools.map((tool) => `mcp__pilot__${tool}`).join(','));
    }
    // The user's other browser tools (DevTools, Playwright, Claude in Chrome...) open or drive a separate browser, not the tab in
    // the panel. Only the Pilot page tools may look at the page, so the others are taken away from Claude here.
    if (page) args.push('--disallowedTools', OTHER_BROWSERS.join(','));
    if (MODES[this.settings.mode]) args.push('--permission-mode', MODES[this.settings.mode]);
    if (this.settings.model) args.push('--model', this.settings.model);
    if (this.settings.effort) args.push('--effort', this.settings.effort);
    if (this.sessionId) args.push('--resume', this.sessionId);
    return args;
  }

  ensureProc() {
    if (this.proc) return this.proc;
    const [command, pre] = splitCommand(this.bin);
    const proc = this.spawnProc(command, [...pre, ...this.args()], { cwd: this.cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    this.proc = proc;
    let stderr = '';
    onLines(proc.stdout, (line) => {
      if (!line.trim()) return;
      let message;
      try { message = JSON.parse(line); } catch { return; }
      try { this.handle(message); } catch (error) { this.notice(`Could not handle a message from Claude: ${error.message}`, 'error'); }
    });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (data) => { stderr = (stderr + data).slice(-4000); });
    proc.stdin.on('error', () => {}); // EPIPE when the process dies mid-write; 'exit' reports it
    proc.on('error', (error) => this.onExit(proc, error.code === 'ENOENT' ? NOT_INSTALLED : error.message, true));
    proc.on('exit', (code, signal) => this.onExit(proc, stderr, false, code, signal));
    return proc;
  }

  onExit(proc, detail, spawnFailed, code, signal) {
    if (this.proc !== proc) return; // an old process that was replaced on purpose
    this.proc = null;
    if (!this.running) return;
    const text = AUTH_RE.test(detail) ? NOT_SIGNED_IN : (spawnFailed ? detail : `Claude stopped unexpectedly${signal ? ` (${signal})` : code ? ` (exit ${code})` : ''}.${detail.trim() ? ` ${clip(detail.trim().split('\n').pop(), 300)}` : ''}`);
    this.failTurn(text);
  }

  write(object) {
    this.ensureProc().stdin.write(`${JSON.stringify(object)}\n`);
  }

  kill() {
    const proc = this.proc;
    this.proc = null;
    killTree(proc);
  }

  // ---- models ----------------------------------------------------------------------------------

  // The models Claude Code itself offers (its model menu): the CLI lists them in the reply to its `initialize` request, so
  // new models and the effort levels each one supports show up without a change here. Asked with a short-lived CLI
  // process and remembered for ten minutes. Rejects when the CLI cannot be asked; the panel then uses a built-in list.
  models() {
    if (this.modelsCache && Date.now() - this.modelsCache.at < 600000) return Promise.resolve(this.modelsCache.models);
    this.modelsAsk ||= this.askModels().then((models) => { this.modelsCache = { at: Date.now(), models }; return models; }).finally(() => { this.modelsAsk = null; });
    return this.modelsAsk;
  }

  askModels() {
    return new Promise((resolve, reject) => {
      const [command, pre] = splitCommand(this.bin);
      let proc;
      try { proc = this.spawnProc(command, [...pre, '-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose'], { cwd: this.cwd, stdio: ['pipe', 'pipe', 'pipe'] }); }
      catch (error) { reject(error); return; }
      let settled = false;
      const done = (error, models) => { if (settled) return; settled = true; clearTimeout(timer); killTree(proc); if (error) reject(error); else resolve(models); };
      const timer = setTimeout(() => done(new Error('Claude Code did not list its models in time.')), 25000);
      proc.on('error', (error) => done(error));
      proc.on('exit', () => done(new Error('Claude Code stopped before listing its models.')));
      proc.stdin.on('error', () => {});
      onLines(proc.stdout, (line) => {
        let message;
        try { message = JSON.parse(line); } catch { return; }
        if (message.type !== 'control_response' || message.response?.request_id !== 'pilot-models') return;
        const list = message.response?.response?.models;
        if (!Array.isArray(list)) { done(new Error('Claude Code sent no model list.')); return; }
        // The slash commands and skills Claude Code offers here come in the same reply: the panel lists them while the user types "/".
        const commands = message.response?.response?.commands;
        this.commandsList = (Array.isArray(commands) ? commands : []).filter((c) => c && typeof c.name === 'string' && /^[A-Za-z0-9][\w:.-]{0,99}$/.test(c.name)).slice(0, 300)
          .map((c) => ({ name: c.name, description: clip(c.description, 160), hint: clip(c.argumentHint, 60), builtin: c.builtin === true }));
        done(null, list.filter((m) => m && typeof m.value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:\[\]-]{0,99}$/.test(m.value)).map((m) => ({
          value: m.value === 'default' ? '' : m.value,
          name: clip(m.displayName || m.value, 60),
          description: clip(m.description, 120),
          overflow: m.overflow === true,
          efforts: m.supportsEffort && Array.isArray(m.supportedEffortLevels) ? m.supportedEffortLevels.filter((e) => EFFORTS.includes(e)) : [],
        })));
      });
      try { proc.stdin.write(`${JSON.stringify({ type: 'control_request', request_id: 'pilot-models', request: { subtype: 'initialize' } })}\n`); } catch (error) { done(error); }
    });
  }

  // ---- sending --------------------------------------------------------------------------------

  // Builds the message content from the panel's payload. Everything from the panel is validated and capped.
  buildContent({ text, brief, elements, design, images, page, now }) {
    const parts = [clip(text, MAX_TEXT)];
    // A slash command (or skill) must reach Claude Code as typed: anything appended would become part of its arguments.
    if (/^\/[A-Za-z0-9]/.test(parts[0])) {
      const blocks = [{ type: 'text', text: parts[0] }];
      for (const image of (Array.isArray(images) ? images : []).slice(0, MAX_IMAGES)) {
        if (image && IMAGE_TYPES.has(image.mediaType) && typeof image.data === 'string' && /^[A-Za-z0-9+/=]+$/.test(image.data)) blocks.push({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } });
      }
      return blocks.length === 1 ? blocks[0].text : blocks;
    }
    if (typeof brief === 'string' && brief.trim()) parts.push(`## Changes the user made in the panel\n\n${clip(brief, MAX_TEXT)}`);
    if (Array.isArray(elements) && elements.length) {
      const list = elements.slice(0, MAX_ELEMENTS).map((element) => `- ${clip(formatElement(element), 3500)}`);
      parts.push(`## Selected elements\n\n${list.join('\n')}`);
    }
    if (design && typeof design === 'object') parts.push(`## Design tokens of the selection\n\n${clip(JSON.stringify(design), 4000)}`);
    if (page && typeof page === 'object') {
      const lines = [`URL: ${clip(page.url, 500)}`];
      if (page.title) lines.push(`Title: ${clip(page.title, 300)}`);
      // Page text may contain customer data: it is sent only when redaction is switched off.
      if (page.text && this.settings.redact === false) lines.push(`Text on the page:\n${clip(page.text, 20000)}`);
      parts.push(`## Page\n\n${lines.join('\n')}`);
    }
    if (typeof now === 'string' && now) parts.push(`(Sent at ${clip(now, 40)}.)`);
    const blocks = [{ type: 'text', text: parts.join('\n\n') }];
    for (const image of (Array.isArray(images) ? images : []).slice(0, MAX_IMAGES)) {
      if (image && IMAGE_TYPES.has(image.mediaType) && typeof image.data === 'string' && /^[A-Za-z0-9+/=]+$/.test(image.data)) {
        blocks.push({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } });
      }
    }
    return blocks.length === 1 ? blocks[0].text : blocks;
  }

  send(payload = {}) {
    const text = typeof payload.text === 'string' ? payload.text.trim() : '';
    if (!text) throw fail('BAD_REQUEST', 'Message is empty.');
    if (this.running) throw fail('BUSY', 'Claude is still working.');
    if (typeof payload.page?.url === 'string') this.pageUrl = clip(payload.page.url, 500);
    this.lastUserText = text;
    this.upsert({ kind: 'user', uid: `user:${randomUUID()}`, text, payload: { text, brief: payload.brief, elements: payload.elements, design: payload.design, images: payload.images, page: payload.page } });
    this.current = null;
    this.setRunning(true);
    // What the tree looks like before Claude touches it (waited for briefly, so a quick edit cannot beat it).
    const gen = this.gen;
    this.baseline = this.changes ? Promise.resolve(this.changes.snapshot(this.cwd)).catch(() => null) : null;
    const ready = this.baseline ? Promise.race([this.baseline, new Promise((resolve) => { const t = setTimeout(resolve, 5000); t.unref?.(); })]) : null;
    const go = () => {
      if (this.gen !== gen || !this.running) return;
      try {
        this.write({ type: 'user', message: { role: 'user', content: this.buildContent(payload) }, parent_tool_use_id: null, session_id: this.sessionId });
      } catch (error) {
        this.failTurn(error.message);
      }
    };
    if (ready) ready.then(go); else go();
  }

  // Sends the last message again (after an error), replacing the failed turn's notices.
  retry() {
    if (this.running) throw fail('BUSY', 'Claude is still working.');
    const last = [...this.items].reverse().find((item) => item.kind === 'user');
    if (!last) throw fail('BAD_REQUEST', 'Nothing to retry.');
    this.items = this.items.slice(0, this.items.indexOf(last));
    this.emit('reset-items', this.items);
    this.send({ ...last.payload, text: last.text });
  }

  // ---- inbound --------------------------------------------------------------------------------

  handle(message) {
    if (message.parent_tool_use_id || message.isReplay) return; // sub-agent internals; the parent tool card covers them
    switch (message.type) {
      case 'system': if (message.session_id) this.sessionId = message.session_id; return;
      case 'stream_event': return this.onStream(message.event);
      case 'assistant': return this.onAssistant(message.message);
      case 'user': return this.onToolResults(message.message);
      case 'result': return this.onResult(message);
      case 'control_request': return this.onControlRequest(message);
      case 'control_cancel_request': return this.onControlCancel(message.request_id);
      default: return undefined;
    }
  }

  onStream(event) {
    if (event?.type === 'content_block_delta' && event.delta?.type === 'text_delta' && typeof event.delta.text === 'string') {
      if (!this.current) this.current = this.upsert({ kind: 'assistant', uid: `assistant:${randomUUID()}`, text: '', streaming: true });
      this.current = this.upsert({ ...this.current, text: this.current.text + event.delta.text });
      this.emit('delta', { uid: this.current.uid, text: event.delta.text });
    }
  }

  onAssistant(message) {
    for (const block of message?.content || []) {
      if (block.type === 'text' && block.text) {
        // The complete text replaces what the deltas built.
        const base = this.current || { kind: 'assistant', uid: `assistant:${randomUUID()}` };
        this.upsert({ ...base, text: block.text, streaming: false });
        this.current = null;
      } else if (block.type === 'tool_use') {
        this.current = null;
        this.upsert({ kind: 'tool', uid: `tool:${block.id}`, id: block.id, name: block.name, input: block.input, status: 'running' });
      }
    }
  }

  onToolResults(message) {
    if (!Array.isArray(message?.content)) return;
    for (const block of message.content) {
      if (block.type !== 'tool_result') continue;
      const tool = this.items.find((item) => item.uid === `tool:${block.tool_use_id}`);
      if (!tool) continue;
      // A failed tool keeps a short reason, so the chat can say why.
      const reason = block.is_error ? clip(typeof block.content === 'string' ? block.content : (Array.isArray(block.content) ? block.content.filter((part) => part?.type === 'text').map((part) => part.text).join(' ') : ''), 300) : undefined;
      this.upsert({ ...tool, status: block.is_error ? 'error' : 'done', ...(reason ? { error: reason } : {}) });
    }
  }

  onResult(message) {
    if (message.session_id) this.sessionId = message.session_id;
    const failed = message.is_error || (message.subtype && message.subtype !== 'success');
    if (failed) {
      const detail = String(message.result || message.subtype || '');
      if (/Request interrupted/i.test(detail)) { this.finishTurn({ stopped: true }); return; }
      this.finishTurn({ error: AUTH_RE.test(detail) ? NOT_SIGNED_IN : CREDITS_RE.test(detail) ? `${clip(detail, 300)} Pick another model in the model menu (the robot button in the chat box), then try again.` : (clip(detail, 500) || 'Claude reported an error.') });
    } else {
      this.finishTurn({ cost: message.total_cost_usd });
    }
  }

  onControlRequest(message) {
    const id = message.request_id;
    const request = message.request || {};
    if (request.subtype !== 'can_use_tool') {
      this.write({ type: 'control_response', response: { subtype: 'error', request_id: id, error: `Unsupported request: ${clip(request.subtype, 60)}` } });
      return;
    }
    const name = request.tool_name;
    if (this.alwaysAllow.has(name)) {
      this.respond(id, { behavior: 'allow', updatedInput: request.input });
      return;
    }
    const item = { kind: 'request', uid: `req:${id}`, id, toolName: name, input: request.input, description: request.description || null, status: 'pending' };
    this.pending.set(id, item);
    this.upsert(item);
  }

  onControlCancel(id) {
    const item = this.pending.get(id);
    if (!item) return;
    this.pending.delete(id);
    this.upsert({ ...item, status: 'cancelled' });
  }

  respond(id, response) {
    this.write({ type: 'control_response', response: { subtype: 'success', request_id: id, response } });
  }

  // ---- user actions ---------------------------------------------------------------------------

  // Claude needs the page but "see the page" is off: ask the user (one question at a time). Resolves true if they allow it.
  askPageAccess(tool) {
    const open = this.pendingAccess.values().next().value;
    if (open) return open.promise;
    const id = `access-${randomUUID()}`;
    const item = { kind: 'access', uid: `access:${id}`, id, tool, status: 'pending' };
    let resolve;
    const promise = new Promise((r) => { resolve = r; });
    this.pendingAccess.set(id, { item, resolve, promise });
    this.upsert(item);
    return promise;
  }

  cancelAccess() {
    for (const [id, entry] of this.pendingAccess) { this.upsert({ ...entry.item, status: 'cancelled' }); entry.resolve(false); this.pendingAccess.delete(id); }
  }

  answer({ id, behavior, always, message, answers }) {
    const access = this.pendingAccess.get(id);
    if (access) {
      this.pendingAccess.delete(id);
      if (behavior === 'allow') this.setSettings({ redact: false });
      this.upsert({ ...access.item, status: behavior === 'allow' ? 'allowed' : 'denied' });
      access.resolve(behavior === 'allow');
      return;
    }
    const item = this.pending.get(id);
    if (!item) throw fail('NOT_PENDING', 'That request is no longer pending.');
    if (behavior === 'allow' && item.toolName === 'AskUserQuestion' && !(answers && Object.keys(answers).length)) throw fail('BAD_REQUEST', 'Pick an answer first.');
    this.pending.delete(id);
    if (behavior === 'allow') {
      // "Always allow" is never offered for actions that change the page (click, type, key, select).
      if (always && !NEVER_ALWAYS.test(item.toolName)) this.alwaysAllow.add(item.toolName);
      // A question gets the user's picks as `answers` (question text -> chosen label); without them it is not answered.
      const asking = item.toolName === 'AskUserQuestion';
      this.respond(id, { behavior: 'allow', updatedInput: asking ? { ...item.input, answers } : item.input });
      this.upsert({ ...item, ...(asking ? { answers } : {}), status: 'allowed', always: Boolean(always) && !NEVER_ALWAYS.test(item.toolName) });
      if (always && !NEVER_ALWAYS.test(item.toolName)) for (const other of [...this.pending.values()]) if (other.toolName === item.toolName) this.answer({ id: other.id, behavior: 'allow' });
    } else {
      const base = item.toolName === 'AskUserQuestion' ? 'The user skipped this question.' : 'The user denied this action.';
      this.respond(id, { behavior: 'deny', message: message ? `${base} ${clip(message, 500)}` : base });
      this.upsert({ ...item, status: 'denied' });
    }
  }

  stop() {
    this.cancelAccess();
    if (!this.running) return;
    for (const [id, item] of this.pending) {
      try { this.respond(id, { behavior: 'deny', message: 'The user stopped this turn.', interrupt: true }); } catch { /* process gone */ }
      this.upsert({ ...item, status: 'cancelled' });
    }
    this.pending.clear();
    if (this.proc) {
      try { this.write({ type: 'control_request', request_id: `copilot-${randomUUID()}`, request: { subtype: 'interrupt' } }); } catch { /* process gone */ }
      // If the CLI does not end the turn itself, end it here so the panel never hangs.
      this.stopTimer = setTimeout(() => { if (this.running) { this.kill(); this.finishTurn({ stopped: true }); } }, 4000);
      this.stopTimer.unref?.();
    } else this.finishTurn({ stopped: true });
  }

  newChat() {
    this.cancelAccess();
    clearTimeout(this.stopTimer);
    this.kill();
    this.reset();
    // A new chat starts from the defaults: Auto mode, the default model and effort. (Seeing the page stays as the user set it.)
    this.settings = { ...this.settings, mode: DEFAULT_SETTINGS.mode, model: DEFAULT_SETTINGS.model, effort: DEFAULT_SETTINGS.effort };
    this.emit('settings', { ...this.settings });
    this.emit('reset-items', this.items);
    this.emit('running', false);
  }

  // Continues a saved conversation: the next message respawns the CLI with --resume <id>.
  resume(id, items) {
    if (this.running) throw fail('BUSY', 'Claude is still working.');
    this.cancelAccess();
    clearTimeout(this.stopTimer);
    this.kill();
    this.reset();
    this.sessionId = id;
    this.items = items;
    this.emit('reset-items', this.items);
    this.emit('running', false);
  }

  setSettings(patch = {}) {
    const next = { ...this.settings };
    if (typeof patch.model === 'string') {
      // An alias (sonnet, opus, haiku, fable) or a full model name; never something that looks like another option.
      if (patch.model && !/^[A-Za-z0-9][A-Za-z0-9._:\[\]-]{0,99}$/.test(patch.model)) throw fail('BAD_REQUEST', 'Unknown model.');
      next.model = patch.model;
    }
    if (typeof patch.mode === 'string') {
      if (patch.mode === 'ask') patch = { ...patch, mode: 'manual' }; // the old name of Manual
      if (!(patch.mode in MODES)) throw fail('BAD_REQUEST', 'Unknown mode.');
      next.mode = patch.mode;
    }
    if (typeof patch.effort === 'string') {
      if (patch.effort && !EFFORTS.includes(patch.effort)) throw fail('BAD_REQUEST', 'Unknown effort.');
      next.effort = patch.effort;
    }
    if (typeof patch.redact === 'boolean') next.redact = patch.redact;
    const respawn = next.model !== this.settings.model || next.mode !== this.settings.mode || next.effort !== this.settings.effort;
    this.settings = next;
    // The new model or mode applies from the next process; --resume keeps the conversation.
    if (respawn && !this.running) this.kill();
    this.emit('settings', { ...this.settings });
  }

  // ---- turn end -------------------------------------------------------------------------------

  // The files this turn edited, as one card in the chat (computed by comparing the tree before and after).
  async collectChanges() {
    const baseline = this.baseline;
    this.baseline = null;
    if (!baseline) return;
    const gen = this.gen;
    const before = await baseline;
    if (!before) return;
    const after = await this.changes.snapshot(this.cwd);
    if (!after || after === before || this.gen !== gen) return;
    const summary = await this.changes.summarize(this.cwd, before, after);
    if (!summary?.files?.length || this.gen !== gen) return;
    const sum = (key) => summary.files.reduce((n, file) => n + (file[key] || 0), 0);
    this.upsert({ kind: 'changes', uid: `changes:${randomUUID()}`, before, after, files: summary.files, total: summary.total, added: sum('added'), removed: sum('removed') });
  }

  finishTurn(info = {}) {
    if (this.finishing) return;
    this.finishing = true;
    clearTimeout(this.stopTimer);
    const gen = this.gen;
    this.collectChanges().catch(() => {}).then(() => { if (this.gen === gen) this.endTurn(info); });
  }

  endTurn({ error, stopped, cost } = {}) {
    this.finishing = false;
    if (this.current) this.upsert({ ...this.current, streaming: false });
    this.current = null;
    for (const item of this.pending.values()) this.upsert({ ...item, status: 'cancelled' });
    this.pending.clear();
    this.cancelAccess();
    if (error) this.notice(error, 'error');
    else if (stopped) this.notice('Stopped.');
    this.setRunning(false);
    this.emit('turn-end', { error: error || null, stopped: Boolean(stopped), cost: cost ?? null });
    // A turn that ended with the CLI still holding an old mode or model gets a fresh process next time.
  }

  failTurn(text) {
    this.kill();
    this.finishTurn({ error: text });
  }

  dispose() {
    clearTimeout(this.stopTimer);
    this.kill();
    this.removeAllListeners();
  }
}
