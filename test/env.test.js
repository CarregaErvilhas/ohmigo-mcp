// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { envNumber, internalHeaders, MAX_TIMER_MS } from '../src/env.js';

const read = (value, opts) => envNumber('X', 7, { ...opts, env: { X: value } });

test('envNumber takes a number within bounds, ends included', t => {
  const warn = t.mock.method(console, 'warn', () => {});
  assert.equal(read('12'), 12);
  assert.equal(read(' 1.5 '), 1.5);
  assert.equal(read('0'), 0);
  assert.equal(read('10', { max: 10 }), 10);
  assert.equal(warn.mock.callCount(), 0);
});

test('envNumber uses the default for unset or blank, quietly', t => {
  const warn = t.mock.method(console, 'warn', () => {});
  assert.equal(read(undefined), 7);
  assert.equal(read(''), 7);
  assert.equal(read('  '), 7);
  assert.equal(warn.mock.callCount(), 0);
});

test('envNumber refuses NaN, negative, huge and fractional values', t => {
  t.mock.method(console, 'warn', () => {});
  for (const bad of ['abc', '1h', 'NaN', 'Infinity', '-1', '1e999']) assert.equal(read(bad), 7, bad);
  assert.equal(read(String(MAX_TIMER_MS + 1), { max: MAX_TIMER_MS }), 7);
  assert.equal(read('1e20'), 7);
  assert.equal(read('0', { min: 1 }), 7);
  assert.equal(read('1.5', { integer: true }), 7);
});

test('envNumber warns once per variable', t => {
  const warn = t.mock.method(console, 'warn', () => {});
  const opts = { env: { ONCE: 'abc' } };
  envNumber('ONCE', 7, opts);
  envNumber('ONCE', 7, opts);
  assert.equal(warn.mock.callCount(), 1);
  assert.match(warn.mock.calls[0].arguments[0], /ONCE .* using 7/);
});

test('internalHeaders sends X-OCE-Internal only to internal HTTPS hosts when OCE_INTERNAL_SECRET is set', () => {
  const proxima = 'https://proximacentauri.ocarroeletrico.com/chargers.json';
  const archive = 'https://ohm-age.ocarroeletrico.com/v1/PT/status.json.gz';
  assert.deepEqual(internalHeaders(proxima, { env: {} }), {});
  assert.deepEqual(internalHeaders(proxima, { env: { OCE_INTERNAL_SECRET: '' } }), {});
  assert.deepEqual(internalHeaders(proxima, { env: { OCE_INTERNAL_SECRET: '   ' } }), {});

  const env = { OCE_INTERNAL_SECRET: 'secret-token' };
  assert.deepEqual(internalHeaders(proxima, { env }), { 'X-OCE-Internal': 'secret-token' });
  assert.deepEqual(internalHeaders(archive, { env }), { 'X-OCE-Internal': 'secret-token' });
  assert.deepEqual(internalHeaders(new URL('https://PROXIMACENTAURI.ocarroeletrico.com/data/sites/00.json.gz'), { env }), {
    'X-OCE-Internal': 'secret-token',
  });
  for (const other of [
    'http://proximacentauri.ocarroeletrico.com/chargers.json',
    'http://ohm-age.ocarroeletrico.com/v1/PT/status.json.gz',
    'https://proximacentauri.ocarroeletrico.com.evil.example/chargers.json',
    'https://ceme.ocarroeletrico.com/v1/tariffs',
    'https://example.invalid/chargers.json',
    'not-a-url',
  ]) {
    assert.deepEqual(internalHeaders(other, { env }), {}, other);
  }
});
