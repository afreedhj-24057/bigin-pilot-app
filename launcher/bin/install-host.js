#!/usr/bin/env node
// install-host [--id <extension id>] [--browser chrome|chromium|edge|brave|all] [--studio-app <path to Bigin Studio.app>|default] [--uninstall]
// Registers the launcher with Chrome so the extension can start Pilot servers.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { browserDirs, install, uninstall } from '../src/host-manifest.js';

const args = process.argv.slice(2);
const flag = (name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const here = path.dirname(fileURLToPath(import.meta.url));
const copilotDir = process.env.BIGIN_COPILOT_DIR ? path.resolve(process.env.BIGIN_COPILOT_DIR) : path.join(os.homedir(), '.bigin-copilot');
const all = browserDirs();
const which = flag('browser') || 'chrome';
const destDirs = which === 'all' ? Object.values(all) : [all[which]].filter(Boolean);
if (!destDirs.length) { console.error('Unknown --browser. Use chrome, chromium, edge, brave or all.'); process.exit(2); }

const studioApp = flag('studio-app');
if (studioApp !== undefined) {
  // Which Bigin Studio the panel's "Open Bigin Studio" button starts (e.g. a development build). `default` = the installed app.
  const file = path.join(copilotDir, 'config.json');
  let config = {}; try { config = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* none yet */ }
  if (studioApp === 'default') delete config.studioApp;
  else {
    const full = path.resolve(studioApp);
    if (!full.endsWith('.app') || !fs.existsSync(full) || !fs.statSync(full).isDirectory()) { console.error(`--studio-app must be an existing .app folder: ${full}`); process.exit(2); }
    config.studioApp = full;
  }
  fs.mkdirSync(copilotDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  console.log(`Bigin Studio app: ${config.studioApp || 'the installed app (default)'}`);
  if (!args.includes('--id') && !args.includes('--browser') && !args.includes('--uninstall')) process.exit(0);
}

if (args.includes('--uninstall')) {
  console.log(JSON.stringify(uninstall({ copilotDir, destDirs }), null, 2));
} else {
  const extensionId = flag('id') || fs.readFileSync(path.resolve(here, '..', '..', 'EXTENSION_ID.txt'), 'utf8').trim();
  console.log(JSON.stringify(install({ extensionId, copilotDir, destDirs }), null, 2));
}
