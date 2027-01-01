import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { connect } from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFile, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { boardHeaders, boardMetadata, collect, emptyState, renderBoard, restoreState } from '../collector.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const now = Date.parse('2026-11-12T12:00:00+09:00');
const day = '20261112';
const row = (flightId, gate = '1') => ({
  fid: flightId, flightId, scheduleDateTime: `${day}1300`, codeshare: 'Master',
  terminalid: 'P01', gatenumber: gate, exitnumber: 'A', airport: 'TEST',
});
function seed() {
  const state = emptyState();
  state.updatedAt = now - 60_000;
  state.days = { '20261111': [], [day]: [row('KE100')] };
  state.arrivals.updatedAt = now - 60_000;
  state.arrivals.days = { '20261111': [], [day]: [row('KE200')] };
  return state;
}
const response = (rows) => Response.json({ response: {
  header: { resultCode: '00' }, body: { totalCount: rows.length, items: rows },
} });
function mockFetch(t, handler) {
  const original = globalThis.fetch;
  globalThis.fetch = async (url) => handler(new URL(url));
  t.after(() => { globalThis.fetch = original; });
}

for (const failed of ['departures', 'arrivals']) {
  test(`${failed} failure preserves its snapshot while the other direction updates and recovers`, async (t) => {
    let failing = true;
    mockFetch(t, (url) => {
      const operation = url.pathname.includes('Arrivals') ? 'arrivals' : 'departures';
      if (failing && operation === failed) return new Response('unavailable', { status: 503 });
      return response([row(operation === 'arrivals' ? 'KE200' : 'KE100', '9')]);
    });
    const before = seed();
    const original = structuredClone(before);
    const result = await collect(before, { now, serviceKey: 'test' });
    assert.deepEqual(before, original, 'input state must remain unchanged');
    const failedPart = failed === 'arrivals' ? result.state.arrivals : result.state;
    const healthyPart = failed === 'arrivals' ? result.state : result.state.arrivals;
    assert.equal(failedPart.updatedAt, now - 60_000);
    assert.equal(failedPart.days[day][0].gatenumber, '1');
    assert.equal(failedPart.pollFailed, true);
    assert.equal(healthyPart.days[day][0].gatenumber, '9');
    assert.equal(healthyPart.pollFailed, false);
    assert.ok(healthyPart.updatedAt > original.updatedAt);
    const headers = boardHeaders(boardMetadata(result.state, '"test"'), Date.now());
    assert.equal(headers[`x-fids-${failed}-stale`], '1');
    assert.equal(headers[`x-fids-${failed === 'arrivals' ? 'departures' : 'arrivals'}-stale`], '0');
    assert.equal(headers['x-fids-stale'], '1', 'legacy clients must see the partial outage');
    failing = false;
    const recovered = await collect(result.state, { now: now + 30_000, serviceKey: 'test' });
    assert.deepEqual(recovered.errors, {});
    assert.equal(recovered.state.pollFailed, false);
    assert.equal(recovered.state.arrivals.pollFailed, false);
  });
}

test('a failed date does not partially replace that direction, but the other direction is committed', async (t) => {
  mockFetch(t, (url) => {
    if (url.pathname.includes('Departures') && url.searchParams.get('searchday') === '20261113') {
      return new Response('unavailable', { status: 503 });
    }
    return response(url.searchParams.get('searchday') === day ? [row('KE999')] : []);
  });
  const before = seed();
  const result = await collect(before, { now: Date.parse('2026-11-12T20:00:00+09:00'), serviceKey: 'test' });
  assert.deepEqual(result.state.days, before.days);
  assert.equal(result.state.arrivals.days[day][0].flightId, 'KE999');
});

test('partial first collection, complete outage and old snapshots survive restoration', async (t) => {
  mockFetch(t, (url) => url.pathname.includes('Departures')
    ? new Response('unavailable', { status: 503 }) : response([row('KE200')]));
  const first = await collect(emptyState(), { now, serviceKey: 'test' });
  const restored = restoreState(JSON.parse(JSON.stringify(first.state)));
  assert.equal(restored.updatedAt, null);
  assert.ok(restored.arrivals.updatedAt);
  assert.equal(restored.pollFailed, true);
  const legacy = seed();
  delete legacy.arrivals.updatedAt;
  delete legacy.arrivals.pollFailed;
  assert.equal(restoreState(legacy).arrivals.updatedAt, legacy.updatedAt);
  globalThis.fetch = async () => new Response('unavailable', { status: 503 });
  const failed = await collect(restored, { now, serviceKey: 'test' });
  assert.deepEqual(failed.state.arrivals.days, restored.arrivals.days);
  assert.equal(failed.state.arrivals.updatedAt, restored.arrivals.updatedAt);
  assert.equal(failed.state.arrivals.pollFailed, true);
  assert.doesNotThrow(() => restoreState(JSON.parse(JSON.stringify(failed.state))));
});

test('unchanged body keeps ETag while independent freshness headers advance', async () => {
  const state = seed();
  const first = await renderBoard(state);
  state.updatedAt += 30_000;
  const second = await renderBoard(state);
  assert.equal(first.etag, second.etag);
  const headers = boardHeaders(boardMetadata(state, second.etag), now);
  assert.equal(headers['x-fids-departures-updated-at'], String(now - 30_000));
  assert.equal(headers['x-fids-arrivals-updated-at'], String(now - 60_000));
});

const listen = async (server) => { server.listen(0, '127.0.0.1'); await once(server, 'listening'); return server.address().port; };
test('malformed requests return 400 without killing Node; 200 and 304 carry direction statuses', { timeout: 15_000 }, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'fids-http-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const file of ['server.mjs', 'keep-alive.mjs', 'collector.mjs', 'fids.mjs', 'index.html', 'tiles.json',
    'airplane-icon-white.svg', 'airplane-landing.svg', 'airports-ko.json', 'airports-local.json', 'airport-languages.json']) {
    await copyFile(join(root, file), join(dir, file));
  }
  await mkdir(join(dir, 'logos'));
  const upstream = createServer((req, res) => {
    res.writeHead(req.url.includes('Arrivals') ? 503 : 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ response: { header: { resultCode: '00' }, body: { totalCount: 0, items: [] } } }));
  });
  const upstreamPort = await listen(upstream);
  t.after(() => { upstream.closeAllConnections(); upstream.close(); });
  const reservation = createServer();
  const port = await listen(reservation);
  await new Promise((resolve) => reservation.close(resolve));
  const child = spawn(process.execPath, [join(dir, 'server.mjs')], { env: {
    ...process.env, PORT: String(port), HOST: '127.0.0.1', SERVICE_KEY: 'test', RENDER_EXTERNAL_URL: '',
    FIDS_ENDPOINT: `http://127.0.0.1:${upstreamPort}`, FIDS_DATA_DIR: join(dir, 'data'), FIDS_POLL_MS: '60000',
  }, stdio: ['ignore', 'pipe', 'pipe'] });
  const exited = once(child, 'exit');
  let logs = '';
  child.stdout.on('data', (chunk) => { logs += chunk; });
  child.stderr.on('data', (chunk) => { logs += chunk; });
  t.after(async () => { if (child.exitCode === null) child.kill(); await exited; });
  const origin = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const res = await fetch(`${origin}/api/flights`);
      ready = Boolean(res.headers.get('x-fids-departures-updated-at'));
      await res.arrayBuffer();
      if (ready) break;
    } catch {}
    if (child.exitCode !== null) throw new Error(logs);
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  assert.ok(ready, logs);
  for (const path of ['//%', '//[']) {
    const raw = await new Promise((resolve, reject) => {
      let result = '';
      const socket = connect(port, '127.0.0.1', () => socket.write(`GET ${path} HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n`));
      socket.on('data', (chunk) => { result += chunk; });
      socket.on('error', reject);
      socket.on('end', () => resolve(result));
      socket.setTimeout(2000, () => socket.destroy(new Error('socket timeout')));
    });
    assert.match(raw, /^HTTP\/1\.1 400/);
    assert.equal(child.exitCode, null);
    const health = await fetch(`${origin}/healthz`);
    assert.equal(health.status, 204);
    assert.equal(health.headers.get('cache-control'), 'no-store');
    assert.ok(health.headers.get('x-fids-instance'));
    assert.match(logs, /keep-alive.*disabled/);
  }
  const res = await fetch(`${origin}/api/flights`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('x-fids-departures-stale'), '0');
  assert.equal(res.headers.get('x-fids-arrivals-stale'), '1');
  assert.deepEqual(await res.json(), { flights: [], arrivals: [] });
  const unchanged = await fetch(`${origin}/api/flights`, { headers: { 'If-None-Match': res.headers.get('etag') } });
  assert.equal(unchanged.status, 304);
  assert.equal(await unchanged.text(), '');
  for (const header of ['x-fids-departures-updated-at', 'x-fids-arrivals-updated-at', 'x-fids-departures-stale', 'x-fids-arrivals-stale']) {
    assert.equal(unchanged.headers.get(header), res.headers.get(header));
  }
});

test('a hanging tile request cannot block flights; direction switches and 304 update the right status', async () => {
  const html = await readFile(join(root, 'index.html'), 'utf8');
  const statusSource = html.slice(html.indexOf('  const collectionStatus ='), html.indexOf('  let connectionLost ='));
  const tileSource = html.slice(html.indexOf('  const tilesReady ='), html.indexOf('\n  // 원본의 배경'));
  const loadSource = html.slice(html.indexOf('  async function load()'), html.indexOf('\n  // 터미널을 바꿔도'));
  const calls = [];
  let count = 0;
  const ctx = vm.createContext({
    AbortSignal, calls,
    fetch: async (url) => {
      calls.push(url);
      if (url === '/tiles.json') return new Promise(() => {}); // intentionally ignores even abort
      count++;
      return new Response(count === 1 ? '{"flights":[],"arrivals":[]}' : null, {
        status: count === 1 ? 200 : 304, headers: {
          etag: '"same"', 'x-fids-departures-updated-at': String(1000 * count), 'x-fids-departures-stale': '0',
          'x-fids-arrivals-updated-at': '500', 'x-fids-arrivals-stale': '1',
        },
      });
    },
    renderBoard() {}, refreshStatus() {},
  });
  vm.runInContext(`let direction='departures', loading=false, etag=null, updatedAt=null, stale=false,
    connectionLost=false, flights=[], arrivalFlights=[], tileConfig={}; const LOAD_TIMEOUT_MS=100;
    ${statusSource}\n${tileSource}\n${loadSource}`, ctx);
  const deadline = AbortSignal.timeout(1000);
  await Promise.race([
    vm.runInContext('load()', ctx),
    new Promise((_, reject) => deadline.addEventListener('abort', () => reject(new Error('flights blocked by tiles')), { once: true })),
  ]);
  assert.deepEqual(calls, ['/tiles.json', '/api/flights']);
  assert.equal(vm.runInContext('loading', ctx), false);
  assert.equal(vm.runInContext('updatedAt', ctx), 1000);
  assert.equal(vm.runInContext('stale', ctx), false);
  vm.runInContext("direction='arrivals'; selectCollectionStatus()", ctx);
  assert.equal(vm.runInContext('updatedAt', ctx), 500);
  assert.equal(vm.runInContext('stale', ctx), true);
  await vm.runInContext('load()', ctx);
  assert.equal(vm.runInContext('updatedAt', ctx), 500);
  vm.runInContext("direction='departures'; selectCollectionStatus()", ctx);
  assert.equal(vm.runInContext('updatedAt', ctx), 2000);
  assert.equal(vm.runInContext('stale', ctx), false);
});
