import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { snapshotTree, diffSummary, treeDiff, undoTurn } from '../src/git.js';
import { ClaudeChat } from '../src/claude.js';

function repo() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-changes-')));
  const run = (...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'ignore' });
  run('init', '-q'); run('config', 'user.email', 't@t'); run('config', 'user.name', 't');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'ignored.txt\n');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\nthree\n');
  fs.writeFileSync(path.join(dir, 'gone.txt'), 'bye\n');
  run('add', '-A'); run('commit', '-q', '-m', 'init');
  return dir;
}

test('a turn diff shows only what changed between the two snapshots, not earlier edits', async () => {
  const dir = repo();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'ONE\ntwo\nthree\n'); // edited by the user before the turn
  const before = await snapshotTree(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'ONE\ntwo\nthree\nfour\n');
  fs.writeFileSync(path.join(dir, 'new.txt'), 'x\ny\n');
  fs.writeFileSync(path.join(dir, 'ignored.txt'), 'nope\n');
  fs.rmSync(path.join(dir, 'gone.txt'));
  const after = await snapshotTree(dir);
  const { files, total } = await diffSummary(dir, before, after);
  assert.equal(total, 3);
  assert.deepEqual(files.map((f) => [f.path, f.status, f.added, f.removed]), [['a.txt', 'M', 1, 0], ['gone.txt', 'D', 0, 1], ['new.txt', 'A', 2, 0]]);
  const diff = await treeDiff(dir, before, after, files[0]);
  assert.match(diff.diff, /\+four/);
  assert.doesNotMatch(diff.diff, /\+ONE/); // the user's own earlier edit is not part of this turn
  assert.equal(await snapshotTree(dir), after); // snapshots never touch the real index or files
  assert.equal(execFileSync('git', ['-C', dir, 'diff', '--cached', '--name-only']).toString(), '');
});

test('snapshotTree is null outside a git repository', async () => {
  assert.equal(await snapshotTree(fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-nogit-'))), null);
});

test('a finished turn adds a changes card before the turn ends; no edits, no card', async () => {
  let n = 0;
  const trees = ['a'.repeat(40), 'b'.repeat(40), 'b'.repeat(40), 'b'.repeat(40)];
  const changes = { snapshot: async () => trees[n++], summarize: async () => ({ files: [{ path: 'x.js', status: 'M', added: 2, removed: 1, binary: false }], total: 1 }) };
  const chat = new ClaudeChat({ cwd: '/x', changes });
  chat.write = () => {};
  chat.send({ text: 'hi' });
  await new Promise((r) => setTimeout(r, 10));
  const order = [];
  chat.on('upsert', (item) => order.push(item.kind));
  chat.on('turn-end', () => order.push('end'));
  chat.finishTurn({});
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(order, ['changes', 'end']);
  const card = chat.items.find((i) => i.kind === 'changes');
  assert.equal(card.added, 2); assert.equal(card.before, 'a'.repeat(40));
  // second turn: same tree before and after -> nothing changed -> no card
  chat.send({ text: 'again' });
  await new Promise((r) => setTimeout(r, 10));
  chat.finishTurn({});
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(chat.items.filter((i) => i.kind === 'changes').length, 1);
  assert.equal(chat.running, false);
});

test('undo puts a turn back, deletes files it created, and leaves files edited since', async () => {
  const dir = repo();
  const before = await snapshotTree(dir);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'changed\n');
  fs.writeFileSync(path.join(dir, 'new.txt'), 'x\n');
  fs.rmSync(path.join(dir, 'gone.txt'));
  const after = await snapshotTree(dir);
  const { files } = await diffSummary(dir, before, after);
  fs.writeFileSync(path.join(dir, 'a.txt'), 'edited later\n'); // edited after the turn
  const result = await undoTurn(dir, before, after, files);
  assert.deepEqual(result.reverted.sort(), ['gone.txt', 'new.txt']);
  assert.equal(result.skipped[0].path, 'a.txt');
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'edited later\n');
  assert.equal(fs.readFileSync(path.join(dir, 'gone.txt'), 'utf8'), 'bye\n');
  assert.equal(fs.existsSync(path.join(dir, 'new.txt')), false);
  assert.equal(execFileSync('git', ['-C', dir, 'diff', '--cached', '--name-only']).toString(), '');
});

test('the diff of a file is found when the server runs in a sub-folder of the repository', async () => {
  const dir = repo();
  const sub = path.join(dir, 'webapps', 'App');
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, 'f.js'), 'a\n');
  execFileSync('git', ['-C', dir, 'add', '-A']); execFileSync('git', ['-C', dir, '-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'sub']);
  const before = await snapshotTree(sub);
  fs.writeFileSync(path.join(sub, 'f.js'), 'a\nb\n');
  const after = await snapshotTree(sub);
  const { files } = await diffSummary(sub, before, after);
  assert.equal(files[0].path, 'webapps/App/f.js');
  assert.match((await treeDiff(sub, before, after, files[0])).diff, /\+b/);
});
