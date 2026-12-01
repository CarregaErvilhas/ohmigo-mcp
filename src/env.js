// SPDX-License-Identifier: AGPL-3.0-only
// Copyright (C) 2026 Fernando Miguel and contributors. Source: https://github.com/CarregaErvilhas/ohmigo-mcp
// Numbers from environment variables. A typo must not become NaN: Node timers
// treat NaN, and any delay past MAX_TIMER_MS, as 1 ms.

export const MAX_TIMER_MS = 2 ** 31 - 1;

const warned = new Set();

// Unset or blank is the default. Anything else that isn't a number within
// [min, max] (a whole one with `integer`) is the default too, with one warning.
export function envNumber(name, def, { min = 0, max = Number.MAX_SAFE_INTEGER, integer = false, env = process.env } = {}) {
  const raw = (env[name] ?? '').trim();
  if (raw === '') return def;
  const n = Number(raw);
  if (Number.isFinite(n) && n >= min && n <= max && (!integer || Number.isInteger(n))) return n;
  if (!warned.has(name)) {
    warned.add(name);
    console.warn(`[ohmigo] ${name} must be ${integer ? 'a whole number' : 'a number'} from ${min} to ${max}, using ${def}`);
  }
  return def;
}
