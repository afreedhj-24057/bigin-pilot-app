// match.js is plain browser code; run it in a vm like the browser would.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const context = vm.createContext({ URL });
context.window = context;
vm.runInContext(fs.readFileSync(fileURLToPath(new URL('../../extension/match.js', import.meta.url)), 'utf8'), context);
const { matches, pageProjects } = context.window.PageMatch;

const alpha = { name: 'alpha', liveServerRunning: true, livePort: 3001, liveHosts: ['127.0.0.1:3001', 'localhost:3001'] };
const beta = { name: 'beta', liveServerRunning: true, livePort: 3002, liveHosts: ['127.0.0.1:3002', 'localhost:3002'] };
const idle = { name: 'idle', liveServerRunning: false, livePort: null, liveHosts: [] };

test('a page loading from a project\'s live server host belongs to that project', () => {
  assert.equal(matches(alpha, ['http://localhost:3001']), true);
  assert.equal(matches(alpha, ['https://other.example', 'http://127.0.0.1:3001']), true);
  assert.equal(matches(alpha, ['http://localhost:3002']), false);
  assert.equal(matches(beta, ['http://localhost:3001']), false);
});

test('a local-looking host on the same port also matches (e.g. a *.localzoho.com name)', () => {
  assert.equal(matches(alpha, ['https://bigin.localzoho.com:3001']), true);
  assert.equal(matches(alpha, ['https://example.com:3001']), false); // same port, not a local host
  assert.equal(matches(alpha, ['http://[::1]:3001']), true);
});

test('only a running dev server can match, and bad input never throws', () => {
  assert.equal(matches(idle, ['http://localhost:3001']), false);
  assert.equal(matches({ ...alpha, liveServerRunning: false }, ['http://localhost:3001']), false);
  assert.equal(matches(alpha, null), false);
  assert.equal(matches(alpha, ['not a url', '']), false);
  assert.equal(matches(null, ['http://localhost:3001']), false);
});

test('pageProjects returns every project that matches, in order', () => {
  const names = (result) => JSON.stringify(result.map((p) => p.name)); // arrays from the vm are not this realm's
  assert.equal(names(pageProjects([alpha, beta, idle], ['http://localhost:3002'])), '["beta"]');
  assert.equal(names(pageProjects([alpha, beta], ['http://localhost:3001', 'http://localhost:3002'])), '["alpha","beta"]');
  assert.equal(names(pageProjects([alpha], ['https://crm.example'])), '[]');
  assert.equal(names(pageProjects(undefined, ['http://localhost:3001'])), '[]');
});

test('collectOrigins reports the page origin and script origins only', () => {
  const dom = {
    location: { origin: 'http://localhost:3001', href: 'http://localhost:3001/app/' },
    document: { scripts: [{ src: 'http://localhost:3001/a.js' }, { src: 'https://cdn.example/lib.js?v=1' }, { src: '' }] },
    performance: { getEntriesByType: () => [{ name: 'https://img.example/pic.png' }, { name: 'http://127.0.0.1:3005/b.js' }] },
    URL
  };
  const page = vm.createContext(dom); page.window = page;
  vm.runInContext(fs.readFileSync(fileURLToPath(new URL('../../extension/match.js', import.meta.url)), 'utf8'), page);
  assert.deepEqual([...page.window.PageMatch.collectOrigins()].sort(), ['http://127.0.0.1:3005', 'http://localhost:3001', 'https://cdn.example']);
});
