// clean.js: a socket's numbers come from nap-dashboard typed, but one that
// is not a finite number never reaches quote.js or the answer.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cleanSite } from '../src/clean.js';

test('point numbers that are not finite numbers are dropped and counted', () => {
  const site = {
    id: 'EZC-AMD-00051', payment: [],
    points: [{ id: '1', kw: '50<b>', v: 400, a: { x: 1 }, napKw: Number.NaN, napPrice: 0.3, phases: 3 }],
  };
  const report = {};
  cleanSite(site, report);
  const [p] = site.points;
  assert.equal(p.kw, undefined);
  assert.equal(p.a, undefined);
  assert.equal(p.napKw, undefined);
  assert.equal(p.v, 400);
  assert.equal(p.napPrice, 0.3);
  assert.equal(p.phases, 3);
  assert.equal(report['dropped point.kw'], 1);
  assert.equal(report['dropped point.a'], 1);
});
