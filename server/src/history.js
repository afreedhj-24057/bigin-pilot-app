// Past conversations of a project: Claude Code saves every session as a .jsonl file in
// ~/.claude/projects/<project folder with every non-alphanumeric character replaced by "-">/.
// This lists them for the panel and rebuilds the chat items of one, so it can be resumed with --resume <id>.
import { createReadStream } from 'node:fs';
import { open, readdir, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9-]{7,79}$/;
const HEAD_BYTES = 256 * 1024; // enough for the title and the first prompt
const MAX_SESSIONS = 100;
const MAX_ITEMS = 400;
const MAX_TEXT = 20000;
const BRIEF_RE = /\n\n## (?:Changes the user made in the panel|Selected elements|Design tokens of the selection|Page)\n/;

export const encodeProjectDir = (dir) => String(dir).replace(/[^A-Za-z0-9]/g, '-');

// The folders Claude Code may have used for this project (the folder as given, and with symlinks resolved).
export async function sessionDirs(cwd, home = os.homedir()) {
  const root = path.join(home, '.claude', 'projects');
  const names = new Set([encodeProjectDir(cwd)]);
  try { names.add(encodeProjectDir(await realpath(cwd))); } catch { /* the folder is gone */ }
  return [...names].map((name) => path.join(root, name));
}

const clip = (value, max) => String(value ?? '').slice(0, max);

// What the user typed: the panel appends its brief, selected elements and page to the message; the chat shows only the first part.
function userText(content) {
  const raw = typeof content === 'string' ? content : (Array.isArray(content) ? content.filter((b) => b?.type === 'text').map((b) => b.text).join('\n') : '');
  return raw.split(BRIEF_RE)[0].replace(/\n\(Sent at [^)]*\.\)\s*$/, '').trim();
}

const isToolResult = (content) => Array.isArray(content) && content.some((b) => b?.type === 'tool_result');
const isNoise = (text) => !text || /^<(?:command-|local-command|system-reminder|task-notification)/.test(text) || text.startsWith('Caveat:');

// How many messages a conversation has (what you typed, and Claude's replies). A line count, not a parse, so a big
// file stays cheap; the result is remembered until the file changes.
const counts = new Map();
async function countMessages(file, info) {
  const key = `${file}:${info.size}:${info.mtimeMs}`;
  if (counts.has(key)) return counts.get(key);
  let total = 0;
  const lines = readline.createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of lines) {
    if (line.includes('"isSidechain":true')) continue;
    if (line.includes('"type":"user"') && !line.includes('"tool_result"') && !line.includes('"isMeta":true')) total += 1;
    else if (line.includes('"type":"assistant"') && line.includes('"type":"text"')) total += 1;
  }
  if (counts.size > 500) counts.clear();
  counts.set(key, total);
  return total;
}

// A short summary of one file: its title, first prompt and last-changed time. Reads only the start of the file.
async function summarize(file, id) {
  const info = await stat(file);
  const handle = await open(file, 'r');
  let head = '';
  try {
    const { bytesRead, buffer } = await handle.read(Buffer.alloc(Math.min(HEAD_BYTES, info.size)), 0, Math.min(HEAD_BYTES, info.size), 0);
    head = buffer.toString('utf8', 0, bytesRead);
  } finally { await handle.close(); }
  let title = '';
  let first = '';
  for (const line of head.split('\n')) {
    if (!line.startsWith('{')) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; } // the last line of the chunk may be cut
    if (entry.type === 'custom-title' && entry.customTitle) title = entry.customTitle;
    else if (!first && entry.type === 'user' && !entry.isSidechain && !entry.isMeta && !isToolResult(entry.message?.content)) {
      const text = userText(entry.message?.content);
      if (!isNoise(text)) first = text;
    }
  }
  if (!first) return null; // nothing was ever asked: not worth listing
  return { id, title: clip(title || first.replace(/\s+/g, ' '), 120), preview: clip(first.replace(/\s+/g, ' '), 200), updatedAt: info.mtimeMs, size: info.size, messages: await countMessages(file, info) };
}

export async function listSessions(cwd, { home } = {}) {
  const found = new Map();
  for (const dir of await sessionDirs(cwd, home)) {
    let names = [];
    try { names = await readdir(dir); } catch { continue; }
    for (const name of names) {
      const id = name.endsWith('.jsonl') ? name.slice(0, -6) : '';
      if (!ID_RE.test(id) || found.has(id)) continue;
      try {
        const summary = await summarize(path.join(dir, name), id);
        if (summary) found.set(id, summary);
      } catch { /* unreadable: skip it */ }
    }
  }
  return [...found.values()].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, MAX_SESSIONS);
}

// Rebuilds the chat items (user, assistant, tool) of one saved session. Returns null if there is no such session.
export async function loadSession(cwd, id, { home } = {}) {
  if (!ID_RE.test(String(id))) return null;
  let file = '';
  for (const dir of await sessionDirs(cwd, home)) {
    const candidate = path.join(dir, `${id}.jsonl`);
    try { await stat(candidate); file = candidate; break; } catch { /* try the next folder */ }
  }
  if (!file) return null;

  const items = [];
  const tools = new Map();
  const lines = readline.createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
  for await (const line of lines) {
    if (!line.startsWith('{')) continue;
    let entry;
    try { entry = JSON.parse(line); } catch { continue; }
    if (entry.isSidechain || entry.isMeta || (entry.type !== 'user' && entry.type !== 'assistant')) continue;
    const content = entry.message?.content;
    if (entry.type === 'user') {
      if (isToolResult(content)) {
        for (const block of content) {
          const tool = block?.type === 'tool_result' && tools.get(block.tool_use_id);
          if (!tool) continue;
          tool.status = block.is_error ? 'error' : 'done';
          if (block.is_error) tool.error = clip(typeof block.content === 'string' ? block.content : (Array.isArray(block.content) ? block.content.filter((p) => p?.type === 'text').map((p) => p.text).join(' ') : ''), 300);
        }
        continue;
      }
      const text = userText(content);
      if (!isNoise(text)) items.push({ kind: 'user', uid: `user:${entry.uuid}`, text: clip(text, MAX_TEXT) });
    } else if (Array.isArray(content)) {
      for (const block of content) {
        if (block?.type === 'text' && block.text?.trim()) items.push({ kind: 'assistant', uid: `assistant:${entry.uuid}:${items.length}`, text: clip(block.text, MAX_TEXT), streaming: false });
        else if (block?.type === 'tool_use') {
          const tool = { kind: 'tool', uid: `tool:${block.id}`, id: block.id, name: block.name, input: block.input, status: 'done' };
          tools.set(block.id, tool);
          items.push(tool);
        }
      }
    }
  }
  return items.slice(-MAX_ITEMS);
}
