// Live charger status and NAP fees from MOBI.E's DATEX II status feed.
//
// The feed is one big XML file (`bytesLast` in /healthz has its size) with no
// gzip and no byte ranges (13-20 s to download). It's fetched on demand: a request that finds the copy older than
// the TTL triggers one refresh, every concurrent request shares it, and the
// next users within the TTL get it for free. A copy past the TTL is still
// good enough for a while (LIVE_MAX_STALE_SECONDS): the request answers with
// it at once, flagged stale, and the refresh runs behind it. Only with no copy,
// or one older than that, does a request wait, and only up to a budget; past
// that it answers with what there is, and the refresh carries on for whoever
// asks next. So a status can be that old, or older while the feed is down, and
// the result says so (fresh: false, and a note with its age, see outdated in
// info()).
//
// Refreshes use If-None-Match (304 with no body when unchanged) and parse the
// body as a stream, so the file never sits in memory as text. The feed is
// regenerated about every 5 minutes (ETag watched on 2026-10-31), so the TTL
// matches it: a fresher status is what users ask about, and downloads only
// happen while someone is asking (at most ~288 a day per instance). Results
// carry publishedAt, so the assistant can say how old the status is.
//
// Optionally the status comes from the AmpereArchive instead (ARCHIVE_STATUS_URL,
// the v1/<cc>/status.json.gz file its collector rewrites every minute): 1-2 MB
// of gzip instead of the 40 MB feed. The NAP stays the fallback: when the
// archive is down, malformed, or older than ARCHIVE_MAX_AGE_SECONDS (a stalled
// collector), the same refresh goes to the NAP. Unset, nothing changes.
//
// When the feed is down, failed refreshes back off (30 s, 1, 2, 5 min) instead
// of starting another full download on every request.

import { SaxesParser } from 'saxes';
import { gunzipSync } from 'node:zlib';
import { cleanId } from './clean.js';
import { envNumber, internalHeaders, MAX_TIMER_MS } from './env.js';

const URL_ = process.env.NAP_STATUS_URL || 'https://pgm.mobie.pt/integration/nap/evActualStatus';
const ARCHIVE_URL = process.env.ARCHIVE_STATUS_URL || '';
const ARCHIVE_MAX_AGE_MS = envNumber('ARCHIVE_MAX_AGE_SECONDS', 900) * 1000;
const ARCHIVE_MAX_BYTES = 32 * 1024 * 1024;
const TTL_MS = envNumber('LIVE_TTL_SECONDS', 300) * 1000;
const WAIT_MS = envNumber('LIVE_WAIT_SECONDS', 25, { max: Math.floor(MAX_TIMER_MS / 1000) }) * 1000;
const MAX_STALE_MS = envNumber('LIVE_MAX_STALE_SECONDS', 3600) * 1000;
// The NAP regenerates the feed about every 5 minutes.
const PUBLISH_MS = 6 * 60_000;

// Node's fetch adds "cache-control: no-cache" to any request carrying
// If-None-Match, and the NAP obeys it: a full 40 MB 200, never a 304. An
// explicit max-age=0 replaces that header and the 304 comes back.
export const revalidate = etag => ({ 'if-none-match': etag, 'cache-control': 'max-age=0' });

// Point ids are only unique within a site (some operators publish bare
// numbers that repeat), so entries are keyed "SITE/POINT".
export const pointKey = (siteId, pointId) => `${cleanId(siteId)}/${cleanId(pointId)}`;

// What the feed says about a socket (docs/03-live-status.md has what each
// means). It goes into answers as it is, so anything else, empty or missing
// included, becomes `other`:
// not `unknown`, which counts as usable and could send a driver to a socket
// reporting a fault under a word we've never seen.
const STATUSES = new Set(['available', 'charging', 'unknown', 'outOfOrder', 'inoperative', 'blocked', 'planned']);

// Sockets that charge one at a time (CCS + CHAdeMO on one charger): while one
// charges, the operator declares the other outOfOrder, inoperative or blocked.
// The dataset's `pair` (learned by nap-dashboard from the AmpereArchive) lists
// a socket's partners; while one of them is charging, the declared fault is
// that partner's session, so the socket reads `otherSocketCharging`: busy, not
// broken. A paired socket that is down with no partner charging stays down.
const SHARED_FROM = new Set(['outOfOrder', 'inoperative', 'blocked']);
export const SHARED = 'otherSocketCharging';

// A snapshot (LiveStatus.snapshot) whose get() applies that rule. `siteById`:
// the dataset's sites by id.
export function withShared(snap, siteById) {
  return {
    ...snap,
    get(siteId, pointId) {
      const lp = snap.get(siteId, pointId);
      if (!lp || !SHARED_FROM.has(lp.status)) return lp;
      const sid = cleanId(siteId), pid = cleanId(pointId);
      const pair = siteById.get(sid)?.points.find(p => p.id === pid)?.pair;
      if (!pair?.length || !pair.some(q => snap.get(sid, q)?.status === 'charging')) return lp;
      return { ...lp, status: SHARED, declared: lp.status };
    },
  };
}

// Parses the feed from an async iterable of byte chunks.
const MAX_NAP_BYTES = 96 * 1024 * 1024;
const MAX_XML_DEPTH = 32;
const MAX_TEXT_LEN = 1024;
const okFee = eur => Number.isFinite(eur) && eur >= 0 && eur <= 5;

export async function parseStatus(chunks) {
  const points = new Map();
  let publicationTime = null, badTime = false;
  const p = new SaxesParser({ xmlns: true });
  const stack = [];
  let text = '';
  let textOverflow = false;
  let site = null, point = null, policy = null, fee = null;
  let otherStatuses = 0;

  p.on('opentag', n => {
    stack.push(n.local);
    if (stack.length > MAX_XML_DEPTH) throw new Error('status XML too deep');
    text = '';
    textOverflow = false;
    if (n.local === 'energyInfrastructureSiteStatus') site = null;
    else if (n.local === 'refillPointStatus') point = { status: null, fees: [] };
    // The first <reference> inside a site / refill point is its own id.
    else if (n.local === 'reference') {
      if (point) point.id ??= n.attributes.id?.value;
      else site ??= n.attributes.id?.value;
    } else if (n.local === 'energyPricingPolicy') { policy = null; fee = null; }
  });
  p.on('text', t => {
    if (textOverflow) return;
    if (text.length + t.length > MAX_TEXT_LEN) { textOverflow = true; text = ''; return; }
    text += t;
  });
  p.on('closetag', n => {
    stack.pop();
    const v = textOverflow ? '' : text.trim();
    switch (n.local) {
      case 'publicationTime':
        // A time too long to keep is there but unreadable: outdated, like an impossible one.
        if (stack.length === 1 && textOverflow) { publicationTime = null; badTime = true; }
        else if (stack.length === 1 && v) { publicationTime = isoTime(v); badTime = !publicationTime; }
        break;
      case 'status':
        if (point) point.status = v;
        break;
      case 'pricingPolicy': policy = v; break;
      case 'minimumDeliveryFee': fee = v ? Number(v) : null; break;
      case 'energyPricingPolicy':
        if (point && policy && okFee(fee)) point.fees.push({ policy, eur: fee });
        break;
      case 'refillPointStatus':
        // No point id, no site id, or a slash that would make SITE/POINT
        // ambiguous: nothing to key it by.
        if (point?.id && site && !point.id.includes('/')) {
          const status = STATUSES.has(point.status) ? point.status : 'other';
          if (status === 'other') otherStatuses++;
          points.set(pointKey(site, point.id), { status, fees: point.fees });
        }
        point = null;
        break;
    }
    text = '';
  });
  let err = null;
  p.on('error', e => { err ??= e; });

  const dec = new TextDecoder();
  let bytes = 0;
  for await (const c of chunks) {
    bytes += c.length;
    if (bytes > MAX_NAP_BYTES) throw new Error('NAP status feed too large');
    p.write(dec.decode(c, { stream: true }));
    if (err) throw err;
  }
  p.close();
  if (err) throw err;
  return { publicationTime, badTime, points, otherStatuses };
}

// Parses the archive's status file (gzip or plain JSON, bytes in a Buffer):
// { publishedAt, points: { 'SITE/POINT': { s: status, f: [{ policy, eur }] } } }.
// Same output as parseStatus. Statuses go through the same allow-list, so a
// word we don't know is `other`, never read as usable.
// The feed's publication time, relayed to the assistant as publishedAt: kept
// only when it is a plain ISO 8601 date-time (and a real one), so no other
// text from the feed reaches the answer. Anything else is null, which the
// age checks treat as too old.
// The zone may be missing (then Date.parse reads it as the server's local
// time, as before), so a stalled feed's old time still counts in ageMs().
// A day that doesn't exist (02-30) is refused: Date.parse would roll it over.
const ISO_TIME = /^(\d{4})-(\d{2})-(\d{2})T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})?$/;
function isoTime(v) {
  const m = typeof v === 'string' && ISO_TIME.exec(v);
  if (!m) return null;
  const [y, mo, d] = [+m[1], +m[2], +m[3]];
  if (mo < 1 || mo > 12 || d < 1 || d > new Date(Date.UTC(y, mo, 0)).getUTCDate()) return null;
  return Number.isFinite(Date.parse(v)) ? v : null;
}

export function parseArchive(buf) {
  const raw = buf[0] === 0x1f && buf[1] === 0x8b ? gunzipSync(buf, { maxOutputLength: 64 * 1024 * 1024 }) : buf;
  const obj = JSON.parse(raw.toString('utf8'));
  if (!obj || typeof obj.points !== 'object' || obj.points === null || typeof obj.publishedAt !== 'string') {
    throw new Error('archive status: unexpected shape');
  }
  const points = new Map();
  let otherStatuses = 0;
  for (const [k, v] of Object.entries(obj.points)) {
    if (!v || typeof v !== 'object') continue;
    const slash = k.lastIndexOf('/');
    if (slash <= 0 || slash === k.length - 1) continue;
    const status = STATUSES.has(v.s) ? v.s : 'other';
    if (status === 'other') otherStatuses++;
    const fees = (Array.isArray(v.f) ? v.f : []).filter(f => f && typeof f.policy === 'string' && okFee(f.eur));
    points.set(pointKey(k.slice(0, slash), k.slice(slash + 1)), { status, fees: fees.map(f => ({ policy: f.policy, eur: f.eur })) });
  }
  return { publicationTime: isoTime(obj.publishedAt), points, otherStatuses };
}

// NAP fees -> the same plan shape as the MOBI.E tariff file (see opc.js).
// pricePerChargingTime is €/min, like MOBI.E's TIME (checked against the
// MOBI.E file: 79 % match to the cent, the rest are tiered there). NAP rounds
// to the cent and has no tiers, so the MOBI.E file wins when it has the socket.
export function napPlan(fees) {
  const plan = {};
  const add = (k, v) => { (plan[k] ||= []).includes(v) || plan[k].push(v); };
  for (const f of fees) {
    if (f.policy === 'flatRate') add('flat', f.eur);
    else if (f.policy === 'pricePerDeliveryUnit') add('energy', f.eur);
    else if (f.policy === 'pricePerChargingTime') (plan.time ||= []).push({ eur: f.eur, from: 0, to: null });
  }
  return Object.keys(plan).length ? plan : null;
}

// The dataset's copy of the NAP's fees for a socket ({ kwh, min, flat }, each
// optional, without VAT: nap-dashboard writes it for mobie_sem_tarifa sockets
// from the same feed) as a plan, like napPlan. It stands in when the live
// feed has nothing for the socket. null when there's nothing in it.
export function napFeesPlan(f) {
  if (!f) return null;
  const plan = {};
  if (f.flat != null) plan.flat = [f.flat];
  if (f.kwh != null) plan.energy = [f.kwh];
  if (f.min != null) plan.time = [{ eur: f.min, from: 0, to: null }];
  return Object.keys(plan).length ? plan : null;
}

// The NAP's €/kWh for a socket outside MOBI.E (lp: its live entry, if any).
// The live per-kWh fee wins. The static price from the dataset stands in only
// when the live feed has no fees for the socket: when it has fees and none is
// per kWh (a per-minute or flat price), the static one no longer describes it.
export function napEurPerKwh(lp, staticPrice) {
  if (!lp?.fees.length) return staticPrice;
  return lp.fees.find(f => f.policy === 'pricePerDeliveryUnit')?.eur;
}

const sleep = ms => new Promise(r => setTimeout(r, ms).unref());
// ±10 %, so two instances started together drift apart instead of
// downloading in lockstep.
const jitter = ms => ms * (0.9 + Math.random() * 0.2);
const BACKOFF_MS = [30_000, 60_000, 120_000, 300_000];
// A body cut mid-file (seen: "unclosed tag") or a reset connection is worth
// one immediate retry; an HTTP error or a refused connection is not, the
// backoff handles those.
const retryable = e => /unclosed|unexpected end|ECONNRESET|terminated|socket/i.test(`${e.message} ${e.cause?.code ?? ''}`);

export class LiveStatus {
  constructor({ ttlMs = TTL_MS, waitMs = WAIT_MS, maxStaleMs = MAX_STALE_MS, fetchImpl = fetch, archiveUrl = ARCHIVE_URL, archiveMaxAgeMs = ARCHIVE_MAX_AGE_MS } = {}) {
    this.archiveUrl = archiveUrl;
    this.archiveMaxAgeMs = archiveMaxAgeMs;
    this.source = null;
    this.archiveEtag = null;
    this.archiveError = null;
    this.ttlMs = ttlMs;
    this.waitMs = waitMs;
    this.maxStaleMs = maxStaleMs;
    this.fetch = fetchImpl;
    this.points = new Map();
    this.publicationTime = null;
    this.badTime = false;
    this.fetchedAt = null;
    this.etag = null;
    this.running = null;
    this.lastError = null;
    this.failures = 0;
    this.retryAt = 0;
    this.freshUntil = 0;
    this.bytesLast = null;
  }

  get(siteId, pointId) { return this.points.get(pointKey(siteId, pointId)) || null; }

  fresh() { return this.fetchedAt != null && Date.now() < this.freshUntil; }

  // Past the TTL, but still worth answering with rather than making someone
  // wait for the whole feed to download.
  usable() { return this.fetchedAt != null && Date.now() - this.fetchedAt < this.maxStaleMs; }

  // Makes sure a refresh is on its way when the copy is past the TTL. With a
  // usable copy the caller goes on at once; otherwise it waits up to the
  // budget. `onWait` runs once when the caller is going to wait, so the tool
  // can tell the user why.
  async ensure({ onWait } = {}) {
    if (this.fresh()) return;
    // Backing off after a failure: answer with what we have, right away.
    if (!this.running && Date.now() < this.retryAt) return;
    const refresh = this.refresh();
    if (this.usable()) return;
    onWait?.();
    await Promise.race([refresh, sleep(this.waitMs)]);
  }

  refresh() {
    if (this.running) return this.running;
    if (Date.now() < this.retryAt) return Promise.resolve();
    this.running = (async () => {
      const t0 = Date.now();
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          await this.fetchOnce();
          this.lastError = null;
          this.failures = 0;
          this.retryAt = 0;
          console.log(`[ohmigo] live (${this.source}): ${this.points.size} points, published ${this.publicationTime}, ${this.bytesLast ?? '?'} bytes, ${this.otherStatuses} unrecognised statuses, ${Date.now() - t0} ms`);
          break;
        } catch (e) {
          this.lastError = e.message;
          console.warn(`[ohmigo] live refresh attempt ${attempt} failed, keeping previous data:`, e.message);
          if (attempt === 2 || !retryable(e)) {
            const wait = BACKOFF_MS[Math.min(this.failures, BACKOFF_MS.length - 1)];
            this.failures++;
            this.retryAt = Date.now() + jitter(wait);
            break;
          }
        }
      }
      this.running = null;
    })();
    return this.running;
  }

  // The archive first when configured, the NAP when that doesn't work out.
  async fetchOnce() {
    if (this.archiveUrl) {
      try {
        await this.fetchArchive();
        this.archiveError = null;
        return;
      } catch (e) {
        this.archiveError = e.message;
        console.warn('[ohmigo] live: archive status failed, falling back to the NAP:', e.message);
      }
    }
    await this.fetchNap();
  }

  async fetchArchive() {
    const res = await this.fetch(this.archiveUrl, {
      headers: {
        ...(this.source === 'archive' && this.archiveEtag ? revalidate(this.archiveEtag) : {}),
        ...internalHeaders(this.archiveUrl),
      },
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
    let publicationTime = this.publicationTime, points = this.points, otherStatuses = this.otherStatuses, bytes = this.bytesLast;
    if (res.status === 304 && this.source === 'archive') {
      // Nothing new in the file; its age is checked below like any other.
    } else {
      if (!res.ok) throw new Error(`archive HTTP ${res.status}`);
      const chunks = [];
      let size = 0;
      for await (const c of res.body) {
        size += c.length;
        if (size > ARCHIVE_MAX_BYTES) throw new Error('archive status too large');
        chunks.push(c);
      }
      bytes = size;
      ({ publicationTime, points, otherStatuses } = parseArchive(Buffer.concat(chunks)));
      if (points.size < 1000) throw new Error(`archive: only ${points.size} points`);
    }
    // A collector that stopped leaves a file that only gets older: that's
    // what the NAP fallback is for.
    const age = Date.now() - Date.parse(publicationTime);
    if (!(age < this.archiveMaxAgeMs)) throw new Error(`archive status published ${publicationTime}, too old`);
    this.points = points;
    this.otherStatuses = otherStatuses;
    this.publicationTime = publicationTime;
    this.badTime = false; // the age check above already refused a bad one
    this.archiveEtag = res.status === 304 ? this.archiveEtag : res.headers.get('etag');
    this.bytesLast = bytes;
    this.source = 'archive';
    this.markFetched();
  }

  async fetchNap() {
    const res = await this.fetch(URL_, {
      headers: this.source === 'nap' && this.etag ? revalidate(this.etag) : {},
      redirect: 'error',
      signal: AbortSignal.timeout(120_000),
    });
    if (res.status === 304 && this.source === 'nap') { this.markFetched(); return; }
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const { publicationTime, badTime, points, otherStatuses } = await parseStatus(res.body);
    if (points.size < 1000) throw new Error(`only ${points.size} points parsed`);
    this.points = points;
    this.otherStatuses = otherStatuses;
    this.publicationTime = publicationTime;
    // A time that is there but refused (2026-02-30) says nothing about the
    // age: the data counts as outdated until a file with a real time comes.
    this.badTime = badTime;
    this.etag = res.headers.get('etag');
    this.bytesLast = Number(res.headers.get('content-length')) || null;
    this.source = 'nap';
    this.markFetched();
  }

  markFetched() {
    this.fetchedAt = Date.now();
    this.freshUntil = this.fetchedAt + jitter(this.ttlMs);
  }

  // The copy and its flags as of now, for one request. A background refresh
  // can land while the request is pricing (ceme-v2 takes a moment), and an
  // answer built on the old copy must not come out labelled fresh.
  snapshot() {
    const { points } = this, info = this.info();
    return { get: (siteId, pointId) => points.get(pointKey(siteId, pointId)) || null, info: () => info };
  }

  // How old the data itself is. publicationTime, not fetchedAt: a 304 moves
  // fetchedAt on, and a publisher that has stalled keeps answering 304 with
  // the same old file. fetchedAt only stands in if the time doesn't parse.
  ageMs() {
    if (this.fetchedAt == null) return null;
    // Never less than since we fetched it: a clock ahead of ours can't make it new.
    const published = Date.parse(this.publicationTime);
    return Date.now() - (published < this.fetchedAt ? published : this.fetchedAt);
  }

  info() {
    const ageMs = this.ageMs();
    return {
      publishedAt: this.publicationTime,
      ageMs,
      // Worth telling the user. Goes beyond !fresh for that stalled publisher:
      // the copy is fresh, what it says isn't.
      // Past the TTL with its jitter plus one publish cycle: a fresh copy can
      // carry that much age on top, so a normal one doesn't read as a stall.
      outdated: ageMs != null && (this.badTime || !this.fresh() || ageMs > this.ttlMs * 1.1 + PUBLISH_MS),
      checkedAt: this.fetchedAt && new Date(this.fetchedAt).toISOString(),
      fresh: this.fresh(),
      refreshing: !!this.running,
      points: this.points.size,
      error: this.lastError,
      failures: this.failures,
      retryAt: this.retryAt > Date.now() ? new Date(this.retryAt).toISOString() : null,
      bytesLast: this.bytesLast,
      source: this.source,
      archiveError: this.archiveError,
    };
  }
}
