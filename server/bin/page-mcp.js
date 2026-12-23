#!/usr/bin/env node
// A tiny MCP server (stdio, newline-delimited JSON-RPC) that Claude Code starts. It gives Claude read-only tools for
// the page in the user's tab. It holds no logic of its own: each call goes to the Pilot server, which asks the panel.
// Env: PILOT_URL (http://127.0.0.1:<port>) and PILOT_TOKEN.
import readline from 'node:readline';

const URL_BASE = process.env.PILOT_URL || '';
const TOKEN = process.env.PILOT_TOKEN || '';
const VERSION = '1.0.0';

const TOOLS = [
  { name: 'page_info', description: "The URL, title, viewport size and scroll position of the page the user has open.", inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'page_screenshot', description: "A screenshot of what the user currently sees in their browser tab (the visible part of the page).", inputSchema: { type: 'object', properties: {}, additionalProperties: false } },
  { name: 'page_read', description: "The visible text of the page and a list of its buttons, links and inputs with their labels and CSS selectors. Pass `selector` to read only one part of the page.", inputSchema: { type: 'object', properties: { selector: { type: 'string', description: 'CSS selector to read only that part.' } }, additionalProperties: false } },
  { name: 'page_element', description: "Details of the first element matching a CSS selector: tag, classes, attributes, text, size and position, and key computed styles. Use it to check how something is built or styled.", inputSchema: { type: 'object', properties: { selector: { type: 'string', description: 'CSS selector.' } }, required: ['selector'], additionalProperties: false } },
  { name: 'page_console', description: "The errors and warnings in the browser console of the page the user has open (uncaught errors, console.error and console.warn, rejected promises, files that failed to load). Recording starts when Bigin Pilot attaches to the page, so ask the user to reload or repeat the action if you need something that happened earlier. Use this, not any other browser or DevTools tool, to check console errors.", inputSchema: { type: 'object', properties: { level: { type: 'string', enum: ['error', 'warn', 'all'], description: 'Which messages; default all.' } }, additionalProperties: false } },
  { name: 'page_click', description: "Click an element in the user's page. The user must approve each click. Pass the CSS `selector` from page_read and, when you know it, the element's visible `text`; the click is refused if the element no longer matches that text.", inputSchema: { type: 'object', properties: { selector: { type: 'string', description: 'CSS selector.' }, text: { type: 'string', description: "The element's visible label, as shown by page_read." } }, required: ['selector'], additionalProperties: false } },
  { name: 'page_type', description: "Type text into an input, textarea or editable element (replacing what is there). The user must approve. Never use it for passwords. Set `submit` to press Enter afterwards.", inputSchema: { type: 'object', properties: { selector: { type: 'string' }, text: { type: 'string', description: 'The text to enter.' }, submit: { type: 'boolean' } }, required: ['selector', 'text'], additionalProperties: false } },
  { name: 'page_key', description: "Press one key (Enter, Escape, Tab, ArrowDown, ArrowUp, ArrowLeft, ArrowRight, Backspace) on an element, or on the focused one. The user must approve.", inputSchema: { type: 'object', properties: { key: { type: 'string' }, selector: { type: 'string' } }, required: ['key'], additionalProperties: false } },
  { name: 'page_scroll', description: "Scroll the page, or one scrollable element, up, down, to the top or to the bottom. The user must approve.", inputSchema: { type: 'object', properties: { direction: { type: 'string', enum: ['up', 'down', 'top', 'bottom'] }, selector: { type: 'string' } }, required: ['direction'], additionalProperties: false } },
  { name: 'page_select', description: "Choose an option in a <select> by its value or visible label. The user must approve.", inputSchema: { type: 'object', properties: { selector: { type: 'string' }, value: { type: 'string' } }, required: ['selector', 'value'], additionalProperties: false } },
  { name: 'page_navigate', description: "Open a web address (http or https) in the user's current tab, for example the home page of the app. The user must approve each navigation and sees the address first. Prefer clicking a link on the page when there is one.", inputSchema: { type: 'object', properties: { url: { type: 'string', description: 'Full address, or a path such as /home to stay on the same site.' } }, required: ['url'], additionalProperties: false } }
];

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
const fail = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

async function callTool(name, args) {
  if (!TOOLS.some((tool) => tool.name === name)) return { isError: true, content: [{ type: 'text', text: `Unknown tool ${name}.` }] };
  try {
    const response = await fetch(`${URL_BASE}/api/page/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-copilot-token': TOKEN },
      body: JSON.stringify({ tool: name, args: args || {} }),
      signal: AbortSignal.timeout(180000) // the user may be asked to allow seeing the page first
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || data.ok === false) return { isError: true, content: [{ type: 'text', text: data?.error?.message || `The Pilot server answered ${response.status}.` }] };
    const content = [];
    if (data.result?.text) content.push({ type: 'text', text: data.result.text });
    if (data.result?.image) content.push({ type: 'image', data: data.result.image.data, mimeType: data.result.image.mime });
    return { content: content.length ? content : [{ type: 'text', text: '(nothing)' }] };
  } catch (error) {
    return { isError: true, content: [{ type: 'text', text: `The Pilot server could not be reached: ${error.message}` }] };
  }
}

const lines = readline.createInterface({ input: process.stdin });
lines.on('line', async (line) => {
  if (!line.trim()) return;
  let message;
  try { message = JSON.parse(line); } catch { return; }
  const { id, method, params } = message;
  if (id === undefined) return; // notifications need no answer
  if (method === 'initialize') return reply(id, { protocolVersion: params?.protocolVersion || '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'pilot', version: VERSION } });
  if (method === 'ping') return reply(id, {});
  if (method === 'tools/list') return reply(id, { tools: TOOLS });
  if (method === 'tools/call') return reply(id, await callTool(params?.name, params?.arguments));
  fail(id, -32601, 'Method not found.');
});
lines.on('close', () => process.exit(0));
