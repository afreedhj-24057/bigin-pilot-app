#!/usr/bin/env node
// A stand-in for the Claude Code CLI: reads stream-json from stdin and answers from a script keyed on the
// message text. Records its argv (one JSON line per start) in $FAKE_CLAUDE_LOG so tests can check --resume.
import fs from 'node:fs';
import readline from 'node:readline';

const argv = process.argv.slice(2);
if (process.env.FAKE_CLAUDE_LOG) fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, `${JSON.stringify(argv)}\n`);
const resumeAt = argv.indexOf('--resume');
const sessionId = resumeAt >= 0 ? argv[resumeAt + 1] : `sess-${process.pid}`;
const out = (object) => process.stdout.write(`${JSON.stringify(object)}\n`);
const delta = (text) => out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });
const result = (extra = {}) => out({ type: 'result', subtype: 'success', is_error: false, session_id: sessionId, total_cost_usd: 0.01, ...extra });

out({ type: 'system', subtype: 'init', session_id: sessionId });
const waiting = new Map();
let toolCount = 0;
let turnTimer = null;

async function onUser(message) {
  const content = message.message.content;
  const text = typeof content === 'string' ? content : content.find((block) => block.type === 'text')?.text || '';
  if (text.startsWith('die')) process.exit(1);
  if (text.startsWith('auth')) { result({ is_error: true, subtype: 'error_during_execution', result: 'Please run /login' }); return; }
  if (text.startsWith('hang')) { turnTimer = setTimeout(() => {}, 60000); return; }
  if (text.startsWith('ask')) {
    const n = ++toolCount;
    out({ type: 'control_request', request_id: `perm-${n}`, request: { subtype: 'can_use_tool', tool_name: 'AskUserQuestion', input: { questions: [{ question: 'Which file?', header: 'File', multiSelect: false, options: [{ label: 'JS', description: 'js' }, { label: 'HTML', description: 'html' }] }] } } });
    const answer = await new Promise((resolve) => waiting.set(`perm-${n}`, resolve));
    const said = answer.behavior === 'allow' ? `Chose ${answer.updatedInput.answers['Which file?']}.` : answer.message;
    delta(said);
    out({ type: 'assistant', message: { content: [{ type: 'text', text: said }] } });
    result();
    return;
  }
  if (text.startsWith('edit')) {
    const n = ++toolCount;
    out({ type: 'control_request', request_id: `perm-${n}`, request: { subtype: 'can_use_tool', tool_name: 'Edit', input: { file_path: 'a.js', old_string: 'x', new_string: 'y' } } });
    const answer = await new Promise((resolve) => waiting.set(`perm-${n}`, resolve));
    if (answer.behavior === 'allow') {
      out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: `tu-${n}`, name: 'Edit', input: answer.updatedInput }] } });
      out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: `tu-${n}`, content: 'ok' }] } });
      delta('Edited.');
      out({ type: 'assistant', message: { content: [{ type: 'text', text: 'Edited.' }] } });
    } else {
      delta('Denied.');
      out({ type: 'assistant', message: { content: [{ type: 'text', text: 'Denied.' }] } });
    }
    result();
    return;
  }
  delta('Hello ');
  delta('there');
  out({ type: 'assistant', message: { content: [{ type: 'text', text: `Hello there (${text.length} chars)` }] } });
  result();
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  if (message.type === 'user') onUser(message);
  else if (message.type === 'control_response') waiting.get(message.response.request_id)?.(message.response.response);
  else if (message.type === 'control_request' && message.request.subtype === 'interrupt') {
    clearTimeout(turnTimer);
    out({ type: 'control_response', response: { subtype: 'success', request_id: message.request_id } });
    result({ is_error: true, subtype: 'error_during_execution', result: '[Request interrupted by user]' });
  }
});
