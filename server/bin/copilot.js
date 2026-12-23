#!/usr/bin/env node
// copilot-server <projectDir> [--port 4545] [--claude-bin claude] [--model m] [--mode manual|edits|plan|auto]
//                [--extension-id <id>] [--print-token]
// Starts the Bigin Pilot server for one project. Claude works in <projectDir>/webapps/BiginClient.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ClaudeChat, MODES } from '../src/claude.js';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createCopilotServer, projectKey, VERSION, READ_PAGE_TOOLS } from '../src/server.js';

function parse(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--print-token' || arg === '--help') out[arg.slice(2)] = true;
    else if (arg.startsWith('--')) out[arg.slice(2)] = argv[++i];
    else out._.push(arg);
  }
  return out;
}

const args = parse(process.argv.slice(2));
if (args.help || !args._[0]) {
  console.log('Usage: copilot-server <projectDir> [--port 4545] [--claude-bin claude] [--model m] [--mode manual|edits|plan|auto] [--extension-id id] [--print-token]');
  process.exit(args.help ? 0 : 2);
}
if (args.mode === 'ask') args.mode = 'manual'; // the old name
if (args.mode && !(args.mode in MODES)) { console.error(`Unknown mode "${args.mode}". Use manual, edits, plan or auto.`); process.exit(2); }
const port = args.port === undefined ? 4545 : Number(args.port);
if (!Number.isInteger(port) || port < 0 || port > 65535) { console.error('Invalid --port.'); process.exit(2); }

const projectDir = fs.realpathSync(path.resolve(args._[0]));
const cwd = path.join(projectDir, 'webapps', 'BiginClient');
if (!fs.existsSync(cwd)) { console.error(`Not a BiginClient project: ${cwd} does not exist.`); process.exit(2); }

let listeningPort = 0;
const pageToken = randomBytes(24).toString('hex');
const pageMcp = () => ({ command: process.execPath, args: [fileURLToPath(new URL('./page-mcp.js', import.meta.url))], env: { PILOT_URL: `http://127.0.0.1:${listeningPort}`, PILOT_TOKEN: pageToken }, tools: READ_PAGE_TOOLS });
const chat = new ClaudeChat({ mcp: pageMcp, cwd, bin: args['claude-bin'] || process.env.BIGIN_COPILOT_CLAUDE_BIN || 'claude', settings: { model: args.model || '', ...(args.mode ? { mode: args.mode } : {}) } }); // no --mode: the default (Auto)
const app = createCopilotServer({ projectDir, cwd, chat, token: pageToken, extensionId: args['extension-id'] || '' });
const listening = await app.listen({ from: port });
listeningPort = listening;

// The state file lets the launcher find this server. It never holds the token.
const stateDir = process.env.BIGIN_COPILOT_DIR ? path.resolve(process.env.BIGIN_COPILOT_DIR) : path.join(os.homedir(), '.bigin-copilot');
const serverFile = path.join(stateDir, 'servers', `${projectKey(projectDir)}.json`);
fs.mkdirSync(path.dirname(serverFile), { recursive: true, mode: 0o700 });
fs.writeFileSync(serverFile, `${JSON.stringify({ pid: process.pid, port: listening, dir: projectDir, version: VERSION }, null, 2)}\n`, { mode: 0o600 });

console.log(`Bigin Pilot server ${VERSION} for ${projectDir} on http://127.0.0.1:${listening}`);
if (args['print-token']) console.log(`token: ${app.token}`);

let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  try { fs.rmSync(serverFile, { force: true }); } catch { /* gone */ }
  await app.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
