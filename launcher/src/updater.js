// Self-update for Bigin Pilot. Chrome cannot change an unpacked extension's files, but the launcher (the native host)
// can, so the panel asks the launcher to check and to install.
//
// The feed is updates/production.json (see updates/README.md): version, release notes and the zip's url, size and sha256.
// The launcher fetches the feed and the zip itself; the extension only says "check" or "install", never a url.
//
// install: download -> check size and sha256 -> list the zip and refuse odd paths -> extract into a staging folder next
// to the install -> check the staged copy is the version the feed promised -> swap extension/, server/ and launcher/
// one by one (the old ones are kept in .previous/, and put back if a swap fails). The panel then reloads the extension.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_FEED = 'https://bigin-studio.onslate.in/bigin-pilot/updates/production.json';
export const PARTS = ['extension', 'server', 'launcher'];
const MAX_ZIP = 50 * 1024 * 1024;

const fail = (code, message) => Object.assign(new Error(message), { code });
const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

// -1, 0 or 1. Both must be plain x.y.z.
export function compareVersions(a, b) {
  const pa = SEMVER.exec(String(a)); const pb = SEMVER.exec(String(b));
  if (!pa || !pb) throw fail('BAD_VERSION', 'A version is not in x.y.z form.');
  for (let i = 1; i <= 3; i += 1) if (Number(pa[i]) !== Number(pb[i])) return Number(pa[i]) < Number(pb[i]) ? -1 : 1;
  return 0;
}

export function parseFeed(feed) {
  const asset = feed?.asset;
  const ok = feed && feed.schemaVersion === 1 && feed.status === 'published' && SEMVER.test(String(feed.version))
    && asset && /^https:\/\//.test(String(asset.downloadUrl)) && /^[0-9a-f]{64}$/.test(String(asset.sha256))
    && Number.isInteger(asset.size) && asset.size > 0 && asset.size <= MAX_ZIP;
  if (!ok) throw fail('BAD_FEED', 'The update feed is not valid.');
  const min = feed.minimumSupportedVersion;
  if (min != null && !SEMVER.test(String(min))) throw fail('BAD_FEED', 'The update feed is not valid.');
  return {
    version: feed.version,
    releaseDate: typeof feed.releaseDate === 'string' ? feed.releaseDate : '',
    releaseNotes: Array.isArray(feed.releaseNotes) ? feed.releaseNotes.filter((n) => typeof n === 'string').slice(0, 20).map((n) => n.slice(0, 300)) : [],
    minimumSupportedVersion: min ?? null,
    asset: { downloadUrl: asset.downloadUrl, sha256: asset.sha256, size: asset.size }
  };
}

async function fetchOk(url, timeoutMs) {
  let response;
  try { response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'cache-control': 'no-cache' } }); } catch { throw fail('OFFLINE', 'Could not reach the update server. Check your connection.'); }
  if (!response.ok) throw fail('FEED_UNAVAILABLE', `The update server answered ${response.status}.`);
  return response;
}
const defaultFetchFeed = async (url) => { const r = await fetchOk(url, 10000); try { return await r.json(); } catch { throw fail('BAD_FEED', 'The update feed is not valid.'); } };
async function defaultDownload(url, maxBytes) {
  const r = await fetchOk(url, 120000);
  if (Number(r.headers.get('content-length')) > maxBytes) throw fail('BAD_DOWNLOAD', 'The update is larger than expected.');
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > maxBytes) throw fail('BAD_DOWNLOAD', 'The update is larger than expected.');
  return buf;
}

// root: the folder holding extension/, server/ and launcher/.
export function createUpdater({ root, feedUrl = DEFAULT_FEED, fetchFeed = defaultFetchFeed, download = defaultDownload, run, stopServers = async () => {} }) {
  const stageDir = path.join(root, '.update-stage');
  const previousDir = path.join(root, '.previous');

  function installedVersion() {
    try { return JSON.parse(fs.readFileSync(path.join(root, 'extension', 'manifest.json'), 'utf8')).version; } catch { throw fail('NOT_INSTALLED', 'Could not read the installed version.'); }
  }

  async function latest() {
    const feed = parseFeed(await fetchFeed(feedUrl));
    const current = installedVersion();
    return { feed, current, available: compareVersions(current, feed.version) < 0 };
  }

  async function check() {
    const { feed, current, available } = await latest();
    return {
      current, latest: feed.version, available,
      // Older than the oldest version the feed still supports: the panel says the update is needed.
      required: available && feed.minimumSupportedVersion != null && compareVersions(current, feed.minimumSupportedVersion) < 0,
      releaseDate: feed.releaseDate, releaseNotes: feed.releaseNotes
    };
  }

  async function apply() {
    const { feed, current, available } = await latest();
    if (!available) throw fail('UP_TO_DATE', `Bigin Pilot ${current} is already the latest version.`);
    try { fs.accessSync(root, fs.constants.W_OK); } catch { throw fail('NOT_WRITABLE', 'The Bigin Pilot folder cannot be written to, so it cannot be updated here.'); }

    fs.rmSync(stageDir, { recursive: true, force: true });
    fs.mkdirSync(stageDir, { recursive: true });
    const swapped = [];
    try {
      const zip = await download(feed.asset.downloadUrl, MAX_ZIP);
      if (zip.length !== feed.asset.size || crypto.createHash('sha256').update(zip).digest('hex') !== feed.asset.sha256) throw fail('BAD_DOWNLOAD', 'The downloaded update does not match the feed (size or checksum). Nothing was changed.');
      const zipFile = path.join(stageDir, 'update.zip');
      fs.writeFileSync(zipFile, zip);

      // Only extension/, server/ and launcher/ may be in the zip, and nothing may point outside them.
      const listing = await run('unzip', ['-Z1', zipFile]);
      if (!listing.ok) throw fail('BAD_ARCHIVE', 'The update could not be opened.');
      for (const name of listing.stdout.split('\n').filter(Boolean)) {
        const parts = name.split('/');
        if (path.isAbsolute(name) || parts.includes('..') || !PARTS.includes(parts[0])) throw fail('BAD_ARCHIVE', 'The update has unexpected files. Nothing was changed.');
      }
      const out = path.join(stageDir, 'new');
      if (!(await run('unzip', ['-q', zipFile, '-d', out], 60000)).ok) throw fail('BAD_ARCHIVE', 'The update could not be unpacked.');

      let stagedVersion = '';
      try { stagedVersion = JSON.parse(fs.readFileSync(path.join(out, 'extension', 'manifest.json'), 'utf8')).version; } catch { /* checked below */ }
      const complete = ['extension/manifest.json', 'server/bin/copilot.js', 'launcher/bin/launcher.js'].every((f) => fs.existsSync(path.join(out, f)));
      if (!complete || stagedVersion !== feed.version) throw fail('BAD_ARCHIVE', 'The update is not the version the feed promised. Nothing was changed.');

      fs.rmSync(previousDir, { recursive: true, force: true });
      fs.mkdirSync(previousDir, { recursive: true });
      try {
        for (const part of PARTS) {
          fs.renameSync(path.join(root, part), path.join(previousDir, part));
          swapped.push(part);
          fs.renameSync(path.join(out, part), path.join(root, part));
        }
      } catch (error) {
        // Put back whatever was swapped, newest first.
        for (const part of [...swapped].reverse()) {
          fs.rmSync(path.join(root, part), { recursive: true, force: true });
          try { fs.renameSync(path.join(previousDir, part), path.join(root, part)); } catch { /* best effort */ }
        }
        throw fail('SWAP_FAILED', `The update could not be put in place (${error.code || 'error'}). The old version was restored.`);
      }
    } finally {
      fs.rmSync(stageDir, { recursive: true, force: true });
    }
    // Servers that are running still hold the old code; the next start uses the new one.
    await stopServers().catch(() => {});
    return { from: current, to: feed.version };
  }

  return { check, apply, installedVersion };
}
