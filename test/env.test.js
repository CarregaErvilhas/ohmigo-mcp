// SPDX-License-Identifier: AGPL-3.0-only
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { envNumber, MAX_TIMER_MS } from '../src/env.js';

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
