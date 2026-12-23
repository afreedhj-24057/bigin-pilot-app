// Read-only git for the Changes tab: what changed in the project's working tree, and the diff of one file.
// Every call is `git` run directly (no shell) with fixed arguments; a path is only used when it is in git's own list.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MAX_FILES = 500;
const MAX_DIFF = 400 * 1024;

function git(dir, args, { allowCodes = [0], env = {} } = {}) {
  return new Promise((resolve, reject) => {
    execFile('git', ['-C', dir, '-c', 'core.quotepath=false', '-c', 'color.ui=never', ...args],
      { maxBuffer: 8 * 1024 * 1024, timeout: 15000, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', ...env } },
      (error, stdout) => {
        if (error && !allowCodes.includes(error.code)) { reject(Object.assign(new Error(error.code === 'ENOENT' ? 'git is not installed.' : 'git could not read this project.'), { code: error.code })); return; }
        resolve(String(stdout));
      });
  });
}

// One letter per file, like an editor's source-control view.
function letterOf(x, y) {
  if (x === '?' && y === '?') return 'U';           // not tracked yet
  if (x === 'U' || y === 'U' || (x === 'A' && y === 'A') || (x === 'D' && y === 'D')) return '!'; // conflict
  if (x === 'R' || y === 'R') return 'R';
  if (x === 'D' || y === 'D') return 'D';
  if (x === 'A' || y === 'A') return 'A';
  return 'M';
}

export async function gitStatus(dir) {
  let inside;
  try { inside = (await git(dir, ['rev-parse', '--is-inside-work-tree'])).trim(); } catch (error) { return { ok: false, error: error.message }; }
  if (inside !== 'true') return { ok: false, error: 'This project is not a git repository.' };
  const branch = (await git(dir, ['rev-parse', '--abbrev-ref', 'HEAD'], { allowCodes: [0, 128] }).catch(() => '')).trim();
  const raw = await git(dir, ['status', '--porcelain=v1', '-z', '--untracked-files=all']);
  const parts = raw.split('\0').filter(Boolean);
  const files = [];
  for (let i = 0; i < parts.length; i += 1) {
    const entry = parts[i];
    const x = entry[0], y = entry[1];
    const file = { path: entry.slice(3), status: letterOf(x, y), staged: x !== ' ' && x !== '?' };
    if (x === 'R' || x === 'C') { file.from = parts[i + 1]; i += 1; }
    files.push(file);
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { ok: true, branch, files: files.slice(0, MAX_FILES), total: files.length, truncated: files.length > MAX_FILES };
}

export async function gitDiff(dir, wanted) {
  if (typeof wanted !== 'string' || !wanted || wanted.includes('\0')) return { ok: false, status: 400, error: 'A file path is required.' };
  const status = await gitStatus(dir);
  if (!status.ok) return status;
  const file = status.files.find((item) => item.path === wanted);
  if (!file) return { ok: false, status: 404, error: 'That file has no changes.' };
  const full = path.resolve(dir, file.path);
  let text;
  if (file.status === 'U') {
    // A new file: show it as all added.
    try {
      const stat = fs.statSync(full);
      if (!stat.isFile()) return { ok: true, diff: '', binary: false };
      const buffer = fs.readFileSync(full);
      if (buffer.subarray(0, 8000).includes(0)) return { ok: true, diff: '', binary: true, status: file.status };
      const lines = buffer.toString('utf8').split('\n');
      if (lines.at(-1) === '') lines.pop();
      text = `new file: ${file.path}\n@@ -0,0 +1,${lines.length} @@\n${lines.map((line) => `+${line}`).join('\n')}\n`;
    } catch { return { ok: false, status: 404, error: 'That file could not be read.' }; }
  } else {
    // Staged and unstaged changes together, against the last commit.
    text = await git(dir, ['diff', 'HEAD', '--no-ext-diff', '--no-textconv', '-M', '--', file.path, ...(file.from ? [file.from] : [])], { allowCodes: [0, 1] }).catch(() => '');
  }
  if (/^Binary files .* differ$/m.test(text) || /^GIT binary patch/m.test(text)) return { ok: true, diff: '', binary: true, status: file.status };
  const cut = text.length > MAX_DIFF;
  return { ok: true, diff: cut ? text.slice(0, MAX_DIFF) : text, truncated: cut, binary: false, status: file.status };
}

// Discards the changes in the given files, like "Revert" in Bigin Studio: the file goes back to its last commit.
// It never stages or unstages for the user. A new file git does not track yet is deleted; a conflicted file is left alone.
export async function gitRevert(dir, wanted) {
  if (!Array.isArray(wanted) || !wanted.length || wanted.length > MAX_FILES || wanted.some((p) => typeof p !== 'string' || !p || p.includes('\0'))) {
    return { ok: false, status: 400, error: 'Give the files to revert.' };
  }
  const status = await gitStatus(dir);
  if (!status.ok) return status;
  const byPath = new Map(status.files.map((file) => [file.path, file]));
  const root = fs.realpathSync(dir);
  const reverted = [], skipped = [];
  for (const wantedPath of new Set(wanted)) {
    const file = byPath.get(wantedPath);
    if (!file) { skipped.push({ path: wantedPath, reason: 'It has no changes.' }); continue; }
    if (file.status === '!') { skipped.push({ path: wantedPath, reason: 'It has a merge conflict. Resolve it first.' }); continue; }
    const full = path.resolve(root, file.path);
    if (full !== root && !full.startsWith(root + path.sep)) { skipped.push({ path: wantedPath, reason: 'It is outside the project.' }); continue; }
    try {
      if (file.status === 'U') fs.rmSync(full, { force: true });                       // untracked: remove it
      else if (file.status === 'A') await git(dir, ['rm', '-f', '-q', '--', file.path]); // new and staged: forget it and delete it
      else if (file.status === 'R') {                                                    // renamed: put the old name back, drop the new one
        await git(dir, ['rm', '-f', '-q', '--', file.path]);
        if (file.from) await git(dir, ['restore', '--source=HEAD', '--staged', '--worktree', '--', file.from]);
      } else await git(dir, ['restore', '--source=HEAD', '--staged', '--worktree', '--', file.path]);
      reverted.push(file.path);
    } catch (error) { skipped.push({ path: wantedPath, reason: error.message }); }
  }
  return { ok: true, reverted, skipped };
}

// Splits a one-file diff into its header and hunks ("@@ ... @@" blocks).
function splitHunks(text) {
  const lines = text.split('\n');
  const first = lines.findIndex((line) => line.startsWith('@@'));
  if (first < 0) return null;
  const header = lines.slice(0, first).join('\n');
  const hunks = [];
  for (let i = first; i < lines.length;) {
    let j = i + 1;
    while (j < lines.length && !lines[j].startsWith('@@')) j += 1;
    hunks.push(lines.slice(i, j).join('\n').replace(/\n+$/, ''));
    i = j;
  }
  return { header, hunks };
}

function applyReverse(dir, patch) {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-C', dir, 'apply', '-R', '--recount', '--whitespace=nowarn', '-'], { stdio: ['pipe', 'ignore', 'pipe'], env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } });
    let err = '';
    child.stderr.on('data', (chunk) => { err += chunk; });
    child.on('error', reject);
    child.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err.trim() || 'git could not apply the change.'))));
    child.stdin.end(patch);
  });
}

// Reverts one change (hunk) of a modified file in the working tree: the other changes, and the index, stay as they are.
// `expected` is the hunk the user saw; if the file has changed since, nothing is touched.
export async function gitRevertHunk(dir, wanted, index, expected) {
  if (typeof wanted !== 'string' || !wanted || wanted.includes('\0') || !Number.isInteger(index) || index < 0 || typeof expected !== 'string' || !expected) {
    return { ok: false, status: 400, error: 'Say which change to revert.' };
  }
  const status = await gitStatus(dir);
  if (!status.ok) return status;
  const file = status.files.find((item) => item.path === wanted);
  if (!file) return { ok: false, status: 404, error: 'That file has no changes.' };
  if (file.status !== 'M') return { ok: false, status: 422, error: 'Only a modified file can be reverted one change at a time. Revert the whole file instead.' };
  const text = await git(dir, ['diff', 'HEAD', '--no-ext-diff', '--no-textconv', '--no-renames', '--', file.path], { allowCodes: [0, 1] }).catch(() => '');
  const parts = splitHunks(text);
  const hunk = parts?.hunks[index];
  if (!hunk || hunk.trim() !== expected.trim()) return { ok: false, status: 409, error: 'The file has changed since you opened this diff. Refresh and try again.' };
  try { await applyReverse(dir, `${parts.header}\n${hunk}\n`); } catch (error) { return { ok: false, status: 409, error: `That change could not be reverted: ${error.message}` }; }
  return { ok: true, reverted: file.path };
}

// ---- what one chat turn changed ---------------------------------------------------------------------------
// Before and after a turn the whole working tree (tracked, new, minus .gitignore) is written to a git tree object through a
// throw-away copy of the index, so the user's real index and files are never touched. Comparing the two trees gives exactly
// what this turn changed, even when the tree already had uncommitted edits.
const TREE_RE = /^[0-9a-f]{40,64}$/;
const MAX_TURN_FILES = 200;

// Returns the tree id, or null when this is not a git repository (or git failed).
export async function snapshotTree(dir) {
  let tmp = '';
  try {
    const gitDir = (await git(dir, ['rev-parse', '--absolute-git-dir'])).trim();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-index-'));
    const index = path.join(tmp, 'index');
    try { fs.copyFileSync(path.join(gitDir, 'index'), index); } catch { /* a repository with no index yet */ }
    const env = { GIT_INDEX_FILE: index };
    await git(dir, ['add', '-A', '--ignore-errors'], { env, allowCodes: [0, 1] });
    const tree = (await git(dir, ['write-tree'], { env })).trim();
    return TREE_RE.test(tree) ? tree : null;
  } catch { return null; } finally {
    if (tmp) fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// The files that differ between two trees, each with its status and line counts.
export async function diffSummary(dir, before, after) {
  if (!TREE_RE.test(before) || !TREE_RE.test(after)) return { files: [], total: 0 };
  const base = ['diff', '--no-ext-diff', '--no-textconv', '-M', '-z'];
  const [names, nums] = await Promise.all([git(dir, [...base, '--name-status', before, after]), git(dir, [...base, '--numstat', before, after])]);
  const counts = new Map();
  const numParts = nums.split('\0');
  for (let i = 0; i < numParts.length; i += 1) {
    const m = /^(-|\d+)\t(-|\d+)\t(.*)$/s.exec(numParts[i]);
    if (!m) continue;
    let file = m[3];
    if (file === '') { file = numParts[i + 2]; i += 2; } // a rename: "added\tdeleted\t\0old\0new"
    counts.set(file, m[1] === '-' ? { binary: true, added: 0, removed: 0 } : { binary: false, added: Number(m[1]), removed: Number(m[2]) });
  }
  const files = [];
  const parts = names.split('\0');
  for (let i = 0; i < parts.length && parts[i]; i += 1) {
    const code = parts[i][0];
    const file = { status: ['A', 'D', 'R'].includes(code) ? code : 'M' };
    if (code === 'R' || code === 'C') { file.from = parts[i + 1]; file.path = parts[i + 2]; i += 2; } else { file.path = parts[i + 1]; i += 1; }
    files.push({ path: file.path, ...(file.from ? { from: file.from } : {}), status: file.status, ...(counts.get(file.path) || { binary: false, added: 0, removed: 0 }) });
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  return { files: files.slice(0, MAX_TURN_FILES), total: files.length };
}

// The diff of one file between two trees (the same shape as gitDiff).
export async function treeDiff(dir, before, after, file) {
  if (!TREE_RE.test(before) || !TREE_RE.test(after) || !file || typeof file.path !== 'string') return { ok: false, status: 400, error: 'A file path is required.' };
  const text = await git(dir, ['diff', '--no-ext-diff', '--no-textconv', '-M', before, after, '--', `:(top,literal)${file.path}`, ...(file.from ? [`:(top,literal)${file.from}`] : [])], { allowCodes: [0, 1] }).catch(() => '');
  if (/^Binary files .* differ$/m.test(text) || /^GIT binary patch/m.test(text)) return { ok: true, diff: '', binary: true, status: file.status };
  const cut = text.length > MAX_DIFF;
  return { ok: true, diff: cut ? text.slice(0, MAX_DIFF) : text, truncated: cut, binary: false, status: file.status };
}

// Puts the files of one turn back as they were before it. A file is only touched if it still matches how that turn left it;
// one edited since (by the user, or a later turn) is skipped, so nothing made afterwards is lost. The index is never changed.
export async function undoTurn(dir, before, after, files) {
  if (!TREE_RE.test(before) || !TREE_RE.test(after) || !Array.isArray(files) || !files.length) return { ok: false, status: 400, error: 'Nothing to undo.' };
  const now = await snapshotTree(dir);
  if (!now) return { ok: false, status: 422, error: 'git could not read this project.' };
  const root = fs.realpathSync((await git(dir, ['rev-parse', '--show-toplevel'])).trim());
  const blob = async (tree, file) => (await git(dir, ['rev-parse', '--verify', '-q', `${tree}:${file}`], { allowCodes: [0, 1, 128] }).catch(() => '')).trim();
  const reverted = [], skipped = [];
  for (const file of files) {
    const full = path.resolve(root, file.path);
    if (full === root || !full.startsWith(root + path.sep)) { skipped.push({ path: file.path, reason: 'It is outside the project.' }); continue; }
    if (await blob(now, file.path) !== await blob(after, file.path)) { skipped.push({ path: file.path, reason: 'It has changed since, so it was left alone.' }); continue; }
    try {
      if (await blob(before, file.path)) await git(dir, ['restore', `--source=${before}`, '--worktree', '--', `:(top,literal)${file.path}`]);
      else fs.rmSync(full, { force: true }); // the file did not exist before this turn
      if (file.from && !fs.existsSync(path.resolve(root, file.from)) && await blob(before, file.from)) await git(dir, ['restore', `--source=${before}`, '--worktree', '--', `:(top,literal)${file.from}`]);
      reverted.push(file.path);
    } catch (error) { skipped.push({ path: file.path, reason: error.message }); }
  }
  return { ok: true, reverted, skipped };
}
