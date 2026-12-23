import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { createLauncher, projectKey, pidAlive } from '../src/launcher.js';
import { encode, readOne } from '../src/framing.js';
import { install, uninstall, HOST_NAME } from '../src/host-manifest.js';

const FAKE_CLAUDE = fileURLToPath(new URL('../../server/test/fake-claude.mjs', import.meta.url));
const EXT = 'a'.repeat(32);

function env(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'launcher-')));
  const copilotDir = path.join(root, 'copilot');
  const studioDir = path.join(root, 'studio');
  fs.mkdirSync(studioDir, { recursive: true });
  const project = (name) => { const dir = path.join(root, name); fs.mkdirSync(path.join(dir, 'webapps', 'BiginClient'), { recursive: true }); return dir; };
  const alpha = project('alpha');
  const beta = project('beta');
  fs.writeFileSync(path.join(studioDir, 'projects.json'), JSON.stringify({ version: 1, projects: [{ id: 'x', name: 'Alpha', path: alpha }] }));
  const started = [];
  t.after(() => {
    for (const file of fs.existsSync(path.join(copilotDir, 'servers')) ? fs.readdirSync(path.join(copilotDir, 'servers')) : []) {
      if (!file.endsWith('.json')) continue;
      try { process.kill(JSON.parse(fs.readFileSync(path.join(copilotDir, 'servers', file), 'utf8')).pid, 'SIGTERM'); } catch { /* gone */ }
    }
    for (const pid of started) { try { process.kill(pid, 'SIGTERM'); } catch { /* gone */ } }
    fs.rmSync(root, { recursive: true, force: true });
  });
  const make = (overrides = {}) => createLauncher({ extensionId: EXT, copilotDir, studioDir, extraServerArgs: ['--claude-bin', FAKE_CLAUDE, '--port', '0'], ...overrides });
  return { root, copilotDir, studioDir, alpha, beta, make, started };
}

test('framing round-trips a message and rejects bad frames', async () => {
  const stream = new PassThrough();
  const pending = readOne(stream);
  const frame = encode({ type: 'hello', text: 'héllo' });
  stream.write(frame.subarray(0, 3)); stream.write(frame.subarray(3));
  assert.deepEqual(await pending, { type: 'hello', text: 'héllo' });
  const bad = new PassThrough();
  const rejected = assert.rejects(readOne(bad), /length/);
  bad.write(Buffer.from([0xff, 0xff, 0xff, 0x7f]));
  await rejected;
  const short = new PassThrough();
  const ended = assert.rejects(readOne(short), /ended/);
  short.end(Buffer.from([5, 0, 0, 0, 1]));
  await ended;
});

test('hello, unknown messages', async (t) => {
  const { make } = env(t);
  const launcher = make();
  const hello = await launcher.handle({ type: 'hello' });
  assert.equal(hello.ok, true);
  assert.match(hello.node, /^v\d+/);
  assert.equal((await launcher.handle({ type: 'rm -rf' })).error.code, 'UNKNOWN_MESSAGE');
  assert.equal((await launcher.handle({ type: 'constructor' })).error.code, 'UNKNOWN_MESSAGE');
  assert.equal((await launcher.handle(null)).ok, false);
});

test('start refuses folders that are not in the allowlist', async (t) => {
  const { make, beta, root } = env(t);
  const launcher = make();
  for (const dir of [beta, '/', os.homedir(), path.join(root, 'alpha', '..', 'beta'), undefined, 42]) {
    const reply = await launcher.handle({ type: 'start', dir });
    assert.deepEqual([reply.ok, reply.error.code], [false, 'NOT_ALLOWED'], String(dir));
  }
  assert.equal((await launcher.handle({ type: 'log', dir: beta })).error.code, 'NOT_ALLOWED');
  assert.equal((await launcher.handle({ type: 'studio-start', dir: beta })).error.code, 'NOT_ALLOWED');
});

test('start launches a real server once, reports its port, and a second start reuses it', async (t) => {
  const { make, alpha, copilotDir } = env(t);
  const launcher = make();
  const first = await launcher.handle({ type: 'start', dir: alpha });
  assert.equal(first.ok, true, JSON.stringify(first));
  assert.ok(first.port > 0);
  assert.equal(first.alreadyRunning, false);
  const second = await launcher.handle({ type: 'start', dir: alpha });
  assert.deepEqual([second.ok, second.port, second.alreadyRunning], [true, first.port, true]);
  // The server answers on that port (token needed), and its key matches the launcher's.
  assert.equal((await fetch(`http://127.0.0.1:${first.port}/api/ping`)).status, 401);
  assert.ok(fs.existsSync(path.join(copilotDir, 'servers', `${projectKey(alpha)}.json`)));
  assert.equal(JSON.parse(fs.readFileSync(path.join(copilotDir, 'recent.json'), 'utf8')).dirs[0], alpha);
  assert.match((await launcher.handle({ type: 'log', dir: alpha })).log, /Bigin Pilot server/);
});

test('two launchers racing to start the same project end up with one server', async (t) => {
  const { make, alpha } = env(t);
  const [a, b] = await Promise.all([make().handle({ type: 'start', dir: alpha }), make().handle({ type: 'start', dir: alpha })]);
  assert.equal(a.ok && b.ok, true, JSON.stringify([a, b]));
  assert.equal(a.port, b.port);
});

test('a project started before stays allowed through recent.json', async (t) => {
  const { make, beta, copilotDir } = env(t);
  fs.mkdirSync(copilotDir, { recursive: true });
  fs.writeFileSync(path.join(copilotDir, 'recent.json'), JSON.stringify({ version: 1, dirs: [beta] }));
  const reply = await make().handle({ type: 'start', dir: beta });
  assert.equal(reply.ok, true, JSON.stringify(reply));
});

test('a server that cannot start reports the log, not a hang', async (t) => {
  const { make, alpha } = env(t);
  const reply = await make({ extraServerArgs: ['--mode', 'nonsense'] }).handle({ type: 'start', dir: alpha });
  assert.deepEqual([reply.ok, reply.error.code], [false, 'START_FAILED']);
  assert.match(reply.error.message, /Unknown mode/);
});

test('suggest lists allowed projects, enriched from a live Studio and with Pilot status', async (t) => {
  const { make, alpha, beta, copilotDir, studioDir } = env(t);
  fs.mkdirSync(copilotDir, { recursive: true });
  fs.writeFileSync(path.join(copilotDir, 'recent.json'), JSON.stringify({ version: 1, dirs: [beta] }));
  // Studio not running: no runtime.json
  let reply = await make().handle({ type: 'suggest' });
  assert.equal(reply.studio.running, false);
  assert.deepEqual(reply.projects.map((p) => [p.name, p.sources.join('+'), p.open]), [['Alpha', 'studio', false], ['beta', 'copilot', false]]);
  // Stale runtime.json (dead pid) is ignored.
  fs.writeFileSync(path.join(studioDir, 'runtime.json'), JSON.stringify({ pid: 2147483646, baseUrl: 'http://127.0.0.1:1', token: 't' }));
  assert.equal((await make().handle({ type: 'suggest' })).studio.running, false);
  // Live Studio.
  fs.writeFileSync(path.join(studioDir, 'runtime.json'), JSON.stringify({ pid: process.pid, baseUrl: 'http://127.0.0.1:9', token: 'secret' }));
  const calls = [];
  const fetchJson = async (url, options) => { calls.push([url, options.token]); return { status: 200, body: { projects: [{ id: 'x', path: alpha, open: true, current_branch: 'main', live_server_running: true, live_server_port: 3001, live_server_hosts: ['127.0.0.1:3001', 'localhost:3001'] }] } }; };
  reply = await make({ fetchJson }).handle({ type: 'suggest' });
  assert.equal(reply.studio.running, true);
  assert.deepEqual(calls[0], ['http://127.0.0.1:9/api/v1/projects', 'secret']);
  const a = reply.projects.find((p) => p.name === 'Alpha');
  assert.deepEqual([a.open, a.branch, a.liveServerRunning, a.livePort], [true, 'main', true, 3001]);
  assert.deepEqual(a.liveHosts, ['127.0.0.1:3001', 'localhost:3001']);
  assert.equal(JSON.stringify(reply).includes('secret'), false);
  assert.equal(a.liveServerStatus, '');
  // A crashed Lyte server: Studio drops the port and reports the service as errored.
  const crashed = async () => ({ status: 200, body: { projects: [{ id: 'x', path: alpha, open: true, live_server_running: false, live_server_port: null, services: [{ name: 'Lyte Server', status: 'error', port: 3001, available: false }] }] } });
  const c = (await make({ fetchJson: crashed }).handle({ type: 'suggest' })).projects.find((p) => p.name === 'Alpha');
  assert.deepEqual([c.liveServerRunning, c.livePort, c.liveServerStatus], [false, null, 'error']);
});

test('a runtime.json with a non-loopback URL is never contacted', async (t) => {
  const { make, studioDir } = env(t);
  fs.writeFileSync(path.join(studioDir, 'runtime.json'), JSON.stringify({ pid: process.pid, baseUrl: 'http://evil.example:80', token: 'secret' }));
  let called = false;
  const reply = await make({ fetchJson: async () => { called = true; return { status: 200, body: {} }; } }).handle({ type: 'suggest' });
  assert.equal(reply.studio.running, false);
  assert.equal(called, false);
});

test('studio-start finds the project id in Studio\'s own list and only sends a start', async (t) => {
  const { make, alpha, studioDir } = env(t);
  fs.writeFileSync(path.join(studioDir, 'runtime.json'), JSON.stringify({ pid: process.pid, baseUrl: 'http://127.0.0.1:9', token: 'tok' }));
  const posts = [];
  const fetchJson = async (url, options = {}) => {
    if (options.method === 'POST') { posts.push([url, options.body]); return { status: 200, body: { ok: true, status: 'starting', port: 3001 } }; }
    return { status: 200, body: { projects: [{ id: 'abc123def4567890', path: alpha }] } };
  };
  const reply = await make({ fetchJson }).handle({ type: 'studio-start', dir: alpha });
  assert.deepEqual([reply.ok, reply.status, reply.port], [true, 'starting', 3001]);
  assert.deepEqual(posts, [['http://127.0.0.1:9/api/v1/projects/abc123def4567890/actions/processes', { type: 'lyte-server', action: 'start' }]]);
  // Only starting is possible: anything but the two known services is refused before Studio is contacted.
  for (const service of ['stop', 'restart', 'terminal']) assert.equal((await make({ fetchJson }).handle({ type: 'studio-start', dir: alpha, service })).error.code, 'BAD_REQUEST');
  assert.equal(posts.length, 1);
});

test('studio-start passes through Studio errors with fixed codes, and needs Studio running', async (t) => {
  const { make, alpha, studioDir } = env(t);
  assert.equal((await make().handle({ type: 'studio-start', dir: alpha })).error.code, 'STUDIO_NOT_RUNNING');
  fs.writeFileSync(path.join(studioDir, 'runtime.json'), JSON.stringify({ pid: process.pid, baseUrl: 'http://127.0.0.1:9', token: 'tok' }));
  const fetchJson = async (url, options = {}) => (options.method === 'POST'
    ? { status: 409, body: { ok: false, error: { code: 'PROJECT_NOT_OPEN', message: 'Open the project in Bigin Studio first.' } } }
    : { status: 200, body: { projects: [{ id: 'abc', path: alpha }] } });
  const reply = await make({ fetchJson }).handle({ type: 'studio-start', dir: alpha });
  assert.deepEqual([reply.ok, reply.error.code], [false, 'PROJECT_NOT_OPEN']);
});

test('studio-open asks Studio to open the tab for an allowed project only', async (t) => {
  const { make, alpha, beta, studioDir } = env(t);
  fs.writeFileSync(path.join(studioDir, 'runtime.json'), JSON.stringify({ pid: process.pid, baseUrl: 'http://127.0.0.1:9', token: 'tok' }));
  const posts = [];
  const fetchJson = async (url, options = {}) => {
    if (options.method === 'POST') { posts.push([url, options.body]); return { status: 200, body: { ok: true, opened: true } }; }
    return { status: 200, body: { projects: [{ id: 'abc123def4567890', path: alpha }] } };
  };
  const reply = await make({ fetchJson }).handle({ type: 'studio-open', dir: alpha });
  assert.deepEqual([reply.ok, reply.opened], [true, true]);
  assert.deepEqual(posts, [['http://127.0.0.1:9/api/v1/projects/abc123def4567890/actions/open', { action: 'open' }]]);
  assert.equal((await make({ fetchJson }).handle({ type: 'studio-open', dir: beta })).error.code, 'NOT_ALLOWED');
  assert.equal(posts.length, 1);
});

test('stop ends the project\'s own Pilot server and nothing else', async (t) => {
  const { make, alpha, copilotDir } = env(t);
  const launcher = make();
  const started = await launcher.handle({ type: 'start', dir: alpha });
  assert.equal(started.ok, true, JSON.stringify(started));
  const file = path.join(copilotDir, 'servers', `${projectKey(fs.realpathSync(alpha))}.json`);
  const pid = JSON.parse(fs.readFileSync(file, 'utf8')).pid;
  const stopped = await launcher.handle({ type: 'stop', dir: alpha });
  assert.deepEqual([stopped.ok, stopped.stopped], [true, true], JSON.stringify(stopped));
  assert.equal(pidAlive(pid), false);
  assert.equal(fs.existsSync(file), false);
  assert.equal((await launcher.handle({ type: 'stop', dir: alpha })).stopped, false); // already stopped
});

test('stop refuses when the recorded process is not this project\'s server', async (t) => {
  const { make, alpha, beta, copilotDir } = env(t);
  fs.mkdirSync(path.join(copilotDir, 'servers'), { recursive: true });
  const key = projectKey(fs.realpathSync(alpha));
  fs.writeFileSync(path.join(copilotDir, 'servers', `${key}.json`), JSON.stringify({ pid: 2147483000, port: 9, dir: alpha }));
  const kills = [];
  const run = async () => ({ stdout: '/usr/bin/some-other-program --serve', stderr: '', code: 0 });
  const reply = await make({ run, isAlive: () => true, killProcess: (...args) => kills.push(args) }).handle({ type: 'stop', dir: alpha });
  assert.deepEqual([reply.ok, reply.error.code], [false, 'NOT_OURS']);
  assert.deepEqual(kills, []);
  assert.equal((await make().handle({ type: 'stop', dir: beta })).error.code, 'NOT_ALLOWED');
});

test('studio-stop sends only a stop for a known service', async (t) => {
  const { make, alpha, studioDir } = env(t);
  fs.writeFileSync(path.join(studioDir, 'runtime.json'), JSON.stringify({ pid: process.pid, baseUrl: 'http://127.0.0.1:9', token: 'tok' }));
  const posts = [];
  const fetchJson = async (url, options = {}) => {
    if (options.method === 'POST') { posts.push([url, options.body]); return { status: 200, body: { ok: true, status: 'stopped' } }; }
    return { status: 200, body: { projects: [{ id: 'abc123def4567890', path: alpha }] } };
  };
  const reply = await make({ fetchJson }).handle({ type: 'studio-stop', dir: alpha });
  assert.deepEqual([reply.ok, reply.status], [true, 'stopped']);
  assert.deepEqual(posts, [['http://127.0.0.1:9/api/v1/projects/abc123def4567890/actions/processes', { type: 'lyte-server', action: 'stop' }]]);
  for (const service of ['restart', 'terminal']) assert.equal((await make({ fetchJson }).handle({ type: 'studio-stop', dir: alpha, service })).error.code, 'BAD_REQUEST');
  assert.equal(posts.length, 1);
});

test('the server gets a PATH that includes node\'s folder, since Chrome starts the launcher with a minimal one', async (t) => {
  const { make, alpha } = env(t);
  let seen;
  const spawnProcess = (...args) => { seen = args[2].env.PATH; return { pid: 1, unref() {}, on() {} }; };
  await make({ nodeBin: '/opt/nodes/v1/bin/node', spawnProcess, wait: async () => {} }).handle({ type: 'start', dir: alpha });
  assert.ok(seen.split(':').includes('/opt/nodes/v1/bin'));
  assert.ok(seen.split(':').includes('/opt/homebrew/bin'));
});

test('studio-launch opens the app by bundle id and waits for its API', async (t) => {
  const { make, studioDir } = env(t);
  const calls = [];
  let polls = 0;
  const run = async (file, args) => { calls.push([file, ...args]); return { ok: true, stdout: '' }; };
  const wait = async () => { if (++polls === 2) fs.writeFileSync(path.join(studioDir, 'runtime.json'), JSON.stringify({ pid: process.pid, baseUrl: 'http://127.0.0.1:9', token: 'tok' })); };
  const reply = await make({ run, wait, platform: 'darwin' }).handle({ type: 'studio-launch', extra: '; rm -rf /' });
  assert.deepEqual([reply.ok, reply.alreadyRunning], [true, false]);
  assert.deepEqual(calls, [['open', '-b', 'com.bigin.studio']]);
  // Already running: nothing is opened.
  assert.equal((await make({ run, platform: 'darwin' }).handle({ type: 'studio-launch' })).alreadyRunning, true);
  assert.equal(calls.length, 1);
});

test('studio-launch opens the configured development build, falling back to the installed app', async (t) => {
  const { make, root, copilotDir } = env(t);
  const dev = path.join(root, 'dist', 'Bigin Studio.app'); fs.mkdirSync(dev, { recursive: true });
  fs.mkdirSync(copilotDir, { recursive: true });
  const calls = [];
  const run = async (file, args) => { calls.push([file, ...args]); return { ok: true, stdout: '' }; };
  const wait = async () => {};
  const tryLaunch = async () => make({ run, wait, platform: 'darwin', studioWaitMs: 0 }).handle({ type: 'studio-launch' });
  fs.writeFileSync(path.join(copilotDir, 'config.json'), JSON.stringify({ studioApp: dev }));
  await tryLaunch();
  assert.deepEqual(calls.pop(), ['open', dev]);
  fs.writeFileSync(path.join(copilotDir, 'config.json'), JSON.stringify({ studioApp: path.join(root, 'missing', 'X.app') }));
  await tryLaunch();
  assert.deepEqual(calls.pop(), ['open', '-b', 'com.bigin.studio']);
  fs.writeFileSync(path.join(copilotDir, 'config.json'), JSON.stringify({ studioApp: '/bin/sh' })); // not an .app
  await tryLaunch();
  assert.deepEqual(calls.pop(), ['open', '-b', 'com.bigin.studio']);
});

test('studio-launch reports not installed, not ready, and other platforms', async (t) => {
  const { make } = env(t);
  const failing = async () => ({ ok: false, stdout: '' });
  assert.equal((await make({ run: failing, platform: 'darwin' }).handle({ type: 'studio-launch' })).error.code, 'STUDIO_NOT_INSTALLED');
  const ok = async () => ({ ok: true, stdout: '' });
  assert.equal((await make({ run: ok, platform: 'darwin', studioWaitMs: 0 }).handle({ type: 'studio-launch' })).error.code, 'STUDIO_NOT_READY');
  assert.equal((await make({ run: ok, platform: 'linux' }).handle({ type: 'studio-launch' })).error.code, 'UNSUPPORTED');
});

test('assistants reports Claude installed and signed in, or missing', async (t) => {
  const { make } = env(t);
  assert.deepEqual((await make({ locateClaude: () => null }).handle({ type: 'assistants' })).claude, { installed: false, signedIn: false, version: '' });
  const run = async (file, args) => (args[0] === '--version' ? { ok: true, stdout: '2.1.351 (Claude Code)\n' } : { ok: true, stdout: JSON.stringify({ loggedIn: true, email: 'private@example.com' }) });
  const reply = await make({ locateClaude: () => '/x/claude', run }).handle({ type: 'assistants' });
  assert.deepEqual(reply.claude, { installed: true, signedIn: true, version: '2.1.351 (Claude Code)' });
  assert.equal(JSON.stringify(reply).includes('private@example.com'), false);
  const out = await make({ locateClaude: () => '/x/claude', run: async () => ({ ok: false, stdout: '' }) }).handle({ type: 'assistants' });
  assert.equal(out.claude.signedIn, false);
});

test('host manifest: wrapper script and allowed_origins are written, and removed again', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hostmf-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dest = path.join(root, 'NativeMessagingHosts');
  const copilotDir = path.join(root, 'copilot');
  const { wrapper, written } = install({ extensionId: EXT, copilotDir, nodeBin: '/usr/bin/node', launcherJs: '/x y/launcher.js', destDirs: [dest] });
  const manifest = JSON.parse(fs.readFileSync(written[0], 'utf8'));
  assert.deepEqual([manifest.name, manifest.type, manifest.path, manifest.allowed_origins], [HOST_NAME, 'stdio', wrapper, [`chrome-extension://${EXT}/`]]);
  assert.equal(fs.statSync(wrapper).mode & 0o777, 0o755);
  assert.match(fs.readFileSync(wrapper, 'utf8'), /exec '\/usr\/bin\/node' '\/x y\/launcher.js' "\$@"/);
  assert.throws(() => install({ extensionId: 'bad', copilotDir, destDirs: [dest] }), /extension id/);
  assert.equal(uninstall({ copilotDir, destDirs: [dest] }).removed.length, 1);
  assert.equal(fs.existsSync(wrapper), false);
});

// ---- updates ----------------------------------------------------------------------------------

import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { compareVersions, parseFeed } from '../src/updater.js';

// An install folder at `version`, and a zip of `newVersion` (extra files go in it as given).
function updateEnv(t, { version = '1.0.0', newVersion = '1.1.0', extra = {} } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'update-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const tree = (dir, ver, mark) => {
    for (const [file, text] of Object.entries({ 'extension/manifest.json': JSON.stringify({ version: ver }), 'server/bin/copilot.js': mark, 'launcher/bin/launcher.js': mark })) {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), text);
    }
  };
  const install = path.join(root, 'install');
  tree(install, version, 'old');
  fs.writeFileSync(path.join(install, 'EXTENSION_ID.txt'), 'keep me');
  const src = path.join(root, 'src');
  tree(src, newVersion, 'new');
  for (const [file, text] of Object.entries(extra)) { fs.mkdirSync(path.dirname(path.join(src, file)), { recursive: true }); fs.writeFileSync(path.join(src, file), text); }
  const zipPath = path.join(root, 'new.zip');
  execFileSync('zip', ['-qr', zipPath, ...fs.readdirSync(src)], { cwd: src });
  const zip = fs.readFileSync(zipPath);
  const feed = (over = {}) => ({ schemaVersion: 1, status: 'published', version: newVersion, releaseDate: '2026-12-23T00:00:00.000Z', releaseNotes: ['Something new.'], minimumSupportedVersion: null,
    asset: { downloadUrl: 'https://example.com/p.zip', size: zip.length, sha256: crypto.createHash('sha256').update(zip).digest('hex') }, ...over });
  const make = (feedDoc, downloaded = zip) => createLauncher({ extensionId: EXT, copilotDir: path.join(root, 'copilot'), installRoot: install, updateFeed: 'https://example.com/feed.json', fetchFeed: async () => feedDoc, downloadUpdate: async () => downloaded });
  return { root, install, feed, make, zip };
}
const installed = (install, file) => fs.readFileSync(path.join(install, file), 'utf8');

test('versions compare numerically and the feed is validated', () => {
  assert.equal(compareVersions('1.9.0', '1.10.0'), -1);
  assert.equal(compareVersions('2.0.0', '1.99.99'), 1);
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0);
  assert.throws(() => compareVersions('1.0', '1.0.0'), /x\.y\.z/);
  const good = { schemaVersion: 1, status: 'published', version: '1.0.1', asset: { downloadUrl: 'https://x/y.zip', sha256: 'a'.repeat(64), size: 10 } };
  assert.equal(parseFeed(good).version, '1.0.1');
  for (const bad of [{ ...good, status: 'draft' }, { ...good, asset: { ...good.asset, downloadUrl: 'http://x/y.zip' } }, { ...good, asset: { ...good.asset, sha256: 'zz' } }, { ...good, version: 'latest' }, null]) assert.throws(() => parseFeed(bad), /not valid/);
});

test('update-check says whether a newer version exists, and whether it is required', async (t) => {
  const e = updateEnv(t);
  const reply = await e.make(e.feed()).handle({ type: 'update-check' });
  assert.deepEqual([reply.ok, reply.current, reply.latest, reply.available, reply.required, reply.releaseNotes], [true, '1.0.0', '1.1.0', true, false, ['Something new.']]);
  assert.equal((await e.make(e.feed({ minimumSupportedVersion: '1.1.0' })).handle({ type: 'update-check' })).required, true);
  const same = await updateEnv(t, { version: '1.1.0' }); // already current
  assert.equal((await same.make(same.feed()).handle({ type: 'update-check' })).available, false);
  assert.equal((await e.make({ nope: true }).handle({ type: 'update-check' })).error.code, 'BAD_FEED');
});

test('update-apply swaps the three folders, keeps the old ones, and leaves other files alone', async (t) => {
  const e = updateEnv(t);
  const reply = await e.make(e.feed()).handle({ type: 'update-apply' });
  assert.deepEqual([reply.ok, reply.from, reply.to], [true, '1.0.0', '1.1.0']);
  assert.equal(installed(e.install, 'server/bin/copilot.js'), 'new');
  assert.equal(JSON.parse(installed(e.install, 'extension/manifest.json')).version, '1.1.0');
  assert.equal(installed(e.install, 'EXTENSION_ID.txt'), 'keep me');
  assert.equal(installed(e.install, '.previous/server/bin/copilot.js'), 'old');
  assert.equal(fs.existsSync(path.join(e.install, '.update-stage')), false);
  assert.equal((await e.make(e.feed()).handle({ type: 'update-apply' })).error.code, 'UP_TO_DATE');
});

test('update-apply refuses a download that does not match the feed, and changes nothing', async (t) => {
  const e = updateEnv(t);
  const tampered = Buffer.concat([e.zip.subarray(0, e.zip.length - 1), Buffer.from([e.zip.at(-1) ^ 1])]);
  assert.equal((await e.make(e.feed(), tampered).handle({ type: 'update-apply' })).error.code, 'BAD_DOWNLOAD');
  assert.equal((await e.make(e.feed(), e.zip.subarray(1)).handle({ type: 'update-apply' })).error.code, 'BAD_DOWNLOAD');
  assert.equal(installed(e.install, 'server/bin/copilot.js'), 'old');
  assert.equal(fs.existsSync(path.join(e.install, '.update-stage')), false);
});

test('update-apply refuses a zip with files outside the three folders, or of another version', async (t) => {
  const stray = updateEnv(t, { extra: { 'evil.sh': 'x' } });
  assert.equal((await stray.make(stray.feed()).handle({ type: 'update-apply' })).error.code, 'BAD_ARCHIVE');
  const wrong = updateEnv(t);
  assert.equal((await wrong.make(wrong.feed({ version: '1.2.0' })).handle({ type: 'update-apply' })).error.code, 'BAD_ARCHIVE');
  for (const e of [stray, wrong]) assert.equal(installed(e.install, 'launcher/bin/launcher.js'), 'old');
});

test('update-apply puts the old version back when a swap fails', async (t) => {
  const e = updateEnv(t);
  fs.rmSync(path.join(e.install, 'launcher'), { recursive: true }); // the third rename will fail
  const reply = await e.make(e.feed()).handle({ type: 'update-apply' });
  assert.equal(reply.error.code, 'SWAP_FAILED');
  assert.equal(installed(e.install, 'server/bin/copilot.js'), 'old');
  assert.equal(JSON.parse(installed(e.install, 'extension/manifest.json')).version, '1.0.0');
});
