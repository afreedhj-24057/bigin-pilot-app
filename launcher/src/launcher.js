// The launcher's logic. Chrome starts the host once per message (see bin/launcher.js); everything it can do
// is listed in `handle`. Nothing here takes a project path from the extension except through the allowlist:
// folders that Bigin Studio lists (projects.json) or that Pilot started before (recent.json).
import { spawn, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createUpdater, DEFAULT_FEED } from './updater.js';

export const VERSION = '1.0.0';
const HERE = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT = path.resolve(HERE, '..', '..');
const DEFAULT_SERVER_BIN = path.resolve(HERE, '..', '..', 'server', 'bin', 'copilot.js');
const LOOPBACK = /^http:\/\/127\.0\.0\.1:\d+$/;
const START_WAIT_MS = 8000;
const LOCK_STALE_MS = 15000;
const MAX_RECENT = 20;
const LOG_TAIL = 4000;

const fail = (code, message) => Object.assign(new Error(message), { code });
const readJson = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Same hash as Bigin Studio's project id and the server's project key, so all three agree.
export const projectKey = (canonicalDir) => createHash('sha256').update(canonicalDir).digest('hex').slice(0, 16);

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code === 'EPERM'; }
}

// Chrome gives native hosts a minimal PATH, so look where Claude Code's installers put it as well.
export function findClaude(env = process.env, home = os.homedir()) {
  const dirs = [...(env.PATH || '').split(path.delimiter), path.join(home, '.local', 'bin'), path.join(home, '.claude', 'local'), '/opt/homebrew/bin', '/usr/local/bin'];
  for (const dir of dirs) {
    if (!dir) continue;
    const file = path.join(dir, 'claude');
    try { fs.accessSync(file, fs.constants.X_OK); if (fs.statSync(file).isFile()) return file; } catch { /* next */ }
  }
  return null;
}

function runCommand(file, args, timeoutMs = 8000) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, env: { ...process.env, PATH: `${process.env.PATH || ''}:${path.dirname(process.execPath)}` } }, (error, stdout) => resolve({ ok: !error, stdout: String(stdout || '') }));
  });
}

async function httpJson(url, { method = 'GET', token, body } = {}) {
  const response = await fetch(url, {
    method,
    headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { 'content-type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(5000)
  });
  return { status: response.status, body: await response.json().catch(() => ({})) };
}

export function createLauncher({
  extensionId = '',
  copilotDir = process.env.BIGIN_COPILOT_DIR ? path.resolve(process.env.BIGIN_COPILOT_DIR) : path.join(os.homedir(), '.bigin-copilot'),
  studioDir = process.env.BIGIN_STUDIO_DIR ? path.resolve(process.env.BIGIN_STUDIO_DIR) : path.join(os.homedir(), '.bigin-studio'),
  serverBin = process.env.BIGIN_COPILOT_SERVER || DEFAULT_SERVER_BIN,
  installRoot = DEFAULT_ROOT,
  updateFeed = '',
  fetchFeed,
  downloadUpdate,
  nodeBin = process.execPath,
  extraServerArgs = [],
  spawnProcess = spawn,
  fetchJson = httpJson,
  isAlive = pidAlive,
  killProcess = (pid, signal) => process.kill(pid, signal),
  platform = process.platform,
  studioWaitMs = 30000,
  run = runCommand,
  locateClaude = findClaude,
  wait = sleep
} = {}) {
  const serversDir = path.join(copilotDir, 'servers');
  const logsDir = path.join(copilotDir, 'logs');
  const recentFile = path.join(copilotDir, 'recent.json');

  // ---- Bigin Studio ---------------------------------------------------------------------------

  // The running Studio's API, or null. runtime.json is only trusted while its pid is alive and its URL is loopback.
  function studio() {
    const runtime = readJson(path.join(studioDir, 'runtime.json'));
    if (!runtime || !isAlive(runtime.pid) || typeof runtime.token !== 'string' || !LOOPBACK.test(String(runtime.baseUrl))) return null;
    return { baseUrl: runtime.baseUrl, token: runtime.token };
  }

  async function studioProjects() {
    const api = studio();
    if (!api) return null;
    try {
      const { status, body } = await fetchJson(`${api.baseUrl}/api/v1/projects`, { token: api.token });
      return status === 200 && Array.isArray(body.projects) ? body.projects : null;
    } catch { return null; }
  }

  // ---- allowlist --------------------------------------------------------------------------------

  const canonical = (dir) => { try { return fs.realpathSync.native(dir); } catch { return null; } };

  // canonical dir -> { name, sources }
  function allowed() {
    const map = new Map();
    const add = (dir, name, source) => {
      const real = typeof dir === 'string' ? canonical(dir) : null;
      if (!real) return;
      const entry = map.get(real) || { name: name || path.basename(real), sources: [] };
      if (!entry.sources.includes(source)) entry.sources.push(source);
      map.set(real, entry);
    };
    for (const project of readJson(path.join(studioDir, 'projects.json'))?.projects || []) add(project?.path, project?.name, 'studio');
    for (const dir of readJson(recentFile)?.dirs || []) add(dir, null, 'copilot');
    return map;
  }

  function resolveAllowed(dir) {
    const real = typeof dir === 'string' && dir ? canonical(dir) : null;
    if (!real || !allowed().has(real)) throw fail('NOT_ALLOWED', 'That folder is not one of your Bigin Studio projects.');
    return real;
  }

  function remember(real) {
    const dirs = [real, ...(readJson(recentFile)?.dirs || []).filter((dir) => dir !== real)].slice(0, MAX_RECENT);
    fs.mkdirSync(copilotDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(recentFile, `${JSON.stringify({ version: 1, dirs }, null, 2)}\n`, { mode: 0o600 });
  }

  // Chrome starts the launcher with a minimal PATH. Claude Code (and the MCP servers it starts, which run through
  // npx) inherit the server's PATH, so give it the places node and the usual tools live.
  const serverPath = () => [...new Set([path.dirname(nodeBin), path.join(os.homedir(), '.local', 'bin'), '/opt/homebrew/bin', '/usr/local/bin', ...(process.env.PATH || '').split(path.delimiter)].filter(Boolean))].join(path.delimiter);

  // ---- Pilot servers ---------------------------------------------------------------------------

  const serverFile = (key) => path.join(serversDir, `${key}.json`);
  function runningServer(key) {
    const info = readJson(serverFile(key));
    return info && isAlive(info.pid) && Number.isInteger(info.port) ? info : null;
  }

  async function waitForServer(key, child) {
    const end = Date.now() + START_WAIT_MS;
    while (Date.now() < end) {
      const info = runningServer(key);
      if (info) return info;
      if (child && child.exitCode !== null && child.exitCode !== undefined) return null;
      await wait(100);
    }
    return null;
  }

  // One launcher process runs per Chrome message, so two may race for the same project: a lock file decides.
  async function withLock(key, fn) {
    fs.mkdirSync(serversDir, { recursive: true, mode: 0o700 });
    const lock = path.join(serversDir, `${key}.lock`);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        fs.closeSync(fs.openSync(lock, 'wx'));
        try { return await fn(); } finally { fs.rmSync(lock, { force: true }); }
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        let stale = false;
        try { stale = Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS; } catch { stale = true; }
        if (stale) { fs.rmSync(lock, { force: true }); continue; }
        const other = await waitForServer(key, null);
        if (other) return { ok: true, port: other.port, alreadyRunning: true };
        throw fail('START_BUSY', 'Another start for this project is in progress. Try again.');
      }
    }
    throw fail('START_BUSY', 'Another start for this project is in progress. Try again.');
  }

  function tail(key) {
    try { return fs.readFileSync(path.join(logsDir, `${key}.log`), 'utf8').slice(-LOG_TAIL); } catch { return ''; }
  }

  // ---- messages ------------------------------------------------------------------------------------

  // ---- updates ----------------------------------------------------------------------------------
  // The feed comes from this machine's own config (config.json `updateFeed`, or BIGIN_PILOT_UPDATE_FEED), never from the extension.
  const feedUrl = () => {
    const url = updateFeed || process.env.BIGIN_PILOT_UPDATE_FEED || readJson(path.join(copilotDir, 'config.json'))?.updateFeed || DEFAULT_FEED;
    if (!/^https:\/\//.test(url)) throw fail('BAD_FEED', 'The update feed must be an https address.');
    return url;
  };
  const updater = () => createUpdater({
    root: installRoot, feedUrl: feedUrl(), run,
    ...(fetchFeed ? { fetchFeed } : {}), ...(downloadUpdate ? { download: downloadUpdate } : {}),
    stopServers: async () => {
      for (const file of fs.existsSync(serversDir) ? fs.readdirSync(serversDir) : []) {
        if (!file.endsWith('.json')) continue;
        const info = readJson(path.join(serversDir, file));
        try { if (info?.dir) await handlers.stop({ dir: info.dir }); } catch { /* not ours, or gone: leave it */ }
      }
    }
  });

  const handlers = {
    async hello() { return { version: VERSION, node: process.version }; },

    async suggest() {
      const live = await studioProjects();
      const liveByPath = new Map((live || []).map((project) => [canonical(project.path) || project.path, project]));
      const projects = [...allowed()].map(([real, entry]) => {
        const key = projectKey(real);
        const info = liveByPath.get(real);
        const server = runningServer(key);
        return {
          key, name: entry.name, path: real, sources: entry.sources,
          open: Boolean(info?.open), branch: info?.current_branch || '',
          liveServerRunning: Boolean(info?.live_server_running), livePort: info?.live_server_port ?? null,
          // 'starting' | 'running' | 'error' | 'stopped' | '' (Studio does not say): lets the panel tell a crash from a slow start.
          liveServerStatus: String((Array.isArray(info?.services) ? info.services.find((s) => s?.name === 'Lyte Server') : null)?.status || '').slice(0, 20),
          liveHosts: Array.isArray(info?.live_server_hosts) ? info.live_server_hosts.filter((host) => typeof host === 'string').slice(0, 8) : [],
          copilot: { running: Boolean(server), port: server?.port ?? null }
        };
      });
      return { studio: { running: Boolean(studio()) }, projects };
    },

    async start({ dir }) {
      const real = resolveAllowed(dir);
      const key = projectKey(real);
      const existing = runningServer(key);
      if (existing) { remember(real); return { port: existing.port, alreadyRunning: true }; }
      return withLock(key, async () => {
        const again = runningServer(key);
        if (again) return { ok: true, port: again.port, alreadyRunning: true };
        fs.mkdirSync(logsDir, { recursive: true, mode: 0o700 });
        const log = fs.openSync(path.join(logsDir, `${key}.log`), 'a', 0o600);
        const args = [serverBin, real, ...(extensionId ? ['--extension-id', extensionId] : []), ...extraServerArgs];
        const child = spawnProcess(nodeBin, args, { detached: true, stdio: ['ignore', log, log], env: { ...process.env, PATH: serverPath(), BIGIN_COPILOT_DIR: copilotDir } });
        child.unref?.();
        fs.closeSync(log);
        const info = await waitForServer(key, child);
        if (!info) throw fail('START_FAILED', `The Pilot server did not start. ${tail(key).trim().split('\n').slice(-2).join(' ').slice(0, 300)}`.trim());
        remember(real);
        return { ok: true, port: info.port, alreadyRunning: false };
      });
    },

    // Stops this project's Pilot server. The recorded pid is only signalled when that process really is the
    // Pilot server for this folder (a reused pid is never touched).
    async stop({ dir }) {
      const real = resolveAllowed(dir);
      const key = projectKey(real);
      const info = runningServer(key);
      if (!info) return { stopped: false };
      const command = (await run('ps', ['-p', String(info.pid), '-o', 'command='])).stdout;
      if (!command.includes(path.basename(serverBin)) || !command.includes(real)) throw fail('NOT_OURS', 'The recorded process is not this project\'s Pilot server.');
      killProcess(info.pid, 'SIGTERM');
      for (let i = 0; i < 20 && isAlive(info.pid); i += 1) await wait(150);
      if (isAlive(info.pid)) killProcess(info.pid, 'SIGKILL');
      try { fs.rmSync(serverFile(key), { force: true }); } catch { /* already gone */ }
      return { stopped: true };
    },

    async log({ dir }) {
      return { log: tail(projectKey(resolveAllowed(dir))) };
    },

    // The only write the extension can cause on Bigin Studio: start a project's services. The project id comes
    // from Studio's own list, matched by folder, never from the request.
    async 'studio-start'({ dir, service = 'lyte-server' }) {
      if (service !== 'lyte-server' && service !== 'dev-script') throw fail('BAD_REQUEST', 'Unknown service type.');
      const real = resolveAllowed(dir);
      const api = studio();
      if (!api) throw fail('STUDIO_NOT_RUNNING', 'Bigin Studio is not running. Open it first.');
      const projects = await studioProjects();
      const project = (projects || []).find((item) => (canonical(item.path) || item.path) === real);
      if (!project) throw fail('NOT_IN_STUDIO', 'Bigin Studio does not list this project.');
      const { status, body } = await fetchJson(`${api.baseUrl}/api/v1/projects/${encodeURIComponent(project.id)}/actions/processes`, { method: 'POST', token: api.token, body: { type: service, action: 'start' } });
      if (status === 200 && body.ok) return { status: body.status, port: body.port ?? null };
      throw fail(String(body?.error?.code || 'STUDIO_ERROR').replace(/[^A-Z_]/g, '') || 'STUDIO_ERROR', String(body?.error?.message || 'Bigin Studio refused.').slice(0, 200));
    },

    // Opens the Bigin Studio app (by its bundle id; nothing from the request is used) and waits for its API.
    async 'studio-launch'() {
      if (studio()) return { alreadyRunning: true };
      if (platform !== 'darwin') throw fail('UNSUPPORTED', 'Opening Bigin Studio from here is only supported on macOS.');
      // A development build can be chosen once with `install-host --studio-app <path>`; the path comes from that
      // local config only, never from the extension. Without it the installed app is opened by its bundle id.
      const configured = readJson(path.join(copilotDir, 'config.json'))?.studioApp;
      let appPath = null;
      if (typeof configured === 'string' && configured.endsWith('.app') && path.isAbsolute(configured)) {
        try { if (fs.statSync(configured).isDirectory()) appPath = configured; } catch { /* missing: fall back */ }
      }
      const opened = await run('open', appPath ? [appPath] : ['-b', 'com.bigin.studio']);
      if (!opened.ok) throw fail('STUDIO_NOT_INSTALLED', 'Bigin Studio could not be opened. Is it installed in Applications?');
      for (const end = Date.now() + studioWaitMs; Date.now() < end;) {
        if (studio()) return { alreadyRunning: false };
        await wait(500);
      }
      throw fail('STUDIO_NOT_READY', 'Bigin Studio was opened, but its API is not up yet. Wait a moment and refresh.');
    },

    // Brings a project's tab up in Bigin Studio (Studio opens it; nothing is started).
    async 'studio-open'({ dir }) {
      const real = resolveAllowed(dir);
      const api = studio();
      if (!api) throw fail('STUDIO_NOT_RUNNING', 'Bigin Studio is not running. Open it first.');
      const projects = await studioProjects();
      const project = (projects || []).find((item) => (canonical(item.path) || item.path) === real);
      if (!project) throw fail('NOT_IN_STUDIO', 'Bigin Studio does not list this project.');
      const { status, body } = await fetchJson(`${api.baseUrl}/api/v1/projects/${encodeURIComponent(project.id)}/actions/open`, { method: 'POST', token: api.token, body: { action: 'open' } });
      if (status === 200 && body.ok) return { opened: true };
      throw fail(String(body?.error?.code || 'STUDIO_ERROR').replace(/[^A-Z_]/g, '') || 'STUDIO_ERROR', String(body?.error?.message || 'Bigin Studio refused.').slice(0, 200));
    },

    // Stops a service Bigin Studio runs for the project (the server or dev script); Studio only stops its own.
    async 'studio-stop'({ dir, service = 'lyte-server' }) {
      if (service !== 'lyte-server' && service !== 'dev-script') throw fail('BAD_REQUEST', 'Unknown service type.');
      const real = resolveAllowed(dir);
      const api = studio();
      if (!api) throw fail('STUDIO_NOT_RUNNING', 'Bigin Studio is not running. Open it first.');
      const projects = await studioProjects();
      const project = (projects || []).find((item) => (canonical(item.path) || item.path) === real);
      if (!project) throw fail('NOT_IN_STUDIO', 'Bigin Studio does not list this project.');
      const { status, body } = await fetchJson(`${api.baseUrl}/api/v1/projects/${encodeURIComponent(project.id)}/actions/processes`, { method: 'POST', token: api.token, body: { type: service, action: 'stop' } });
      if (status === 200 && body.ok) return { status: body.status };
      throw fail(String(body?.error?.code || 'STUDIO_ERROR').replace(/[^A-Z_]/g, '') || 'STUDIO_ERROR', String(body?.error?.message || 'Bigin Studio refused.').slice(0, 200));
    },

    async 'update-check'() { return updater().check(); },
    async 'update-apply'() { return updater().apply(); },

    async assistants() {
      const claude = locateClaude();
      if (!claude) return { claude: { installed: false, signedIn: false, version: '' } };
      const version = (await run(claude, ['--version'])).stdout.trim().split('\n')[0];
      const auth = await run(claude, ['auth', 'status']);
      let signedIn = false;
      try { signedIn = JSON.parse(auth.stdout).loggedIn === true; } catch { /* unknown: treated as not signed in */ }
      return { claude: { installed: true, signedIn, version } };
    }
  };

  async function handle(message) {
    const type = message?.type;
    if (typeof type !== 'string' || !Object.hasOwn(handlers, type)) return { ok: false, error: { code: 'UNKNOWN_MESSAGE', message: 'Unknown message.' } };
    try { return { ok: true, ...(await handlers[type](message)) }; } catch (error) {
      const code = /^[A-Z_]+$/.test(error?.code || '') ? error.code : 'LAUNCHER_ERROR';
      return { ok: false, error: { code, message: code === 'LAUNCHER_ERROR' ? 'The launcher failed.' : String(error.message).slice(0, 400) } };
    }
  }

  return { handle };
}
