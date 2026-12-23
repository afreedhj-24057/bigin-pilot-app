import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gitStatus, gitDiff } from '../src/git.js';

const run = (dir, ...args) => execFileSync('git', ['-C', dir, ...args], { stdio: 'pipe' });
function repo(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-git-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  run(dir, 'init', '-q'); run(dir, 'config', 'user.email', 't@example.com'); run(dir, 'config', 'user.name', 't');
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src/a.js'), 'one\ntwo\n');
  fs.writeFileSync(path.join(dir, 'gone.txt'), 'bye\n');
  run(dir, 'add', '.'); run(dir, 'commit', '-qm', 'init');
  return dir;
}

test('status lists modified, deleted and new files; diff shows the lines', async (t) => {
  const dir = repo(t);
  fs.writeFileSync(path.join(dir, 'src/a.js'), 'one\nTWO\n');
  fs.rmSync(path.join(dir, 'gone.txt'));
  fs.writeFileSync(path.join(dir, 'new file.md'), 'hello\n');
  const status = await gitStatus(dir);
  assert.equal(status.ok, true);
  assert.deepEqual(status.files.map((f) => [f.path, f.status]), [['gone.txt', 'D'], ['new file.md', 'U'], ['src/a.js', 'M']]);
  const diff = await gitDiff(dir, 'src/a.js');
  assert.match(diff.diff, /^-two$/m); assert.match(diff.diff, /^\+TWO$/m);
  assert.match((await gitDiff(dir, 'new file.md')).diff, /^\+hello$/m);
});

test('diff only answers for files git reports as changed, and reports non-repos', async (t) => {
  const dir = repo(t);
  assert.equal((await gitDiff(dir, '../../etc/passwd')).status, 404);
  assert.equal((await gitDiff(dir, 'src/a.js')).status, 404);
  assert.equal((await gitDiff(dir, '')).status, 400);
  const plain = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-nogit-'));
  t.after(() => fs.rmSync(plain, { recursive: true, force: true }));
  assert.equal((await gitStatus(plain)).ok, false);
});

test('revert discards changes (and removes new files) without staging anything', async (t) => {
  const { gitRevert } = await import('../src/git.js');
  const dir = repo(t);
  fs.writeFileSync(path.join(dir, 'src/a.js'), 'changed\n');
  fs.rmSync(path.join(dir, 'gone.txt'));
  fs.writeFileSync(path.join(dir, 'new.md'), 'x\n');
  run(dir, 'add', 'src/a.js'); // staged edit: revert must undo it too
  const result = await gitRevert(dir, ['src/a.js', 'gone.txt', 'new.md', 'nothing.txt', '../outside']);
  assert.deepEqual(result.reverted.sort(), ['gone.txt', 'new.md', 'src/a.js']);
  assert.deepEqual(result.skipped.map((s) => s.path).sort(), ['../outside', 'nothing.txt']);
  assert.equal(fs.readFileSync(path.join(dir, 'src/a.js'), 'utf8'), 'one\ntwo\n');
  assert.equal(fs.existsSync(path.join(dir, 'gone.txt')), true);
  assert.equal(fs.existsSync(path.join(dir, 'new.md')), false);
  assert.equal((await gitStatus(dir)).files.length, 0);
  assert.equal((await gitRevert(dir, [])).status, 400);
});

test('revert one change of a file leaves the other changes and the index alone', async (t) => {
  const { gitRevertHunk } = await import('../src/git.js');
  const dir = repo(t);
  const lines = Array.from({ length: 30 }, (_, i) => `line ${i + 1}`);
  fs.writeFileSync(path.join(dir, 'big.txt'), `${lines.join('\n')}\n`);
  run(dir, 'add', 'big.txt'); run(dir, 'commit', '-qm', 'big');
  const edited = lines.slice(); edited[1] = 'EDIT TOP'; edited[27] = 'EDIT BOTTOM';
  fs.writeFileSync(path.join(dir, 'big.txt'), `${edited.join('\n')}\n`);
  const { diff } = await gitDiff(dir, 'big.txt');
  const hunks = diff.split('\n').reduce((acc, line) => { if (line.startsWith('@@')) acc.push([line]); else if (acc.length) acc.at(-1).push(line); return acc; }, []).map((h) => h.join('\n').replace(/\n+$/, ''));
  assert.equal(hunks.length, 2);
  assert.equal((await gitRevertHunk(dir, 'big.txt', 0, 'not the hunk')).status, 409); // stale: nothing changes
  assert.equal((await gitRevertHunk(dir, 'big.txt', 0, hunks[0])).ok, true);
  const now = fs.readFileSync(path.join(dir, 'big.txt'), 'utf8');
  assert.ok(now.includes('line 2\n') && !now.includes('EDIT TOP') && now.includes('EDIT BOTTOM'));
  assert.equal(run(dir, 'diff', '--cached', '--name-only').toString().trim(), ''); // nothing got staged
  assert.equal((await gitRevertHunk(dir, 'nope.txt', 0, 'x')).status, 404);
  fs.writeFileSync(path.join(dir, 'fresh.txt'), 'a\n');
  assert.equal((await gitRevertHunk(dir, 'fresh.txt', 0, 'x')).status, 422); // a new file is reverted whole
});
