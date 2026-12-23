#!/usr/bin/env node
// node scripts/release.mjs <x.y.z> --note "What changed" [--note "..."] [--required-below x.y.z] [--tag-url <base>]
// Bumps the version everywhere, builds updates/Bigin-Pilot-<version>.zip, and rewrites updates/production.json.
// Then: attach the zip to a GitHub release tagged v<version> (the feed's downloadUrl points there), and only after that
// publish updates/production.json to https://bigin-studio.onslate.in/bigin-pilot/updates/production.json.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const version = args[0];
const values = (name) => args.flatMap((a, i) => (a === `--${name}` ? [args[i + 1]] : []));
const notes = values('note');
const below = values('required-below')[0] ?? null;
const base = values('tag-url')[0] || 'https://github.com/afreedhj-24057/bigin-pilot-app/releases/download';
if (!/^\d+\.\d+\.\d+$/.test(version || '') || !notes.length) { console.error('Usage: release.mjs <x.y.z> --note "..." [--note "..."] [--required-below x.y.z]'); process.exit(2); }

const feedFile = path.join(root, 'updates', 'production.json');
const previous = JSON.parse(fs.readFileSync(feedFile, 'utf8')).version;
const num = (v) => v.split('.').map(Number);
if (num(version).join() <= num(previous).join() && !args.includes('--force')) { console.error(`${version} is not newer than ${previous}.`); process.exit(2); }

const edit = (file, from, to) => {
  const full = path.join(root, file);
  const text = fs.readFileSync(full, 'utf8');
  if (!from.test(text)) throw new Error(`No version found in ${file}`);
  fs.writeFileSync(full, text.replace(from, to));
};
edit('extension/manifest.json', /("version": ")[^"]+/, `$1${version}`);
edit('launcher/package.json', /("version": ")[^"]+/, `$1${version}`);
edit('server/package.json', /("version": ")[^"]+/, `$1${version}`);
edit('launcher/src/launcher.js', /(export const VERSION = ')[^']+/, `$1${version}`);
edit('server/src/server.js', /(export const VERSION = ')[^']+/, `$1${version}`);
edit('README.md', /^# Bigin Pilot \(v[^)]+\)/, `# Bigin Pilot (v${version})`);

const fileName = `Bigin-Pilot-${version}.zip`;
const zipPath = path.join(root, 'updates', fileName);
fs.rmSync(zipPath, { force: true });
execFileSync('zip', ['-qr', zipPath, 'extension', 'server', 'launcher', '-x', '*.DS_Store', '*/node_modules/*'], { cwd: root });
const zip = fs.readFileSync(zipPath);

fs.writeFileSync(feedFile, `${JSON.stringify({
  schemaVersion: 1, channel: 'production', status: 'published', version, tag: `v${version}`,
  releaseDate: new Date().toISOString(), updateType: below ? 'required' : 'optional', minimumSupportedVersion: below,
  releaseNotes: notes,
  asset: { fileName, downloadUrl: `${base}/v${version}/${fileName}`, sha256: crypto.createHash('sha256').update(zip).digest('hex'), size: zip.length }
}, null, 2)}\n`);
console.log(`Built ${path.relative(root, zipPath)} (${zip.length} bytes) and updated updates/production.json for ${version}.`);
