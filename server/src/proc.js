// Process helpers: spawn a command in its own process group so the whole tree can be killed.
import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// "node test/fake-claude.mjs" -> ['node', ['test/fake-claude.mjs']]. An existing path (even with spaces) is kept whole;
// a bare name is looked up on PATH and in the folders where Claude Code's installers put it.
export function splitCommand(cmd) {
  if (existsSync(cmd)) return [cmd, []];
  if (!/\s/.test(cmd)) return [findBin(cmd), []];
  const [head, ...rest] = cmd.trim().split(/\s+/);
  return [head, rest];
}

const runs = (file) => { try { accessSync(file, constants.X_OK); return statSync(file).isFile(); } catch { return false; } };

export function findBin(name) {
  if (!/^[\w.-]+$/.test(name)) return name;
  if ((process.env.PATH || '').split(path.delimiter).some((dir) => dir && runs(path.join(dir, name)))) return name;
  const dirs = [path.join(os.homedir(), '.local', 'bin'), path.join(os.homedir(), '.claude', 'local'), path.dirname(process.execPath)];
  return dirs.map((dir) => path.join(dir, name)).find(runs) || name;
}

export function spawnTree(command, args, options = {}) {
  return spawn(command, args, { ...options, detached: true });
}

export function killTree(child, signal = 'SIGTERM') {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  try { process.kill(-child.pid, signal); } catch { try { child.kill(signal); } catch { /* already gone */ } }
}

// Calls onLine for every complete line of a stream (newline-delimited JSON arrives in arbitrary chunks).
export function onLines(stream, onLine) {
  stream.setEncoding('utf8');
  let buffer = '';
  stream.on('data', (chunk) => {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) { onLine(buffer.slice(0, index)); buffer = buffer.slice(index + 1); }
  });
  stream.on('end', () => { if (buffer) onLine(buffer); buffer = ''; });
}
