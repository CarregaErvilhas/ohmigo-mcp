// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Fernando Miguel and contributors. Source: https://github.com/CarregaErvilhas/ohmigo-mcp
// Cabo Solto — Caça aos Postos (plan_photo_trip): a round trip past chargers
// that need a photo or an answer. The planning is cabosolto/volta.js, the same
// engine the Cabo Solto site runs; this one only fetches olh'o'posto's list of
// missions and keeps it in memory. That list decides which places and questions
// there are and what they say: nothing here filters or renames them. The start
// arrives in the call and is never sent on.

import { LIMITS, MISSIONS_URL, plan, readMissions, tripAnswer } from '../cabosolto/volta.js';

const PAGE_PT = 'https://cabosolto.ocarroeletrico.com/';
const PAGE_EN = 'https://cabosolto.ocarroeletrico.com/en/';
// The list changes at most once an hour.
const TTL_MS = 60 * 60_000;
// After a failed refresh, how long the old list (or none) stands before asking
// again: a site that is down must not cost every call the whole timeout.
const RETRY_MS = 60_000;
const TIMEOUT_MS = 10_000;

let places = null; // the last good list, null before there is one
let until = 0;
let pending = null; // the download in flight, shared by concurrent calls

async function refresh() {
  try {
    const r = await fetch(MISSIONS_URL, { signal: AbortSignal.timeout(TIMEOUT_MS) });
    if (!r.ok) throw new Error(`${MISSIONS_URL}: HTTP ${r.status}`);
    const list = readMissions(await r.json());
    if (!list.length) throw new Error(`${MISSIONS_URL}: empty`); // there is always a charger without a photo
    places = list;
    until = Date.now() + TTL_MS;
  } catch (e) {
    // The last good list stands in.
    console.error('trip:', e.message);
    until = Date.now() + RETRY_MS;
  }
}

async function load() {
  if (Date.now() >= until) await (pending ??= refresh().finally(() => { pending = null; }));
  return places;
}

// For the tests: start again with nothing in memory.
export const forget = () => { places = pending = null; until = 0; };

// null when there is no list at all. `full`: it stopped at the most stops a trip
// can have, not at the time or distance.
export async function photoTrip({ lat, lon, mode, minutes, km, max_stops, skip }, lang) {
  const list = await load();
  if (!list) return null;
  const start = { lat, lon };
  const trip = plan(list, { start, mode, minutes, km, stops: max_stops, skip });
  const page = lang === 'en' ? PAGE_EN : PAGE_PT;
  return { trip: tripAnswer(trip, { start, mode, lang, page }), full: trip.stops.length >= LIMITS.stops };
}
