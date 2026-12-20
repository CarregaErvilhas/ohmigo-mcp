// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Fernando Miguel and contributors. Source: https://github.com/CarregaErvilhas/ohmigo-mcp
// Cabo Solto — Caça aos Postos (plan_photo_trip): a round trip past chargers
// that need a photo or an answer. The planning is cabosolto/volta.js, the same
// engine the Cabo Solto site runs; this one only fetches its two public files
// and keeps them in memory. The start arrives in the call and is never sent on.

import { CONFIRM_URL, LIMITS, missions, plan, SITES_URL, tripAnswer } from '../cabosolto/volta.js';

const PAGE_PT = 'https://cabosolto.ocarroeletrico.com/';
const PAGE_EN = 'https://cabosolto.ocarroeletrico.com/en/';
// Both files change a few times a day at most.
const TTL_MS = 60 * 60_000;
// After a failed refresh, how long the old list (or none) stands before asking
// again: a site that is down must not cost every call the whole timeout.
const RETRY_MS = 60_000;
const TIMEOUT_MS = 10_000;

let cached = null; // { until, places: null when there is no list, questions: whether they loaded }
let asks = null; // the last good questions file
let pending = null; // the download in flight, shared by concurrent calls

async function json(url, usable) {
  const r = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  const body = await r.json();
  if (!usable(body)) throw new Error(`${url}: not the list expected`);
  return body;
}

// null when a row is not what missions() reads: a broken file, like one that
// didn't load.
function build(sites, confirm) {
  try { return missions(sites, confirm); } catch (e) { console.error('trip:', e.message); return null; }
}

// A file that fails never replaces a good one: the last list stands in.
async function refresh() {
  const [sites, confirm] = await Promise.allSettled([
    json(SITES_URL, b => Array.isArray(b?.sites) && b.sites.length > 0), // every charger there is: none is an error
    json(CONFIRM_URL, b => Array.isArray(b?.rows)), // none: every question has its answer
  ]);
  for (const r of [sites, confirm]) if (r.status === 'rejected') console.error('trip:', r.reason?.message);
  let places = null, all = false;
  if (sites.status === 'fulfilled') {
    if (confirm.status === 'fulfilled') places = build(sites.value, confirm.value);
    all = !!places;
    if (all) asks = confirm.value;
    // With the last good questions, or of photos only.
    else places = build(sites.value, asks);
  }
  const until = Date.now() + (all ? TTL_MS : RETRY_MS);
  if (places) {
    cached = { until, places, questions: !!asks };
  } else {
    // A failed refresh keeps last-good places/questions; with no earlier
    // list it is a plain failure that may be retried after RETRY_MS.
    cached = {
      until,
      places: cached?.places ?? null,
      questions: cached?.questions ?? false,
    };
  }
  return cached;
}

function load() {
  if (cached && Date.now() < cached.until) return Promise.resolve(cached);
  pending ??= refresh().finally(() => { pending = null; });
  return pending;
}

// For the tests: start again with nothing in memory.
export const forget = () => { cached = asks = pending = null; };

// null when there is no list at all. `questions` false: photos only. `full`: it
// stopped at the most stops a trip can have, not at the time or distance.
export async function photoTrip({ lat, lon, mode, minutes, km, max_stops, skip }, lang) {
  const { places, questions } = await load();
  if (!places) return null;
  const start = { lat, lon };
  const trip = plan(places, { start, mode, minutes, km, stops: max_stops, skip });
  const page = lang === 'en' ? PAGE_EN : PAGE_PT;
  return { trip: tripAnswer(trip, { start, mode, lang, page }), questions, full: trip.stops.length >= LIMITS.stops };
}
