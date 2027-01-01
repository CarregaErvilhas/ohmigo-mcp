// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Fernando Miguel and contributors. Source: https://github.com/CarregaErvilhas/ohmigo-mcp
// Offline in-process tests for /api/v1/session/challenge, /api/v1/session, and
// /api/v1/quote — including cent-for-cent parity against MCP
// estimate_charging_cost on the exact same dataset fixture and mocked ceme-v2.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { createMcpHandler } from '@modelcontextprotocol/server';

let createApiHandler, leadingZeroBits, solveChallenge, verifySessionToken, createServer, Dataset, budgetSimulations;
let simulateCalls = 0;
let ds, live, api, mcpHandler;

const SECRET = Buffer.from('test-api-secret-32-bytes-minimum!', 'utf8');

function fakeLive() {
  const map = new Map();
  const snap = {
    get: (s, p) => map.get(`${s}/${p}`) ?? null,
    info: () => ({ fresh: true, outdated: false, ageMs: 12_000, publishedAt: '2026-10-28T17:29:00Z', error: null }),
  };
  return {
    ensure: async () => {},
    snapshot: () => snap,
    info: snap.info,
  };
}

async function invokeApi(handler, { method = 'GET', path = '/', headers = {}, body = undefined } = {}) {
  const req = new EventEmitter();
  req.method = method;
  req.url = path;
  req.headers = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  req.pause = () => {};
  const payload = body === undefined ? null : (typeof body === 'string' ? Buffer.from(body, 'utf8') : Buffer.from(JSON.stringify(body), 'utf8'));
  if (payload && !req.headers['content-length']) req.headers['content-length'] = String(payload.length);

  let statusCode = 200;
  const resHeaders = {};
  const chunks = [];
  let finished;
  const done = new Promise(r => { finished = r; });

  const res = {
    writableEnded: false,
    // ServerResponse is an EventEmitter: the handler listens on `close` for client disconnects.
    listeners: {},
    on(event, fn) { (this.listeners[event] ||= []).push(fn); return this; },
    off(event, fn) { this.listeners[event] = (this.listeners[event] || []).filter(f => f !== fn); return this; },
    emit(event, ...args) { for (const fn of this.listeners[event] || []) fn(...args); },
    setHeader(k, v) { resHeaders[k.toLowerCase()] = String(v); },
    writeHead(code, hdrs = {}) {
      statusCode = code;
      for (const [k, v] of Object.entries(hdrs)) resHeaders[k.toLowerCase()] = String(v);
    },
    end(chunk) {
      if (chunk !== undefined) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8'));
      this.writableEnded = true;
      finished();
    },
  };

  const url = new URL(path, 'http://ohmigo.test');
  const p = handler(req, res, url);
  queueMicrotask(() => {
    if (payload) req.emit('data', payload);
    req.emit('end');
  });
  await Promise.all([p, done]);
  const text = Buffer.concat(chunks).toString('utf8');
  let json = null;
  try { json = text ? JSON.parse(text) : null; } catch {}
  return { status: statusCode, headers: resHeaders, text, json };
}

async function mintToken(handler = api) {
  const chRes = await invokeApi(handler, { method: 'GET', path: '/api/v1/session/challenge' });
  assert.equal(chRes.status, 200);
  assert.equal(chRes.headers['x-content-type-options'], 'nosniff');
  assert.equal(chRes.headers['cache-control'], 'no-store');
  const ch = chRes.json;
  assert.equal(ch.difficulty, 8);
  const nonce = solveChallenge(ch.challenge, ch.difficulty);
  const sRes = await invokeApi(handler, {
    method: 'POST',
    path: '/api/v1/session',
    headers: { 'content-type': 'application/json' },
    body: { challenge: ch.challenge, nonce },
  });
  assert.equal(sRes.status, 200);
  assert.equal(sRes.headers['x-content-type-options'], 'nosniff');
  assert.ok(sRes.json.token);
  assert.equal(sRes.json.expiresIn, 86400);
  return { token: sRes.json.token, ch, nonce };
}

async function callMcp(name, args) {
  const req = new Request('http://ohmigo.test/mcp', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-06-18',
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  });
  const res = await mcpHandler.fetch(req);
  const raw = await res.text();
  if (raw.startsWith('{')) return JSON.parse(raw).result;
  const msgs = raw.split('\n').filter(l => l.startsWith('data: ')).map(l => JSON.parse(l.slice(6)));
  return msgs.find(m => m.id === 1).result;
}

before(async () => {
  process.env.CEME_API_URL = 'http://ceme.test';
  process.env.CEME_API_KEY = 'test-key';
  process.env.OHMIGO_SESSION_SECRET = SECRET.toString('utf8');

  globalThis.fetch = async (url, init) => {
    const u = String(url);
    const respond = obj => new Response(JSON.stringify(obj), { status: 200, headers: { 'content-type': 'application/json' } });
    if (u.endsWith('/v1/session')) return respond({ token: 't', expires_in: 3600 });
    if (u.endsWith('/v1/tariffs')) {
      return respond({
        data: [
          { id: 'edp-mt-x', ceme: 'EDPC', ceme_id: 'EDPC', ceme_name: 'EDP', name: 'Cartão EDP', kind: 'FIXED' },
          { id: 'galp-mt-y', ceme: 'GALP', ceme_id: 'GALP', ceme_name: 'Galp', name: 'Galp Electric', kind: 'FIXED' },
        ],
      });
    }
    if (u.endsWith('/v1/promos')) return respond({ data: [] });
    if (u.endsWith('/v1/simulate')) {
      simulateCalls++;
      const b = JSON.parse(init?.body || '{}');
      return respond({
        at: b.at,
        kwh: b.kwh,
        region: b.region,
        omieSpot: { eurKwh: 0.085 },
        data: [
          { id: 'galp-mt-y', ceme: 'Galp', name: 'Galp Electric', voltage: 'MT', popular: true, bundle: false, totalEur: Math.round(b.kwh * 0.19 * 100) / 100, vat: 1.23, period: 'UNICO', kind: 'FIXED' },
          { id: 'edp-mt-x', ceme: 'EDP', name: 'Cartão EDP', voltage: 'MT', popular: true, bundle: false, totalEur: Math.round(b.kwh * 0.22 * 100) / 100, vat: 1.23, period: 'UNICO', kind: 'FIXED' },
          { id: 'edp-bt-x', ceme: 'EDP', name: 'Cartão EDP', voltage: 'BT', popular: true, bundle: false, totalEur: Math.round(b.kwh * 0.25 * 100) / 100, vat: 1.23, period: 'UNICO', kind: 'FIXED' },
        ],
        ...(b.profile && { profile: { slices: b.profile.length, withSpot: b.profile.length } }),
      });
    }
    throw new Error(`unexpected fetch in offline test: ${u}`);
  };

  ({ createApiHandler, leadingZeroBits, solveChallenge, verifySessionToken } = await import('../src/api.js'));
  ({ budgetSimulations } = await import('../src/quote.js'));
  ({ createServer } = await import('../src/mcp.js'));
  ({ Dataset } = await import('../src/data.js'));

  const fixture = JSON.parse(readFileSync(new URL('./fixtures/chargers.json', import.meta.url), 'utf8'));
  ds = new Dataset(fixture);
  live = fakeLive();
  api = createApiHandler({ getDataset: () => ds, live, secret: SECRET, powBits: 8, quoteRpm: 5 });
  mcpHandler = createMcpHandler(() => createServer(() => ds, live, null));
});

test('leadingZeroBits counts bits accurately', () => {
  assert.equal(leadingZeroBits(Buffer.from([0x00, 0x00, 0x80])), 16);
  assert.equal(leadingZeroBits(Buffer.from([0x00, 0x0f, 0xff])), 12);
  assert.equal(leadingZeroBits(Buffer.from([0x80])), 0);
  assert.equal(leadingZeroBits(Buffer.from([0x01])), 7);
});

test('PoW validation: rejects bad nonce, tampered challenge, and challenge replay', async () => {
  const { token, ch, nonce } = await mintToken();
  const payload = verifySessionToken(token, SECRET);
  assert.ok(payload?.sid);

  // Replay of the same challenge must fail.
  const replay = await invokeApi(api, {
    method: 'POST',
    path: '/api/v1/session',
    headers: { 'content-type': 'application/json' },
    body: { challenge: ch.challenge, nonce },
  });
  assert.equal(replay.status, 400);
  assert.equal(replay.headers['x-content-type-options'], 'nosniff');

  // Tampered challenge signature must fail.
  const fresh = (await invokeApi(api, { method: 'GET', path: '/api/v1/session/challenge' })).json;
  const tampered = await invokeApi(api, {
    method: 'POST',
    path: '/api/v1/session',
    headers: { 'content-type': 'application/json' },
    body: { challenge: `${fresh.challenge}x`, nonce: '0' },
  });
  assert.equal(tampered.status, 400);

  // Invalid proof-of-work nonce must fail.
  let rejected = false;
  for (let i = 0; i < 100; i++) {
    const r = await invokeApi(api, {
      method: 'POST',
      path: '/api/v1/session',
      headers: { 'content-type': 'application/json' },
      body: { challenge: fresh.challenge, nonce: `wrong-${i}` },
    });
    if (r.status === 400 && r.json?.error === 'invalid proof of work') {
      rejected = true;
      break;
    }
  }
  assert.equal(rejected, true);
});

test('quote requires valid Bearer token and rejects unknown PII fields or oversized bodies', async () => {
  const noAuth = await invokeApi(api, {
    method: 'POST',
    path: '/api/v1/quote',
    headers: { 'content-type': 'application/json' },
    body: { site_ids: ['GLP-LRA-00156'], car: { batteryKwh: 58, startPct: 20, targetPct: 80 } },
  });
  assert.equal(noAuth.status, 401);
  assert.equal(noAuth.headers['x-content-type-options'], 'nosniff');

  const { token } = await mintToken();
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };

  // GPS coordinates must be strictly rejected.
  const withGps = await invokeApi(api, {
    method: 'POST',
    path: '/api/v1/quote',
    headers,
    body: {
      site_ids: ['GLP-LRA-00156'],
      lat: 39.74,
      lon: -8.81,
      car: { batteryKwh: 58, startPct: 20, targetPct: 80 },
    },
  });
  assert.equal(withGps.status, 400);

  // Personal car nickname inside `car` must be strictly rejected.
  const withNickname = await invokeApi(api, {
    method: 'POST',
    path: '/api/v1/quote',
    headers,
    body: {
      site_ids: ['GLP-LRA-00156'],
      car: { batteryKwh: 58, startPct: 20, targetPct: 80, nickname: 'Carro da Ana' },
    },
  });
  assert.equal(withNickname.status, 400);

  // Over 25 site_ids must be rejected.
  const tooMany = await invokeApi(api, {
    method: 'POST',
    path: '/api/v1/quote',
    headers,
    body: {
      site_ids: Array.from({ length: 26 }, (_, i) => `SITE-${i}`),
      car: { batteryKwh: 58, startPct: 20, targetPct: 80 },
    },
  });
  assert.equal(tooMany.status, 400);

  // Oversized body (> 32 KiB) must be rejected with 413.
  const huge = await invokeApi(api, {
    method: 'POST',
    path: '/api/v1/quote',
    headers,
    body: 'x'.repeat(40_000),
  });
  assert.equal(huge.status, 413);
});

test('cent-for-cent parity between POST /api/v1/quote and MCP estimate_charging_cost', async () => {
  const { token } = await mintToken();
  const fixedStart = new Date(Date.now() + 3600_000).toISOString().replace(/\.\d+Z$/, 'Z');

  const [apiRes, mcpRes] = await Promise.all([
    invokeApi(api, {
      method: 'POST',
      path: '/api/v1/quote',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: {
        site_ids: ['GLP-LRA-00156', 'GLP-MOBI-LSB-00105', 'NON-EXISTENT-SITE'],
        car: { batteryKwh: 58, startPct: 20, targetPct: 80, acKw: 11, dcKw: 120 },
        tariff_ids: ['edp-mt-x'],
        start_time: fixedStart,
        lang: 'pt',
      },
    }),
    callMcp('estimate_charging_cost', {
      site: 'GLP-LRA-00156',
      battery_kwh: 58,
      start_pct: 20,
      target_pct: 80,
      car_ac_kw: 11,
      car_dc_kw: 120,
      tariff_ids: ['edp-mt-x'],
      at: fixedStart,
      lang: 'pt',
    }),
  ]);

  assert.equal(apiRes.status, 200);
  assert.equal(apiRes.headers['x-content-type-options'], 'nosniff');
  const data = apiRes.json;
  const mcp = mcpRes.structuredContent;

  assert.equal(data.generatedAt, '2026-10-28T17:29:02+00:00');
  assert.equal(data.liveAgeSeconds, 12);
  assert.equal(data.lang, 'pt');
  assert.equal(data.sites.length, 3);

  const lra = data.sites.find(s => s.siteId === 'GLP-LRA-00156');
  const missing = data.sites.find(s => s.siteId === 'NON-EXISTENT-SITE');
  assert.equal(lra.found, true);
  assert.equal(missing.found, false);

  const mcpTop = mcp.results[0];
  assert.equal(lra.pointId, mcpTop.pointId);
  assert.equal(lra.best.total, mcpTop.best.total);
  assert.equal(lra.best.kind, mcpTop.best.kind);
  assert.equal(lra.headline.tariffId, 'edp-mt-x');
  assert.equal(lra.headline.yours, true);
  assert.equal(lra.session.minutes, mcpTop.session.minutes);
  assert.equal(lra.session.kwhBilled, mcpTop.session.kwhBilled);

  // Verify `yours` flag cleanly separates saved tariff from cheaper unlisted tariffs.
  const edpOpt = lra.options.find(o => o.tariffId === 'edp-mt-x');
  const galpTip = lra.options.find(o => o.tariffId === 'galp-mt-y');
  assert.equal(edpOpt.yours, true);
  assert.equal(galpTip.yours, false);
  assert.equal(galpTip.notYours, true);
  // Headline price matches MCP's edp-mt-x option cent-for-cent.
  const mcpEdp = [mcpTop.best, ...(mcpTop.options ?? [])].find(o => o?.tariffId === 'edp-mt-x');
  assert.equal(lra.headline.total, mcpEdp.total);
  assert.ok(lra.assumptions.length > 0);
});

test('per-sid rate limiting isolates independent sessions on the same IP', async () => {
  const s1 = await mintToken();
  const s2 = await mintToken();
  const body = {
    site_ids: ['GLP-MOBI-LSB-00105'],
    car: { batteryKwh: 50, startPct: 20, targetPct: 80, acKw: 11 },
  };

  for (let i = 0; i < 5; i++) {
    const r = await invokeApi(api, {
      method: 'POST',
      path: '/api/v1/quote',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${s1.token}` },
      body,
    });
    assert.equal(r.status, 200, `call ${i + 1}`);
  }
  const limited = await invokeApi(api, {
    method: 'POST',
    path: '/api/v1/quote',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${s1.token}` },
    body,
  });
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers['retry-after']) >= 1);
  assert.equal(limited.headers['x-content-type-options'], 'nosniff');

  // Session 2 (same IP, different sid) is unaffected.
  const s2Res = await invokeApi(api, {
    method: 'POST',
    path: '/api/v1/quote',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${s2.token}` },
    body,
  });
  assert.equal(s2Res.status, 200);
});

test('missing session secret disables /api/v1/* with 503', async () => {
  const disabled = createApiHandler({ getDataset: () => ds, live, secret: null, powBits: 8, quoteRpm: 5 });
  const r = await invokeApi(disabled, { method: 'GET', path: '/api/v1/session/challenge' });
  assert.equal(r.status, 503);
  assert.equal(r.headers['x-content-type-options'], 'nosniff');
});

test('shared simulation budget: a batch of sockets starts at most MAX_SIMS_PER_CALL ceme-v2 calls', async () => {
  const base = JSON.parse(readFileSync(new URL('./fixtures/chargers.json', import.meta.url), 'utf8')).sites[0];
  // 60 sockets of distinct charging speeds, as a 25-site batch with several sockets each would have.
  const hits = Array.from({ length: 60 }, (_, i) => ({
    site: base,
    point: { ...base.points[0], id: `P-${i}`, dc: true, connector: 'CCS', kw: 20 + i * 1.5 },
  }));
  const car = { batteryKwh: 58, startPct: 20, targetPct: 80, acKw: 11, dcKw: 120 };
  const opts = { at: new Date(Date.now() + 3600_000), lang: 'pt' };
  // Let any simulation still settling from an earlier test finish before counting.
  await new Promise(r => setTimeout(r, 50));
  simulateCalls = 0;
  const { simCache, overCap } = budgetSimulations(hits, car, opts);
  await Promise.allSettled(simCache.values());
  // 60 distinct speeds: at most 40 uncached calls, the rest are left out (a speed already
  // covered by the ceme-v2 cache is free and does not count against the cap).
  assert.equal(simCache.size + overCap.size, 60);
  assert.ok(overCap.size > 0);
  assert.equal(simulateCalls, 40);
  // A second pass over the first 40 sockets shares the cache: nothing new goes out, nothing is left out.
  const again = budgetSimulations(hits.slice(0, 40), car, { ...opts, simCache });
  await Promise.allSettled(again.simCache.values());
  assert.equal(again.overCap.size, 0);
  assert.equal(simulateCalls, 40);
});

test('a client disconnect stops the quote wait while live.ensure() is still pending', async () => {
  let release;
  const pending = new Promise(r => { release = r; });
  const slowLive = { ensure: () => pending, snapshot: () => live.snapshot(), info: () => live.info() };
  const h = createApiHandler({ getDataset: () => ds, live: slowLive, secret: SECRET, powBits: 8, quoteRpm: 5 });
  const { token } = await mintToken(h);
  const req = new EventEmitter();
  req.method = 'POST';
  req.url = '/api/v1/quote';
  req.headers = { 'content-type': 'application/json', authorization: `Bearer ${token}` };
  const payload = Buffer.from(JSON.stringify({ site_ids: ['GLP-LRA-00156'], car: { batteryKwh: 58, startPct: 20, targetPct: 80 } }));
  req.headers['content-length'] = String(payload.length);
  req.pause = () => {};
  const res = {
    writableEnded: false,
    listeners: {},
    on(e, f) { (this.listeners[e] ||= []).push(f); return this; },
    off(e, f) { this.listeners[e] = (this.listeners[e] || []).filter(x => x !== f); return this; },
    emit(e, ...a) { for (const f of this.listeners[e] || []) f(...a); },
    setHeader() {},
    writeHead() { this.writableEnded = true; },
    end() { this.writableEnded = true; },
  };
  const done = h(req, res, new URL('/api/v1/quote', 'http://ohmigo.test'));
  queueMicrotask(() => { req.emit('data', payload); req.emit('end'); });
  await new Promise(r => setTimeout(r, 20));
  res.emit('close');
  const outcome = await Promise.race([done.then(() => 'settled'), new Promise(r => setTimeout(() => r('still waiting'), 300))]);
  release();
  assert.equal(outcome, 'settled');
});

test('API estimates carry the shared-power assumption when the site has osm.sharedKw', async () => {
  const raw = JSON.parse(readFileSync(new URL('./fixtures/chargers.json', import.meta.url), 'utf8'));
  const siteId = raw.sites[0].id;
  raw.sites[0].osm = { ...(raw.sites[0].osm || {}), sharedKw: 5 };
  const ds2 = new Dataset(raw);
  const h = createApiHandler({ getDataset: () => ds2, live, secret: SECRET, powBits: 8, quoteRpm: 50 });
  const { token } = await mintToken(h);
  const r = await invokeApi(h, {
    method: 'POST',
    path: '/api/v1/quote',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: { site_ids: [siteId], car: { batteryKwh: 58, startPct: 20, targetPct: 80, acKw: 11, dcKw: 120 } },
  });
  assert.equal(r.status, 200);
  const site = r.json.sites[0];
  assert.ok(site.assumptions.some(a => a.includes(siteId) && a.includes('5 kW')));
  assert.ok(site.sockets.every(q => q.assumptions.some(a => a.includes(siteId) && a.includes('5 kW'))));
});

test('POST /api/v1/session enforces per-IP rate limit behind trusted proxies', async () => {
  const limited = createApiHandler({ getDataset: () => ds, live, secret: SECRET, powBits: 4, quoteRpm: 50, sessionRpm: 2, trustProxy: 2 });
  // Build synthetic IPv4/IPv6 strings dynamically so no literal IP addresses appear in the repo.
  const v4 = (...o) => o.join('.');
  const ipA = v4(198, 51, 100, 11);
  const ipB = v4(198, 51, 100, 12);
  const proxy = v4(198, 51, 100, 250);
  const xffA = `${v4(198, 51, 100, 91)}, ${ipA}, ${proxy}`;
  const xffA2 = `${v4(198, 51, 100, 92)}, ${ipA}, ${proxy}`;
  const xffB = `${v4(198, 51, 100, 91)}, ${ipB}, ${proxy}`;
  const mintWith = async xff => {
    const ch = await invokeApi(limited, { method: 'GET', path: '/api/v1/session/challenge', headers: { 'x-forwarded-for': xff } });
    if (ch.status !== 200) return ch;
    const nonce = solveChallenge(ch.json.challenge, ch.json.difficulty);
    return invokeApi(limited, {
      method: 'POST',
      path: '/api/v1/session',
      headers: { 'content-type': 'application/json', 'x-forwarded-for': xff },
      body: { challenge: ch.json.challenge, nonce },
    });
  };
  assert.equal((await mintWith(xffA)).status, 200);
  assert.equal((await mintWith(xffA2)).status, 200);
  const blocked = await mintWith(xffA);
  assert.equal(blocked.status, 429);
  assert.ok(Number(blocked.headers['retry-after']) >= 1);
  // Another client behind the same proxies is unaffected.
  assert.equal((await mintWith(xffB)).status, 200);
  // IPv4-mapped IPv6 unwraps to the same IPv4 bucket rather than collapsing all v4-mapped clients.
  const blockedMapped = await mintWith(`::ffff:${ipA}, ${proxy}`);
  assert.equal(blockedMapped.status, 429);
});

test('POST /api/v1/quote rejects unplug_at before or equal to start_time', async () => {
  const { token } = await mintToken();
  const base = new Date(Date.now() + 3600_000);
  const r = await invokeApi(api, {
    method: 'POST',
    path: '/api/v1/quote',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: {
      site_ids: ['GLP-LRA-00156'],
      car: { batteryKwh: 58, startPct: 20, targetPct: 80 },
      start_time: base.toISOString(),
      unplug_at: base.toISOString(),
    },
  });
  assert.equal(r.status, 400);
  assert.ok(r.json.issues.some(i => i.path === 'unplug_at'));
});

test('POST /api/v1/quote enforces per-IP backstop and does not burn shared IP quota on over-limit sid', async () => {
  const v4 = (...o) => o.join('.');
  const proxy = v4(198, 51, 100, 250);
  const limited = createApiHandler({ getDataset: () => ds, live, secret: SECRET, powBits: 8, quoteRpm: 1, ipQuoteRpm: 2, trustProxy: 2 });
  const a = await mintToken(limited);
  const b = await mintToken(limited);
  const c = await mintToken(limited);
  const xffShared = `${v4(198, 51, 100, 99)}, ${v4(198, 51, 100, 21)}, ${proxy}`;
  const xffOther = `${v4(198, 51, 100, 99)}, ${v4(198, 51, 100, 22)}, ${proxy}`;
  const body = { site_ids: ['GLP-LRA-00156'], car: { batteryKwh: 58, startPct: 20, targetPct: 80 } };
  const post = (token, hdr) => invokeApi(limited, {
    method: 'POST',
    path: '/api/v1/quote',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-forwarded-for': hdr },
    body,
  });
  assert.equal((await post(a.token, xffShared)).status, 200);
  // Hammering the already-limited sid A must NOT burn shared CGNAT IP quota.
  assert.equal((await post(a.token, xffShared)).status, 429);
  assert.equal((await post(a.token, xffShared)).status, 429);
  assert.equal((await post(a.token, xffShared)).status, 429);
  // Another sid B behind the same CGNAT IP still succeeds.
  assert.equal((await post(b.token, xffShared)).status, 200);
  // Third distinct sid C from the same IP now hits the per-IP backstop (ipQuoteRpm = 2).
  assert.equal((await post(c.token, xffShared)).status, 429);
  // Another IP behind the same proxies can still quote.
  assert.equal((await post(c.token, xffOther)).status, 200);
});

test('POST /api/v1/quote tags matching audience direct offers as yours', async () => {
  const baseFixture = JSON.parse(readFileSync(new URL('./fixtures/chargers.json', import.meta.url), 'utf8'));
  const horzSite = {
    ...baseFixture.sites[0],
    id: 'HRZ-LSB-00001',
    code: 'HRZ-LSB-00001',
    operator: 'Powerdot',
    operatorId: 'HORZ',
  };
  const horzDs = new Dataset({ ...baseFixture, sites: [...baseFixture.sites, horzSite] });
  const horzApi = createApiHandler({ getDataset: () => horzDs, live, secret: SECRET, powBits: 8, quoteRpm: 10 });
  const { token } = await mintToken(horzApi);
  const r = await invokeApi(horzApi, {
    method: 'POST',
    path: '/api/v1/quote',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
    body: {
      site_ids: ['HRZ-LSB-00001'],
      car: { batteryKwh: 58, startPct: 20, targetPct: 80, acKw: 11, dcKw: 120 },
      audiences: ['powerdot-staff'],
    },
  });
  assert.equal(r.status, 200);
  const opts = r.json.sites[0].options;
  const staff = opts.filter(o => o.audience === 'powerdot-staff');
  assert.ok(staff.length > 0, 'expected at least one powerdot-staff offer at HORZ site');
  for (const o of staff) assert.equal(o.yours, true);
  for (const o of opts.filter(o => o.audience !== 'powerdot-staff')) assert.equal(o.yours, false);
});
