// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Fernando Miguel and contributors. Source: https://github.com/CarregaErvilhas/ohmigo-mcp
// Lightweight, in-memory commercial-use detection for the public MCP server.
//
// No authentication, no database, no disk writes, no PII: sessions are keyed
// either by the opaque `Mcp-Session-Id` header or, for stateless clients not
// behind shared AI-platform proxies (OpenAI / Anthropic), by a truncated
// SHA-256 hash of IP + User-Agent + clientInfo.name. Everything lives in a
// bounded LRU map with a 24 h TTL and vanishes on restart.
//
// Individual drivers — including someone driving a company car for personal
// travel — stay free (`personal`). Commercial turns 1..3 still return full
// answers with a mandatory `licenseNotice`; turn 4+ returns `license_required`
// without running the query or pricing engine.

import { createHash } from 'node:crypto';
import { haversineKm } from './geo.js';

export const MAX_SESSIONS = 10_000;
export const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_FREE_COMMERCIAL_TURNS = 3;

export const LICENSE_URL = {
  pt: 'https://ocarroeletrico.com/licenciamento/',
  en: 'https://ocarroeletrico.com/en/licensing/',
};

// Heuristic thresholds calibrated to avoid false positives for individual
// drivers while catching multi-site/multi-vehicle/tariff-sweep B2B usage.
export const SITE_SWEEP_THRESHOLD = 8;      // > 8 distinct siteIds targeted
export const LOCATION_SWEEP_THRESHOLD = 3;  // > 3 distant geographic searches
export const LOCATION_MIN_KM = 30;          // minimum distance to count as a new area
export const VEHICLE_PROFILE_THRESHOLD = 3; // >= 3 distinct vehicle profiles
export const DETAIL_SWEEP_THRESHOLD = 2;    // list_ceme_tariffs + >= 2 detail:true without tariff_ids

const MAX_SESSION_SITES = 32;
const MAX_SESSION_LOCATIONS = 16;
const MAX_SESSION_VEHICLES = 16;
const MAX_CLIENT_HINTS = 4_000;
const PRUNE_INTERVAL = 256;

// Published outbound IP ranges for shared cloud AI platforms (ChatGPT / Claude).
// Requests from these ranges without `Mcp-Session-Id` never fall back to an
// IP-based key, so unrelated users sharing egress IPs never collide.
const SHARED_PLATFORM_CIDRS = [
  // Anthropic Claude outbound ranges (docs.anthropic.com/en/api/ip-addresses)
  '160.79.104.0/21',
  '2607:6bc0::/48',
  // OpenAI ChatGPT-User / Actions egress ranges (openai.com/chatgpt-user.json)
  '23.98.142.176/28',
  '40.84.180.224/28',
  '13.65.240.240/28',
  '20.171.206.0/24',
  '20.171.207.0/24',
  '52.230.152.0/24',
  '4.227.36.0/25',
  '132.196.86.0/24',
  '172.182.202.0/25',
  '172.182.204.0/24',
  '172.182.207.0/25',
  '172.182.214.0/24',
  '20.15.240.64/28',
  '20.15.240.80/28',
  '20.15.240.96/28',
  '20.15.240.176/28',
  '20.15.241.0/28',
  '20.15.242.128/28',
  '20.15.242.144/28',
  '20.15.242.192/28',
  '40.83.2.64/28',
  '20.9.164.0/24',
  '20.161.76.48/28',
  '52.156.132.32/28',
  '20.65.193.16/28',
  '4.201.91.192/28',
  '4.205.245.160/28',
  '4.210.130.128/28',
  '104.210.140.128/28',
];

const SHARED_PLATFORM_UA = /\b(ChatGPT-User|OAI-SearchBot|OpenAI|Claude-User|ClaudeBot|Anthropic)\b/i;

export function normalizeIp(raw) {
  if (typeof raw !== 'string') return '';
  let ip = raw.trim();
  if (!ip) return '';
  // Bracketed IPv6 with optional port: [2001:db8::1]:443
  if (ip.startsWith('[')) {
    const end = ip.indexOf(']');
    if (end > 1) ip = ip.slice(1, end);
  } else if (/^\d+\.\d+\.\d+\.\d+:\d+$/.test(ip)) {
    ip = ip.slice(0, ip.lastIndexOf(':'));
  }
  // IPv4-mapped IPv6 address (::ffff:1.2.3.4)
  if (/^::ffff:\d+\.\d+\.\d+\.\d+$/i.test(ip)) ip = ip.slice(7);
  // Strip IPv6 zone index (%eth0)
  const zone = ip.indexOf('%');
  if (zone >= 0) ip = ip.slice(0, zone);
  return ip.toLowerCase();
}

function parseIpv4(ip) {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let out = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n < 0 || n > 255) return null;
    out = (out * 256) + n;
  }
  return out >>> 0;
}

function parseIpv6(ip) {
  if (!ip.includes(':')) return null;
  const halves = ip.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if (halves.length === 1 && left.length !== 8) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 0) return null;
  const groups = [...left, ...Array(missing).fill('0'), ...right];
  if (groups.length !== 8) return null;
  let out = 0n;
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    out = (out << 16n) | BigInt(parseInt(g, 16));
  }
  return out;
}

export function ipInCidr(rawIp, cidr) {
  const ip = normalizeIp(rawIp);
  if (!ip) return false;
  const [base, prefixStr] = cidr.split('/');
  const prefix = Number(prefixStr);
  if (!Number.isInteger(prefix) || prefix < 0) return false;
  if (base.includes(':')) {
    if (prefix > 128) return false;
    const a = parseIpv6(ip), b = parseIpv6(base.toLowerCase());
    if (a === null || b === null) return false;
    if (prefix === 0) return true;
    const shift = BigInt(128 - prefix);
    return (a >> shift) === (b >> shift);
  }
  if (prefix > 32) return false;
  const a = parseIpv4(ip), b = parseIpv4(base);
  if (a === null || b === null) return false;
  if (prefix === 0) return true;
  const mask = (~0 << (32 - prefix)) >>> 0;
  return (a & mask) === (b & mask);
}

export function isSharedPlatformIp(rawIp) {
  const ip = normalizeIp(rawIp);
  if (!ip) return false;
  return SHARED_PLATFORM_CIDRS.some(cidr => ipInCidr(ip, cidr));
}

export function isSharedPlatformUserAgent(ua) {
  return typeof ua === 'string' && SHARED_PLATFORM_UA.test(ua);
}

export function extractClientIp(req) {
  const cf = req?.headers?.['cf-connecting-ip'];
  if (typeof cf === 'string' && cf.trim()) return normalizeIp(cf);
  const xff = req?.headers?.['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) return normalizeIp(xff.split(',')[0]);
  return normalizeIp(req?.socket?.remoteAddress || '');
}

const VALID_SESSION_ID = /^[\x21-\x7e]{8,128}$/;

function validSessionId(id) {
  return typeof id === 'string' && VALID_SESSION_ID.test(id) ? id : null;
}

const hashKey = s => createHash('sha256').update(s).digest('hex').slice(0, 32);

function vehicleFingerprint(args) {
  if (typeof args?.battery_kwh !== 'number' || !Number.isFinite(args.battery_kwh)) return null;
  const kwh = Math.round(args.battery_kwh);
  const volts = typeof args.car_voltage === 'number' && Number.isFinite(args.car_voltage) ? Math.round(args.car_voltage / 100) * 100 : '';
  return `${kwh}:${volts}`;
}

function addDistantLocation(locations, point) {
  if (!point || typeof point.lat !== 'number' || typeof point.lon !== 'number') return;
  if (!Number.isFinite(point.lat) || !Number.isFinite(point.lon)) return;
  if (locations.some(p => haversineKm(p, point) < LOCATION_MIN_KM)) return;
  if (locations.length < MAX_SESSION_LOCATIONS) locations.push({ lat: point.lat, lon: point.lon });
}

const SITE_ID_PATTERN = /^[A-Z0-9]{2,6}-[A-Z0-9-]{2,}$/i;

function addSiteId(siteIds, id) {
  if (typeof id !== 'string' || !id) return;
  if (siteIds.size < MAX_SESSION_SITES) siteIds.add(id.trim().toUpperCase());
}

function evaluateHeuristics(session) {
  const reasons = [];
  if (session.siteIds.size > SITE_SWEEP_THRESHOLD) reasons.push('multi_site');
  if (session.locations.length > LOCATION_SWEEP_THRESHOLD) reasons.push('multi_location');
  if (session.vehicles.size >= VEHICLE_PROFILE_THRESHOLD) reasons.push('multi_vehicle');
  if (session.listedTariffs && session.detailSweeps >= DETAIL_SWEEP_THRESHOLD) reasons.push('tariff_sweep');
  return reasons;
}

export class CommercialGuard {
  constructor({ maxEntries = MAX_SESSIONS, ttlMs = SESSION_TTL_MS, now = () => Date.now() } = {}) {
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
    this.now = now;
    this._sessions = new Map();
    this._clientHints = new Map();
    this._writes = 0;
  }

  get size() {
    this.prune();
    return this._sessions.size;
  }

  prune() {
    const cutoff = this.now() - this.ttlMs;
    for (const [k, v] of this._sessions) {
      if (v.lastSeen <= cutoff) this._sessions.delete(k);
      else break; // Map is ordered by lastSeen (LRU)
    }
    for (const [k, v] of this._clientHints) {
      if (v.lastSeen <= cutoff) this._clientHints.delete(k);
      else break;
    }
  }

  // Remember `clientInfo.name` from `initialize` for non-shared IPs so
  // stateless clients that skip `Mcp-Session-Id` include it in their fallback key.
  // If two distinct client names initialize from the same IP + User-Agent, mark
  // the pair ambiguous so one client cannot silently hijack the other's bucket.
  noteClientInfo({ ip, userAgent, clientName } = {}) {
    if (!clientName) return;
    const normIp = normalizeIp(ip);
    if (!normIp || isSharedPlatformIp(normIp) || isSharedPlatformUserAgent(userAgent)) return;
    const name = String(clientName).slice(0, 64);
    const hintKey = hashKey(`${normIp}\0${userAgent || ''}`);
    const prev = this._clientHints.get(hintKey);
    const active = prev && this.now() - prev.lastSeen < this.ttlMs;
    const next = active && (prev.ambiguous || prev.name !== name)
      ? { name: '', ambiguous: true, lastSeen: this.now() }
      : { name, ambiguous: false, lastSeen: this.now() };
    this._clientHints.delete(hintKey);
    this._clientHints.set(hintKey, next);
    while (this._clientHints.size > MAX_CLIENT_HINTS) {
      this._clientHints.delete(this._clientHints.keys().next().value);
    }
  }

  resolveSessionKey({ sessionId, ip, userAgent = '', clientName = '' } = {}) {
    const sid = validSessionId(sessionId);
    if (sid) return `sid:${sid}`;
    const normIp = normalizeIp(ip);
    if (!normIp) return null;
    if (isSharedPlatformIp(normIp) || isSharedPlatformUserAgent(userAgent)) return null;
    let client = clientName;
    if (!client) {
      const hintKey = hashKey(`${normIp}\0${userAgent}`);
      const hint = this._clientHints.get(hintKey);
      if (hint && this.now() - hint.lastSeen < this.ttlMs) client = hint.name;
    }
    return `fp:${hashKey(`${normIp}\0${userAgent}\0${client}`)}`;
  }

  getSession(key) {
    if (!key) return null;
    const entry = this._sessions.get(key);
    if (!entry) return null;
    if (this.now() - entry.lastSeen >= this.ttlMs) {
      this._sessions.delete(key);
      return null;
    }
    entry.lastSeen = this.now();
    this._sessions.delete(key);
    this._sessions.set(key, entry);
    return entry;
  }

  _touchSession(key) {
    const existing = this.getSession(key);
    if (existing) return existing;
    const ts = this.now();
    const entry = {
      createdAt: ts,
      lastSeen: ts,
      commercialTurns: 0,
      siteIds: new Set(),
      locations: [],
      vehicles: new Set(),
      listedTariffs: false,
      detailSweeps: 0,
    };
    this._sessions.set(key, entry);
    if (++this._writes % PRUNE_INTERVAL === 0) this.prune();
    while (this._sessions.size > this.maxEntries) {
      this._sessions.delete(this._sessions.keys().next().value);
    }
    return entry;
  }

  beforeToolCall(toolName, args = {}, reqMeta = {}) {
    const key = this.resolveSessionKey(reqMeta);
    const explicitCommercial = args?.usage_context === 'commercial';
    const explicitPersonal = args?.usage_context === 'personal';

    // Ephemeral call (e.g. shared OpenAI/Anthropic proxy without Mcp-Session-Id):
    // never collide across users, but still honour an explicit commercial flag.
    if (!key) {
      if (explicitCommercial) {
        return { key: null, commercial: true, blocked: false, turn: 1, maxTurns: MAX_FREE_COMMERCIAL_TURNS, reasons: ['usage_context'] };
      }
      return { key: null, commercial: false, blocked: false, turn: 0, maxTurns: MAX_FREE_COMMERCIAL_TURNS, reasons: [] };
    }

    const session = this._touchSession(key);

    // Record pre-execution signals from arguments.
    if (toolName === 'list_ceme_tariffs') {
      session.listedTariffs = true;
    }
    if (toolName === 'estimate_charging_cost' || toolName === 'find_cheapest_charging') {
      const vp = vehicleFingerprint(args);
      if (vp && session.vehicles.size < MAX_SESSION_VEHICLES) session.vehicles.add(vp);
      if (args?.detail === true && (!Array.isArray(args.tariff_ids) || args.tariff_ids.length === 0)) {
        session.detailSweeps++;
      }
      if (toolName === 'estimate_charging_cost') {
        if (typeof args.point_id === 'string' && args.point_id.includes('/')) {
          addSiteId(session.siteIds, args.point_id.split('/')[0]);
        } else if (typeof args.site === 'string' && SITE_ID_PATTERN.test(args.site.trim())) {
          addSiteId(session.siteIds, args.site);
        }
      }
    }
    if ((toolName === 'find_cheapest_charging' || toolName === 'find_chargers') && typeof args?.lat === 'number' && typeof args?.lon === 'number') {
      addDistantLocation(session.locations, { lat: args.lat, lon: args.lon });
    }

    const reasons = [];
    if (explicitCommercial) reasons.push('usage_context');
    reasons.push(...evaluateHeuristics(session));

    // Once a session has exhausted its 3 free commercial turns, subsequent calls
    // remain blocked unless explicitly marked `personal` with no B2B heuristic.
    const alreadyExhausted = session.commercialTurns >= MAX_FREE_COMMERCIAL_TURNS && !explicitPersonal;
    const isCommercial = reasons.length > 0 || alreadyExhausted;
    if (!isCommercial) {
      return { key, commercial: false, blocked: false, turn: session.commercialTurns, maxTurns: MAX_FREE_COMMERCIAL_TURNS, reasons: [] };
    }

    const nextTurn = session.commercialTurns + 1;
    const blocked = nextTurn > MAX_FREE_COMMERCIAL_TURNS;
    // Do not increment session.commercialTurns until afterToolCall confirms a
    // non-error answer was delivered, so retryable errors never burn allowance.
    return {
      key,
      commercial: true,
      blocked,
      turn: nextTurn,
      maxTurns: MAX_FREE_COMMERCIAL_TURNS,
      reasons: reasons.length ? reasons : ['session_limit'],
    };
  }

  afterToolCall(toolName, args = {}, reqMeta = {}, outcome = {}, priorDecision = null) {
    // Failed / error tool calls never consume a commercial turn.
    if (outcome.ok === false) return { ...(priorDecision ?? {}), commercial: false, blocked: false };
    const key = priorDecision?.key ?? this.resolveSessionKey(reqMeta);
    if (!key) return priorDecision;
    const session = this.getSession(key);
    if (!session) return priorDecision;

    if (Array.isArray(outcome.siteIds)) {
      for (const id of outcome.siteIds) addSiteId(session.siteIds, id);
    }
    if (outcome.location) {
      addDistantLocation(session.locations, outcome.location);
    }

    if (priorDecision?.commercial) {
      session.commercialTurns++;
      const blocked = session.commercialTurns > MAX_FREE_COMMERCIAL_TURNS;
      return { ...priorDecision, turn: session.commercialTurns, blocked };
    }

    const reasons = evaluateHeuristics(session);
    if (!reasons.length) return priorDecision;

    session.commercialTurns++;
    const blocked = session.commercialTurns > MAX_FREE_COMMERCIAL_TURNS;
    return {
      key,
      commercial: true,
      blocked,
      turn: session.commercialTurns,
      maxTurns: MAX_FREE_COMMERCIAL_TURNS,
      reasons,
    };
  }
}
