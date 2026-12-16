// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Fernando Miguel and contributors. Source: https://github.com/CarregaErvilhas/ohmigo-mcp
// Lightweight, in-memory commercial-use detection for the public MCP server.
//
// No authentication, no database, no disk writes, no IP processing and no raw
// user data kept in memory: sessions are keyed solely by a digest of the
// opaque `Mcp-Session-Id` header issued on `initialize` (which every compliant
// MCP Streamable HTTP client — ChatGPT, Claude, Gemini, Grok, DeepSeek,
// OpenCode, Cursor, custom SDKs — echoes automatically without provider-
// specific IP lists or CGNAT/proxy collisions). Everything lives in a bounded
// LRU map with a 24 h TTL and vanishes on restart; stateless/hostile scraping
// without sessions is handled at the edge (Cloudflare), not here.
//
// Individual drivers — including someone driving a company car for personal
// travel — stay free (`personal`). Delivered commercial turns 1..3 return full
// answers with a mandatory `licenseNotice`; turn 4+ returns `license_required`
// without running the query or pricing engine.

import { createHash } from 'node:crypto';

export const MAX_SESSIONS = 10_000;
export const SESSION_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_FREE_COMMERCIAL_TURNS = 3;

export const LICENSE_URL = {
  pt: 'https://ocarroeletrico.com/licenciamento/',
  en: 'https://ocarroeletrico.com/en/licensing/',
};

// Heuristic thresholds calibrated to avoid false positives for individual
// drivers while catching multi-site/multi-vehicle/tariff-sweep B2B usage.
export const SITE_SWEEP_THRESHOLD = 8;      // > 8 distinct canonical siteIds
export const LOCATION_SWEEP_THRESHOLD = 3;  // > 3 distinct ~40 km grid cells
export const LOCATION_CELL_DEG = 0.4;       // ~44 km N-S × ~34 km E-W in Portugal
export const VEHICLE_PROFILE_THRESHOLD = 3; // >= 3 distinct vehicle profiles
export const DETAIL_SWEEP_THRESHOLD = 2;    // list_ceme_tariffs + >= 2 detail:true without tariff_ids

// Query tools that expose `usage_context` and can declare `personal` vs `commercial`.
export const EXPLICIT_CONTEXT_TOOLS = new Set([
  'find_cheapest_charging',
  'estimate_charging_cost',
  'lookup_charger',
  'list_ceme_tariffs',
  'ev_rules_portugal',
]);

const MAX_SESSION_SITES = 32;
const MAX_SESSION_LOCATIONS = 16;
const MAX_SESSION_VEHICLES = 16;
const PRUNE_INTERVAL = 256;
const VALID_SESSION_ID = /^[\x21-\x7e]{8,128}$/;

const digest = s => createHash('sha256').update(s).digest('hex').slice(0, 32);

function vehicleCell(args) {
  if (typeof args?.battery_kwh !== 'number' || !Number.isFinite(args.battery_kwh)) return null;
  const kwh = Math.round(args.battery_kwh);
  const volts = typeof args.car_voltage === 'number' && Number.isFinite(args.car_voltage)
    ? Math.round(args.car_voltage / 100) * 100
    : '';
  return `${kwh}:${volts}`;
}

function locationCell(point) {
  if (!point || typeof point.lat !== 'number' || typeof point.lon !== 'number') return null;
  if (!Number.isFinite(point.lat) || !Number.isFinite(point.lon)) return null;
  return `${Math.round(point.lat / LOCATION_CELL_DEG)}:${Math.round(point.lon / LOCATION_CELL_DEG)}`;
}

function evaluateHeuristics(session) {
  const reasons = [];
  if (session.siteHashes.size > SITE_SWEEP_THRESHOLD) reasons.push('multi_site');
  if (session.locationHashes.size > LOCATION_SWEEP_THRESHOLD) reasons.push('multi_location');
  if (session.vehicleHashes.size >= VEHICLE_PROFILE_THRESHOLD) reasons.push('multi_vehicle');
  if (session.listedTariffs && session.detailSweeps >= DETAIL_SWEEP_THRESHOLD) reasons.push('tariff_sweep');
  return reasons;
}

export class CommercialGuard {
  constructor({ maxEntries = MAX_SESSIONS, ttlMs = SESSION_TTL_MS, now = () => Date.now() } = {}) {
    this.maxEntries = maxEntries;
    this.ttlMs = ttlMs;
    this.now = now;
    this._sessions = new Map();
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
  }

  resolveSessionKey({ sessionId } = {}) {
    if (typeof sessionId !== 'string' || !VALID_SESSION_ID.test(sessionId)) return null;
    return digest(`sid:${sessionId}`);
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
      siteHashes: new Set(),
      locationHashes: new Set(),
      vehicleHashes: new Set(),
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

  // Read-only pre-check: blocks sessions that have already exhausted their
  // 3 free commercial turns before touching dataset, live feed or ceme-v2.
  // Never mutates session state so failed/retryable calls never pollute counts.
  beforeToolCall(toolName, args = {}, reqMeta = {}) {
    const key = this.resolveSessionKey(reqMeta);
    const explicitCommercial = args?.usage_context === 'commercial';
    const explicitPersonal = args?.usage_context === 'personal';

    if (!key) {
      return {
        key: null,
        commercial: explicitCommercial,
        blocked: false,
        turn: explicitCommercial ? 1 : 0,
        maxTurns: MAX_FREE_COMMERCIAL_TURNS,
        reasons: explicitCommercial ? ['usage_context'] : [],
      };
    }

    const session = this.getSession(key);
    if (!session || session.commercialTurns < MAX_FREE_COMMERCIAL_TURNS) {
      return {
        key,
        commercial: false,
        blocked: false,
        turn: session?.commercialTurns ?? 0,
        maxTurns: MAX_FREE_COMMERCIAL_TURNS,
        reasons: [],
      };
    }

    const heuristics = evaluateHeuristics(session);
    const supportsExplicit = EXPLICIT_CONTEXT_TOOLS.has(toolName);
    const shouldBlock = explicitCommercial
      || heuristics.length > 0
      || (supportsExplicit && !explicitPersonal);

    if (!shouldBlock) {
      return {
        key,
        commercial: false,
        blocked: false,
        turn: session.commercialTurns,
        maxTurns: MAX_FREE_COMMERCIAL_TURNS,
        reasons: [],
      };
    }

    return {
      key,
      commercial: true,
      blocked: true,
      turn: session.commercialTurns + 1,
      maxTurns: MAX_FREE_COMMERCIAL_TURNS,
      reasons: heuristics.length ? heuristics : explicitCommercial ? ['usage_context'] : ['session_limit'],
    };
  }

  // Commit heuristics and commercial turn counts only after a successful answer.
  // Stores only irreversible per-session hashes — never raw coordinates or IDs.
  afterToolCall(toolName, args = {}, reqMeta = {}, outcome = {}) {
    if (outcome.ok === false) {
      return { key: null, commercial: false, blocked: false, turn: 0, maxTurns: MAX_FREE_COMMERCIAL_TURNS, reasons: [] };
    }

    const key = this.resolveSessionKey(reqMeta);
    const explicitCommercial = args?.usage_context === 'commercial';

    if (!key) {
      return {
        key: null,
        commercial: explicitCommercial,
        blocked: false,
        turn: explicitCommercial ? 1 : 0,
        maxTurns: MAX_FREE_COMMERCIAL_TURNS,
        reasons: explicitCommercial ? ['usage_context'] : [],
      };
    }

    const session = this._touchSession(key);

    if (toolName === 'list_ceme_tariffs') {
      session.listedTariffs = true;
    }
    if (toolName === 'estimate_charging_cost' || toolName === 'find_cheapest_charging') {
      const vc = vehicleCell(args);
      if (vc && session.vehicleHashes.size < MAX_SESSION_VEHICLES) {
        session.vehicleHashes.add(digest(`${key}:v:${vc}`));
      }
      if (args?.detail === true && (!Array.isArray(args.tariff_ids) || args.tariff_ids.length === 0)) {
        session.detailSweeps++;
      }
    }
    if (Array.isArray(outcome.siteIds)) {
      for (const id of outcome.siteIds) {
        if (typeof id === 'string' && id.trim() && session.siteHashes.size < MAX_SESSION_SITES) {
          session.siteHashes.add(digest(`${key}:s:${id.trim().toUpperCase()}`));
        }
      }
    }
    if (outcome.location) {
      const lc = locationCell(outcome.location);
      if (lc && session.locationHashes.size < MAX_SESSION_LOCATIONS) {
        session.locationHashes.add(digest(`${key}:l:${lc}`));
      }
    }

    const reasons = [
      ...(explicitCommercial ? ['usage_context'] : []),
      ...evaluateHeuristics(session),
    ];

    if (!reasons.length) {
      return { key, commercial: false, blocked: false, turn: session.commercialTurns, maxTurns: MAX_FREE_COMMERCIAL_TURNS, reasons: [] };
    }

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
