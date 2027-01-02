// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Fernando Miguel and contributors. Source: https://github.com/CarregaErvilhas/ohmigo-mcp
// Stateless HTTP JSON pricing API (/api/v1/*) for native apps and direct clients.
//
// Zero duplicated pricing math: every quote runs through the exact same
// quotePoint() / estimateSession() / ceme-v2 pipeline as /mcp.
//
// Privacy & abuse protection:
//   - No GPS coordinates, car nicknames, or user/device identifiers are
//     accepted (strict Zod schemas reject unexpected fields with 400).
//   - Callers request k-anonymous batches of site_ids (up to 25 per call,
//     e.g. one fixed 15 km map grid cell sorted canonically) and sort by
//     distance locally on the device.
//   - Sessions are anonymous 24 h HMAC-signed tokens carrying only a random
//     `sid`, minted after solving a stateless micro Proof-of-Work SHA-256
//     challenge. Rate limits apply per `sid`, avoiding false blocks on
//     shared mobile carrier CGNAT IPs without tracking devices across days.

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP, isIPv6 } from 'node:net';
import { z } from 'zod';
import { expandMonthKwh } from './ceme.js';
import { envNumber } from './env.js';
import { pickLang, translator } from './i18n.js';
import { withShared } from './live.js';
import { socketKindKey } from './mcp.js';
import { AUDIENCES } from './offers.js';
import { MAX_SESSION_HOURS } from './profile.js';
import { abortable, budgetSimulations, byBest, quotePoint, rankingSlot, simulationKey, tariffKey } from './quote.js';
import { VERSION } from './version.js';

export const MAX_API_BODY = 32 * 1024;
export const MAX_SITE_IDS = 25;
const MAX_SOCKETS_PER_SITE = 8;
const MAX_TARGET_KINDS_PER_SITE = MAX_SOCKETS_PER_SITE * 2;
const CHALLENGE_TTL_MS = 5 * 60_000;
const SESSION_TTL_SECONDS = envNumber('API_SESSION_TTL_SECONDS', 86_400, { min: 60, max: 86_400 * 7, integer: true });
const RAW_POW_BITS = envNumber('API_POW_BITS', 16, { min: 0, max: 24, integer: true });
const POW_BITS = process.env.NODE_ENV === 'production' && RAW_POW_BITS < 8 ? 16 : RAW_POW_BITS;
// Defaults assume zerops-import.yaml may scale up to maxContainers: 2 (in-memory buckets are per container).
const QUOTE_RPM = envNumber('API_QUOTE_RPM', 30, { min: 1, max: 6000, integer: true });
const SESSION_RPM = envNumber('API_SESSION_RPM', 30, { min: 1, max: 6000, integer: true });
const TRUST_PROXY = envNumber('OHMIGO_TRUST_PROXY', 0, { min: 0, max: 10, integer: true });
const MAX_BUCKETS = 10_000;
const MIN_SECRET_BYTES = 32;
const AT_PAST_DAYS = 7;
const AT_AHEAD_DAYS = 365;
const ISO_OFFSET = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})$/;

function initSecret() {
  const configured = (process.env.OHMIGO_SESSION_SECRET || '').trim();
  if (configured) {
    const buf = Buffer.from(configured, 'utf8');
    if (process.env.NODE_ENV === 'production' && buf.length < MIN_SECRET_BYTES) {
      console.warn(`[ohmigo] OHMIGO_SESSION_SECRET must be at least ${MIN_SECRET_BYTES} bytes in production; /api/v1/* disabled (503)`);
      return null;
    }
    return buf;
  }
  if (process.env.NODE_ENV === 'production') {
    console.warn('[ohmigo] OHMIGO_SESSION_SECRET is not set in production; /api/v1/* disabled (503)');
    return null;
  }
  console.warn('[ohmigo] OHMIGO_SESSION_SECRET not set; using ephemeral per-boot secret');
  return randomBytes(32);
}

const SESSION_SECRET = initSecret();

const b64url = buf => Buffer.from(buf).toString('base64url');
const hmac = (secret, input) => createHmac('sha256', secret).update(input).digest('base64url');

function safeEqual(a, b) {
  const ba = Buffer.from(String(a), 'utf8');
  const bb = Buffer.from(String(b), 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export function leadingZeroBits(buf) {
  let bits = 0;
  for (const byte of buf) {
    if (byte === 0) { bits += 8; continue; }
    bits += Math.clz32(byte) - 24;
    break;
  }
  return bits;
}

export function verifyPow(challenge, nonce, difficulty) {
  if (difficulty <= 0) return true;
  const digest = createHash('sha256').update(`${challenge}:${nonce}`).digest();
  return leadingZeroBits(digest) >= difficulty;
}

// Helper for clients/tests: finds a numeric nonce satisfying `difficulty` leading zero bits.
export function solveChallenge(challenge, difficulty) {
  if (difficulty <= 0) return '0';
  for (let i = 0; ; i++) {
    const nonce = String(i);
    if (verifyPow(challenge, nonce, difficulty)) return nonce;
  }
}

function issueChallenge(secret, now = Date.now(), difficulty = POW_BITS) {
  const id = randomBytes(16).toString('base64url');
  const expMs = now + CHALLENGE_TTL_MS;
  const payload = `${id}.${expMs}.${difficulty}`;
  const sig = hmac(secret, `challenge:${payload}`);
  return {
    challenge: `${payload}.${sig}`,
    difficulty,
    algorithm: 'sha256-leading-zero-bits',
    expiresAt: new Date(expMs).toISOString(),
  };
}

function verifyChallenge(secret, challenge, now = Date.now()) {
  if (typeof challenge !== 'string' || challenge.length > 200) return null;
  const parts = challenge.split('.');
  if (parts.length !== 4) return null;
  const [id, expStr, diffStr, sig] = parts;
  if (!id || !/^\d+$/.test(expStr) || !/^\d+$/.test(diffStr)) return null;
  const expMs = Number(expStr);
  const difficulty = Number(diffStr);
  if (!Number.isSafeInteger(expMs) || expMs <= now) return null;
  if (!Number.isInteger(difficulty) || difficulty < 0 || difficulty > 24) return null;
  const expected = hmac(secret, `challenge:${id}.${expStr}.${diffStr}`);
  if (!safeEqual(sig, expected)) return null;
  return { id, expMs, difficulty };
}

function mintSessionToken(secret, now = Date.now()) {
  const iat = Math.floor(now / 1000);
  const exp = iat + SESSION_TTL_SECONDS;
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = b64url(JSON.stringify({ sid: randomBytes(16).toString('base64url'), iat, exp }));
  const sig = hmac(secret, `jwt:${header}.${payload}`);
  return {
    token: `${header}.${payload}.${sig}`,
    expiresIn: SESSION_TTL_SECONDS,
    expiresAt: new Date(exp * 1000).toISOString(),
  };
}

export function verifySessionToken(token, secret = SESSION_SECRET, now = Date.now()) {
  if (!secret || typeof token !== 'string' || token.length > 1024) return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [header, payload, sig] = parts;
  const expected = hmac(secret, `jwt:${header}.${payload}`);
  if (!safeEqual(sig, expected)) return null;
  try {
    const h = JSON.parse(Buffer.from(header, 'base64url').toString('utf8'));
    if (h?.alg !== 'HS256' || h?.typ !== 'JWT') return null;
    const p = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (typeof p?.sid !== 'string' || p.sid.length < 16 || p.sid.length > 64) return null;
    if (typeof p?.exp !== 'number' || p.exp * 1000 <= now) return null;
    return p;
  } catch {
    return null;
  }
}

const inWindow = s => {
  const ms = Date.parse(s) - Date.now();
  return ms >= -AT_PAST_DAYS * 86_400_000 && ms <= AT_AHEAD_DAYS * 86_400_000;
};

const IsoTime = z.string().max(40)
  .refine(s => ISO_OFFSET.test(s) && !Number.isNaN(Date.parse(s)), 'must be ISO 8601 with a UTC offset')
  .refine(inWindow, `must be between ${AT_PAST_DAYS} days ago and ${AT_AHEAD_DAYS} days ahead`);

const SessionBody = z.object({
  challenge: z.string().min(10).max(200),
  nonce: z.string().max(64),
}).strict();

const CarBody = z.object({
  batteryKwh: z.number().positive().max(250),
  volts: z.number().int().min(200).max(1000).optional(),
  startPct: z.number().min(0).max(100).default(20),
  targetPct: z.number().min(1).max(100).default(80),
  acKw: z.number().min(1).max(43).optional(),
  dcKw: z.number().min(1).max(500).optional(),
  dc10to80Minutes: z.number().positive().max(300).optional(),
  curve: z.array(z.object({
    soc: z.number().min(0).max(100),
    kw: z.number().positive().max(500),
  }).strict()).min(2).max(101).optional(),
  connectors: z.array(z.enum(['T2', 'CCS', 'CHADEMO', 'iec60309x2single16'])).max(4).optional(),
}).strict().refine(c => c.targetPct > c.startPct, {
  message: 'targetPct must be greater than startPct',
  path: ['targetPct'],
});

const QuoteBody = z.object({
  site_ids: z.array(z.string().min(1).max(80)).min(1).max(MAX_SITE_IDS),
  car: CarBody,
  tariff_ids: z.array(z.string().min(1).max(100)).max(20).optional(),
  audiences: z.array(z.enum(Object.keys(AUDIENCES))).max(10).optional(),
  start_time: IsoTime.optional(),
  unplug_at: IsoTime.optional(),
  month_kwh: z.record(z.string().max(64), z.number().min(0).max(100_000))
    .refine(o => Object.keys(o).length <= 50, 'at most 50 tariffs in month_kwh').optional(),
  tariffs_shown: z.number().int().min(1).max(20).default(3),
  lang: z.enum(['pt', 'en']).optional(),
  detail: z.boolean().optional(),
}).strict().refine(b => !b.unplug_at || !b.start_time || Date.parse(b.unplug_at) > Date.parse(b.start_time), {
  message: 'unplug_at must be after start_time',
  path: ['unplug_at'],
});

function tagOption(opt, hasWallet, audienceSet) {
  if (!opt) return null;
  const cemeMine = hasWallet && Boolean(opt.listed) && !opt.notYours;
  const directMine = !opt.notYours && Boolean(opt.audience && audienceSet?.has(opt.audience));
  return { ...opt, yours: cemeMine || directMine };
}

function formatQuote(q, hasWallet, audienceSet) {
  return {
    ...q,
    headline: q.headline ? tagOption(q.headline, hasWallet, audienceSet) : null,
    best: q.best ? tagOption(q.best, hasWallet, audienceSet) : null,
    options: (q.options ?? []).map(o => tagOption(o, hasWallet, audienceSet)),
  };
}

function distinctSiteSockets(site, points, live) {
  const free = p => live.get(site.id, p.id)?.status === 'available';
  const kinds = new Map();
  for (const point of points) {
    const key = socketKindKey(site, point);
    const cur = kinds.get(key);
    if (!cur || (!free(cur.point) && free(point))) kinds.set(key, { site, point });
  }
  const all = [...kinds.values()];
  return {
    targets: all.slice(0, MAX_TARGET_KINDS_PER_SITE),
    capped: Math.max(0, all.length - MAX_TARGET_KINDS_PER_SITE),
  };
}

function readApiJson(req) {
  return new Promise((resolve, reject) => {
    const tooLarge = () => { req.pause(); reject(Object.assign(new Error('payload too large'), { status: 413 })); };
    if (Number(req.headers['content-length']) > MAX_API_BODY) return tooLarge();
    let size = 0;
    const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > MAX_API_BODY) tooLarge();
      else chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null'));
      } catch {
        reject(Object.assign(new Error('invalid JSON body'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, body, extraHeaders = {}) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  });
  res.end(JSON.stringify(body));
}

// Canonicalise validated client IPs: unwrap IPv4-mapped IPv6 and group IPv6 clients by /64
// (lowercase, zero-padded hextets) so case/leading-zero or interface-ID rotation shares one bucket.
function normalizeClientIp(raw) {
  const zoneFree = String(raw || '').trim().split('%')[0].toLowerCase();
  if (!zoneFree || isIP(zoneFree) === 0) return null;
  if (!isIPv6(zoneFree)) return zoneFree;
  const v4Dotted = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(zoneFree);
  if (v4Dotted && isIP(v4Dotted[1]) === 4) return v4Dotted[1];
  const [head, tail = ''] = zoneFree.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const fill = Math.max(0, 8 - left.length - right.length);
  const full = [...left, ...Array(fill).fill('0'), ...right];
  if (full.length === 8 && full.slice(0, 5).every(h => parseInt(h, 16) === 0) && parseInt(full[5], 16) === 0xffff) {
    const hi = parseInt(full[6], 16);
    const lo = parseInt(full[7], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return `${full.slice(0, 4).map(h => parseInt(h, 16).toString(16).padStart(4, '0')).join(':')}::/64`;
}

// Client IP behind N trusted proxies (Nth entry from the right of X-Forwarded-For, matching ceme-v2).
// Short chains or non-IP header values fall back to socket remoteAddress so callers cannot spoof XFF.
function clientIp(req, trustProxy) {
  if (trustProxy > 0) {
    const xff = req.headers?.['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
      const parts = xff.split(',').map(s => s.trim()).filter(Boolean);
      if (parts.length >= trustProxy) {
        const candidate = normalizeClientIp(parts[parts.length - trustProxy]);
        if (candidate) return candidate;
      }
    }
  }
  return normalizeClientIp(req.socket?.remoteAddress) || 'unknown';
}

export function createApiHandler({
  getDataset,
  live,
  secret = SESSION_SECRET,
  powBits = POW_BITS,
  quoteRpm = QUOTE_RPM,
  ipQuoteRpm = Math.max(quoteRpm * 10, 300),
  sessionRpm = SESSION_RPM,
  trustProxy = TRUST_PROXY,
}) {
  const usedChallenges = new Map(); // challengeId -> expMs
  const rateBuckets = new Map(); // sid -> { count, resetAt }
  const ipQuoteBuckets = new Map(); // clientIp -> { count, resetAt }
  const sessionBuckets = new Map(); // clientIp -> { count, resetAt }

  // Removes only expired records. Returns false when the map is still full: a full map never
  // evicts an unexpired counter or used challenge, because that would fail the limit open.
  function pruneMap(map, now, isExpired) {
    if (map.size < MAX_BUCKETS) return true;
    for (const [k, v] of map) {
      if (isExpired(v, now)) map.delete(k);
    }
    return map.size < MAX_BUCKETS;
  }

  function consumeBucket(map, key, limit, now = Date.now()) {
    let bucket = map.get(key);
    if (!bucket || bucket.resetAt <= now) {
      const existing = Boolean(bucket);
      if (!existing && !pruneMap(map, now, b => b.resetAt <= now)) {
        return { allowed: false, retryAfter: 60, remaining: 0 };
      }
      bucket = { count: 0, resetAt: now + 60_000 };
      map.set(key, bucket);
    }
    if (bucket.count >= limit) {
      return { allowed: false, retryAfter: Math.max(1, Math.ceil((bucket.resetAt - now) / 1000)), remaining: 0 };
    }
    bucket.count++;
    return { allowed: true, remaining: limit - bucket.count, resetAt: bucket.resetAt };
  }

  return async function handleApi(req, res, url) {
    if (!secret) {
      return sendJson(res, 503, { error: 'session API unavailable' });
    }

    if (url.pathname === '/api/v1/session/challenge') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendJson(res, 405, { error: 'method not allowed' }, { allow: 'GET, HEAD' });
      }
      // Share a per-IP cap on session minting/challenges (generous for mobile carrier CGNAT,
      // tight enough to stop a single host from filling usedChallenges or rateBuckets).
      const ipRate = consumeBucket(sessionBuckets, `ch:${clientIp(req, trustProxy)}`, sessionRpm * 2);
      if (!ipRate.allowed) {
        return sendJson(res, 429, { error: 'rate limit exceeded', retryAfterSeconds: ipRate.retryAfter }, { 'retry-after': String(ipRate.retryAfter) });
      }
      const ch = issueChallenge(secret, Date.now(), powBits);
      if (req.method === 'HEAD') {
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        return res.end();
      }
      return sendJson(res, 200, ch);
    }

    if (url.pathname === '/api/v1/session') {
      if (req.method !== 'POST') {
        return sendJson(res, 405, { error: 'method not allowed' }, { allow: 'POST' });
      }
      const ipRate = consumeBucket(sessionBuckets, `s:${clientIp(req, trustProxy)}`, sessionRpm);
      if (!ipRate.allowed) {
        return sendJson(res, 429, { error: 'rate limit exceeded', retryAfterSeconds: ipRate.retryAfter }, { 'retry-after': String(ipRate.retryAfter) });
      }
      let raw;
      try { raw = await readApiJson(req); } catch (e) {
        if (e.status === 413) res.setHeader('connection', 'close');
        return sendJson(res, e.status || 400, { error: e.message });
      }
      const parsed = SessionBody.safeParse(raw);
      if (!parsed.success) {
        return sendJson(res, 400, { error: 'invalid session request' });
      }
      const now = Date.now();
      const verified = verifyChallenge(secret, parsed.data.challenge, now);
      if (!verified) {
        return sendJson(res, 400, { error: 'invalid or expired challenge' });
      }
      if (verified.difficulty < powBits) {
        return sendJson(res, 400, { error: 'challenge difficulty too low' });
      }
      if (!pruneMap(usedChallenges, now, exp => exp <= now)) {
        return sendJson(res, 503, { error: 'session API busy, retry shortly' }, { 'retry-after': '5' });
      }
      if (usedChallenges.has(verified.id)) {
        return sendJson(res, 400, { error: 'challenge already used' });
      }
      if (!verifyPow(parsed.data.challenge, parsed.data.nonce, verified.difficulty)) {
        return sendJson(res, 400, { error: 'invalid proof of work' });
      }
      usedChallenges.set(verified.id, verified.expMs);
      return sendJson(res, 200, mintSessionToken(secret, now));
    }

    if (url.pathname === '/api/v1/quote') {
      if (req.method !== 'POST') {
        return sendJson(res, 405, { error: 'method not allowed' }, { allow: 'POST' });
      }
      const auth = req.headers.authorization || '';
      const match = /^Bearer\s+(\S+)$/i.exec(auth);
      const session = match ? verifySessionToken(match[1], secret) : null;
      if (!session) {
        return sendJson(res, 401, { error: 'valid Bearer session token required' }, { 'www-authenticate': 'Bearer realm="ohmigo"' });
      }
      // Peek existing sid bucket first (without allocating) so an already-limited sid cannot burn
      // shared CGNAT IP quota on rejected retries.
      const now = Date.now();
      const existingSid = rateBuckets.get(session.sid);
      if (existingSid && existingSid.resetAt > now && existingSid.count >= quoteRpm) {
        const retryAfter = Math.max(1, Math.ceil((existingSid.resetAt - now) / 1000));
        return sendJson(res, 429, { error: 'rate limit exceeded', retryAfterSeconds: retryAfter }, { 'retry-after': String(retryAfter) });
      }
      // Generous per-IP backstop checked before allocating a new per-sid bucket, so one host with
      // many minted tokens cannot fill rateBuckets while carrier CGNAT users stay unaffected.
      const ipQuote = consumeBucket(ipQuoteBuckets, clientIp(req, trustProxy), ipQuoteRpm, now);
      if (!ipQuote.allowed) {
        return sendJson(res, 429, { error: 'rate limit exceeded', retryAfterSeconds: ipQuote.retryAfter }, { 'retry-after': String(ipQuote.retryAfter) });
      }
      const rate = consumeBucket(rateBuckets, session.sid, quoteRpm, now);
      if (!rate.allowed) {
        return sendJson(res, 429, { error: 'rate limit exceeded', retryAfterSeconds: rate.retryAfter }, { 'retry-after': String(rate.retryAfter) });
      }
      let raw;
      try { raw = await readApiJson(req); } catch (e) {
        if (e.status === 413) res.setHeader('connection', 'close');
        return sendJson(res, e.status || 400, { error: e.message });
      }
      const parsed = QuoteBody.safeParse(raw);
      if (!parsed.success) {
        return sendJson(res, 400, {
          error: 'invalid quote request',
          issues: parsed.error.issues.map(i => ({ path: i.path.join('.'), message: i.message })),
        });
      }

      const body = parsed.data;
      const ds = getDataset();
      const lang = pickLang(body.lang || 'pt');
      const t = translator(lang);
      const uniqueIds = [...new Set(body.site_ids)];
      const hasWallet = Boolean(body.tariff_ids?.length);
      const audienceSet = body.audiences?.length ? new Set(body.audiences) : null;
      const at = body.start_time ? new Date(body.start_time) : new Date();
      const unplugAt = body.unplug_at ? new Date(body.unplug_at) : null;
      const car = {
        batteryKwh: body.car.batteryKwh,
        volts: body.car.volts,
        startPct: body.car.startPct,
        targetPct: body.car.targetPct,
        acKw: body.car.acKw,
        dcKw: body.car.dcKw,
        dc10to80Minutes: body.car.dc10to80Minutes,
        curve: body.car.curve,
      };
      const pointOk = ds.pointFilter({
        connectors: body.car.connectors,
        hide: ['CHADEMO'],
        carVolts: body.car.volts,
      });

      const controller = new AbortController();
      // Listen on the response: in Node 24 IncomingMessage emits `close` when the request body
      // completes, not when the client disconnects mid-pricing.
      const onClose = () => { if (!res.writableEnded) controller.abort(); };
      res.on('close', onClose);

      let remaining = rate.remaining;
      try {
        const result = await rankingSlot(controller.signal, async () => {
          // Every wait inside the slot stops on abort: an abandoned request must not hold the
          // slot for the 25 s live-feed wait or for a shared simulation someone else asked for.
          await abortable(live.ensure(), controller.signal);
          controller.signal.throwIfAborted();
          const status = withShared(live.snapshot(), ds.siteById);
          const liveInfo = live.info();
          const monthOpts = body.month_kwh
            ? await abortable(expandMonthKwh(body.month_kwh, tariffKey, controller.signal)
              .then(month => ({ monthKwh: month }), e => { if (e.ceme) return { monthKwh: null, monthKwhLost: true }; throw e; }), controller.signal)
            : {};
          controller.signal.throwIfAborted();
          const simCache = new Map();
          const opts = {
            at,
            unplugAt,
            tariffIds: body.tariff_ids,
            shown: body.tariffs_shown,
            live: status,
            lang,
            audiences: body.audiences,
            detail: Boolean(body.detail),
            simCache,
            signal: controller.signal,
            ...monthOpts,
          };

          // Work out every site's targets first, then share one simulation budget across the
          // whole batch: one ceme-v2 call per distinct speed, at most MAX_SIMS_PER_CALL uncached
          // calls, exactly as rank() does. Sockets whose speed is past the cap are left out.
          const prepared = uniqueIds.map(siteId => {
            const site = ds.siteById.get(siteId);
            if (!site) return { siteId, found: false, sockets: [] };
            const matchingPoints = site.points.filter(p => pointOk(p, site));
            if (!matchingPoints.length) {
              return {
                siteId: site.id,
                found: true,
                operator: site.operator,
                address: site.address,
                city: site.city,
                region: site.region,
                headline: null,
                best: null,
                options: [],
                assumptions: [],
                sockets: [],
              };
            }
            const { targets, capped } = distinctSiteSockets(site, matchingPoints, status);
            return { siteId: site.id, site, targets, capped };
          });
          const allTargets = prepared.flatMap(p => p.targets ?? []);
          const budget = budgetSimulations(allTargets, car, opts);
          opts.simCache = budget.simCache;
          // Charge extra quote-bucket weight for uncached ceme-v2 simulations so cache-busting batches
          // cannot sustain 40 uncached sims on every request.
          if (budget.uncachedCalls > 4) {
            const sidBucket = rateBuckets.get(session.sid);
            if (sidBucket) {
              sidBucket.count += Math.floor(budget.uncachedCalls / 4);
              remaining = Math.max(0, quoteRpm - sidBucket.count);
            }
          }

          const sites = await Promise.all(prepared.map(async p => {
            if (!p.site) return p;
            const targets = p.targets.filter(hit => {
              const key = simulationKey(hit, car, opts);
              return !key || !budget.overCap.has(key);
            });
            const dropped = (p.capped ?? 0) + (p.targets.length - targets.length);
            const quoted = (await Promise.all(targets.map(hit => quotePoint(hit, car, opts)))).filter(Boolean);
            // The price assumes the socket's full power; where the sockets share less, the session
            // can take longer with another car on (same assumption as the MCP tools).
            if (p.site.osm?.sharedKw) {
              const shared = t('assume.sharedKw', { site: p.site.id, kw: p.site.osm.sharedKw });
              for (const q of quoted) q.assumptions.push(shared);
            }
            const ordered = quoted.sort(byBest).slice(0, MAX_SOCKETS_PER_SITE).map((q, idx) => {
              const formatted = formatQuote(q, hasWallet, audienceSet);
              // On multi-site batches keep heavy detail timelines on the site's top socket only.
              if (uniqueIds.length > 1 && idx > 0 && formatted.timeline) {
                const { timeline: _omit, ...rest } = formatted;
                return rest;
              }
              return formatted;
            });
            const top = ordered[0] ?? null;
            const assumptions = top?.assumptions ?? (targets.length && !quoted.length ? [t('err.tooLong', { hours: MAX_SESSION_HOURS, n: targets.length })] : []);
            return {
              siteId: p.site.id,
              found: true,
              operator: p.site.operator,
              address: p.site.address,
              city: p.site.city,
              region: p.site.region,
              headline: top?.headline ?? null,
              best: top?.best ?? null,
              options: top?.options ?? [],
              assumptions: dropped ? [...assumptions, t('assume.simsLeftOut', { n: dropped })] : assumptions,
              session: top?.session ?? null,
              pointId: top?.pointId ?? null,
              kw: top?.kw ?? null,
              connector: top?.connector ?? null,
              plug: top?.plug ?? null,
              dc: top?.dc ?? null,
              regime: top?.regime ?? null,
              status: top?.status ?? null,
              total: top?.total ?? null,
              opc: top?.opc ?? null,
              ...(top?.promos && { promos: top.promos }),
              ...(top?.cemeUnavailable && { cemeUnavailable: true }),
              sockets: ordered,
            };
          }));

          return {
            version: VERSION,
            generatedAt: ds.generatedAt,
            liveAgeSeconds: liveInfo.ageMs != null ? Math.round(liveInfo.ageMs / 1000) : null,
            liveFresh: liveInfo.fresh,
            lang,
            sites,
          };
        });
        return sendJson(res, 200, result, { 'x-ratelimit-remaining': String(remaining) });
      } catch (e) {
        if (e.busy) return sendJson(res, 503, { error: 'pricing queue busy, retry shortly' }, { 'retry-after': '5' });
        if (controller.signal.aborted) return;
        throw e;
      } finally {
        res.off('close', onClose);
      }
    }

    return sendJson(res, 404, { error: 'not found' });
  };
}
