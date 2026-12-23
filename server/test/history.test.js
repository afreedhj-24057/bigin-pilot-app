import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { encodeProjectDir, listSessions, loadSession } from '../src/history.js';

const ID = '11111111-2222-3333-4444-555555555555';
async function setup(cwd = '/Users/x/My Project') {
  const home = await mkdtemp(path.join(os.tmpdir(), 'pilot-history-'));
  const dir = path.join(home, '.claude', 'projects', encodeProjectDir(cwd));
  await mkdir(dir, { recursive: true });
  const lines = [
    { type: 'custom-title', customTitle: 'Fix header' },
    { type: 'user', uuid: 'u1', message: { role: 'user', content: 'Make the header blue\n\n## Selected elements\n\n- <div>' } },
    { type: 'assistant', uuid: 'a1', message: { content: [{ type: 'text', text: 'On it.' }, { type: 'tool_use', id: 't1', name: 'Edit', input: { file_path: 'a.css' } }] } },
    { type: 'user', uuid: 'u2', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] } },
    { type: 'assistant', uuid: 'a2', isSidechain: true, message: { content: [{ type: 'text', text: 'hidden' }] } },
    { type: 'assistant', uuid: 'a3', message: { content: [{ type: 'text', text: 'Done.' }] } },
  ];
  await writeFile(path.join(dir, `${ID}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n'));
  await writeFile(path.join(dir, '22222222-2222-3333-4444-555555555555.jsonl'), JSON.stringify({ type: 'api-request-route' }));
  return { home, cwd };
}

test('encodeProjectDir matches Claude Code folder names', () => {
  assert.equal(encodeProjectDir('/Users/a/Developer tools/x'), '-Users-a-Developer-tools-x');
});

test('listSessions lists sessions that have a prompt, newest first', async () => {
  const { home, cwd } = await setup();
  const list = await listSessions(cwd, { home });
  assert.equal(list.length, 1);
  assert.equal(list[0].id, ID);
  assert.equal(list[0].title, 'Fix header');
  assert.equal(list[0].preview, 'Make the header blue');
});

test('loadSession rebuilds user, assistant and tool items', async () => {
  const { home, cwd } = await setup();
  const items = await loadSession(cwd, ID, { home });
  assert.deepEqual(items.map((i) => i.kind), ['user', 'assistant', 'tool', 'assistant']);
  assert.equal(items[0].text, 'Make the header blue');
  assert.equal(items[2].status, 'done');
  assert.equal(await loadSession(cwd, '../../etc/passwd', { home }), null);
  assert.equal(await loadSession(cwd, '99999999-2222-3333-4444-555555555555', { home }), null);
});
