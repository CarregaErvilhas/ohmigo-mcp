// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Fernando Miguel and contributors. Source: https://github.com/CarregaErvilhas/ohmigo-mcp
// The outdoor game (plan_photo_trip): a round trip past chargers that need a
// photo or an answer. The planning is brand/volta.js, the same file the pages
// of Postos PT and olh'o'posto run; this one only fetches its two public files
// and keeps them in memory. The start arrives in the call and is never sent on.

import { CONFIRM_URL, missions, plan, SITES_URL, tripAnswer } from '../brand/volta.js';

const PAGE = 'https://postos.ocarroeletrico.com/volta.html';
// Both files change a few times a day at most.
const TTL_MS = 60 * 60_000;
// After a failed refresh, how long the old list stands before asking again.
const RETRY_MS = 60_000;
const TIMEOUT_MS = 10_000;

let cached = null; // { until, places, questions: whether the questions loaded }
let pending = null; // the download in flight, shared by concurrent calls

// `list`: the array the file is about. A reply without it (or with none) is a
// broken file, not news: it must not replace a good list for an hour.
async function json(url, list) {
  const r = await fetch(url, { signal: AbortSignal.timeout(TIMEOUT_MS) });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  const body = await r.json();
  if (!Array.isArray(body?.[list]) || !body[list].length) throw new Error(`${url}: no ${list}`);
  return body;
}

async function refresh() {
  const [sites, confirm] = await Promise.allSettled([json(SITES_URL, 'sites'), json(CONFIRM_URL, 'rows')]);
  for (const r of [sites, confirm]) if (r.status === 'rejected') console.error('trip:', r.reason?.message);
  if (sites.status === 'rejected') {
    if (!cached) throw sites.reason;
    cached.until = Date.now() + RETRY_MS;
    return cached;
  }
  // Without the questions there is still a trip, of photos only.
  const questions = confirm.status === 'fulfilled';
  cached = { until: Date.now() + (questions ? TTL_MS : RETRY_MS), places: missions(sites.value, questions ? confirm.value : null), questions };
  return cached;
}

function load() {
  if (cached && Date.now() < cached.until) return Promise.resolve(cached);
  pending ??= refresh().finally(() => { pending = null; });
  return pending;
}

// For the tests: start again with nothing in memory.
export const forget = () => { cached = null; };

// Throws when there is no list at all. `questions` false: photos only.
export async function photoTrip({ lat, lon, mode, minutes, km, max_stops, skip }, lang) {
  const { places, questions } = await load();
  const start = { lat, lon };
  const trip = plan(places, { start, mode, minutes, km, stops: max_stops, skip });
  return { trip: tripAnswer(trip, { start, mode, lang, page: PAGE }), questions };
}
