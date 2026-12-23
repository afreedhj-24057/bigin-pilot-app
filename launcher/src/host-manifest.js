// Writes (or removes) the Chrome native messaging host manifest and the small wrapper script it points at.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const HOST_NAME = 'com.bigin.copilot';
const HERE = path.dirname(fileURLToPath(import.meta.url));

export const browserDirs = (home = os.homedir()) => ({
  chrome: path.join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'NativeMessagingHosts'),
  chromium: path.join(home, 'Library', 'Application Support', 'Chromium', 'NativeMessagingHosts'),
  edge: path.join(home, 'Library', 'Application Support', 'Microsoft Edge', 'NativeMessagingHosts'),
  brave: path.join(home, 'Library', 'Application Support', 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts')
});

// The wrapper is what Chrome runs: it pins the node that installed it, because Chrome's PATH is minimal.
export function install({ extensionId, copilotDir, nodeBin = process.execPath, launcherJs = path.resolve(HERE, '..', 'bin', 'launcher.js'), destDirs }) {
  if (!/^[a-p]{32}$/.test(extensionId || '')) throw new Error('A valid extension id is required.');
  fs.mkdirSync(copilotDir, { recursive: true, mode: 0o700 });
  const wrapper = path.join(copilotDir, 'launcher.sh');
  const quote = (value) => `'${String(value).replace(/'/g, `'\\''`)}'`;
  fs.writeFileSync(wrapper, `#!/bin/sh\nexec ${quote(nodeBin)} ${quote(launcherJs)} "$@"\n`, { mode: 0o755 });
  fs.chmodSync(wrapper, 0o755);
  const manifest = { name: HOST_NAME, description: 'Bigin Pilot launcher', path: wrapper, type: 'stdio', allowed_origins: [`chrome-extension://${extensionId}/`] };
  const written = [];
  for (const dir of destDirs) {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${HOST_NAME}.json`);
    fs.writeFileSync(file, `${JSON.stringify(manifest, null, 2)}\n`);
    written.push(file);
  }
  return { wrapper, written };
}

export function uninstall({ copilotDir, destDirs }) {
  const removed = [];
  for (const dir of destDirs) {
    const file = path.join(dir, `${HOST_NAME}.json`);
    if (fs.existsSync(file)) { fs.rmSync(file); removed.push(file); }
  }
  fs.rmSync(path.join(copilotDir, 'launcher.sh'), { force: true });
  return { removed };
}
