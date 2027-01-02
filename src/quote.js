// What a session costs at one charger, for every way the user could pay.
//
// This is where the pieces meet:
//   charging.js  -> how many kWh and minutes
//   profile.js   -> when each kWh is delivered (quarter-hour slices)
//   ceme.js      -> the energy part, from ceme-v2 (one call, all CEME tariffs,
//                   each slice priced at its own period and OMIE quarter)
//   opc.js       -> the charger operator's fee
//   offers.js    -> walk-up, operator app, eMSP and subscription prices (offers/)
//   promos.js    -> CEME promotions at this charger's network (from ceme-v2)
//   live.js      -> live status and, as a fallback, the operator fee from the NAP
//
// Each way to pay becomes one entry in `options`, tagged with a `kind`:
//   ceme         pay through a CEME card/app on MOBI.E:
//                ceme-v2's total (energy + TAR + taxes + VAT) + OPC fee + VAT on it
//   adhoc        bank card / QR at the charger, no CEME: MOBI.E's AD_HOC_PAYMENT price
//                + the region's VAT
//   direct       anything outside the CEME system: a walk-up card terminal or
//                QR, the operator's own app or subscription, a roaming app
//                (Electroverse, Elli...). From offers/ (see src/offers.js).
//   (private)    a DPC's charger (home wallbox, condominium, workplace): not
//                in the NAP and no operator, so only `ceme` options, with no
//                operator fee (privateCharger builds its site and point)
//   opc_direct   chargers outside MOBI.E (Continente, Tesla...): the NAP's
//                price for this site + the region's VAT; next to any direct
//                offers, never instead. offers/nap-notes.json can drop it,
//                or say the operator publishes it with VAT in (Tesla).
// MOBI.E and the NAP publish every price without VAT (opc.js), so each of
// these adds the VAT of the charger's region: 23 % on the mainland, less on
// Madeira and the Azores.
// New ways to pay (CEME subscriptions, eMSP flat prices) slot in as new kinds.
//
// Two summary fields:
//   headline  the CEME option shown first (the user's cheapest tariff, or the
//             cheapest popular one that needs no other contract).
//   best      the cheapest option ANYONE can pay right now: no subscription
//             fee, no other contract, not a tariff only for new sign-ups
//             (a client the CEME already has can't get it). With tariff_ids,
//             the tariffs the user listed count even with conditions, and one
//             they didn't list never does: that's a tip (notYours). Chargers
//             are ranked by it, so an IONITY whose own app beats every CEME
//             ranks where it should.
//
// `note` talks to the assistant. Where its wording only fits the assistant,
// `driverNote` says the same to the driver, for ui/results.html, which the
// driver reads with no assistant in between.

import { setImmediate as nextTurn } from 'node:timers/promises';
import { applicable, cemeOff, isCovered, MAX_RANKINGS, MAX_SIMS_PER_CALL, simulate } from './ceme.js';
import { estimateSession } from './charging.js';
import { cardPayment } from './data.js';
import { closesDuring, daysLater, siteOpen } from './hours.js';
import { idleSlices, localOffset, localTime, MAX_SESSION_HOURS, REGION_TZ, sessionProfile } from './profile.js';
import { translator } from './i18n.js';
import { limiter } from './limit.js';
import { napEurPerKwh, napFeesPlan, napPlan } from './live.js';
import { describePlan, opcCost, vatFor } from './opc.js';

const vatDrift = new Set();
function warnVatDrift(region, vat) {
  if (vatDrift.has(region)) return;
  vatDrift.add(region);
  console.warn(`VAT drift: ceme-v2 says ${vat} for ${region}, opc.js REGION_VAT says ${vatFor(region)}`);
}
import { forAudiences, isStale, napNote, offersAt, ownWalkUp, perMinuteAt } from './offers.js';
import { appliesToCustomers, promosHere, promoTips, unpricedHere, withPromos } from './promos.js';
import { forCarFields, gridOf, plugLabel } from './socket.js';

const r2 = x => Math.round(x * 100) / 100;
const r4 = x => Math.round(x * 10_000) / 10_000;
const pct = (vat, t) => t.num(r4((vat - 1) * 100), 1);

// ceme-v2 tariff ids carry the voltage as one dash-separated segment, in the
// middle ("edp-bt-cartoedp-4") or at the end ("luzigas-ceme-bt"). A tariff
// can exist twice, for low (bt) and medium (mt) voltage chargers, and the
// user doesn't care which. Dropping the voltage gives the "same tariff" key.
export const tariffKey = id => id.replace(/-(bt|mt)(?=-|$)/, '');

// The same card in another billing cycle ("edp-bt-cartoedp-8" is the
// Bi-Horário of "edp-bt-cartoedp") ends in a number. A driver who names their
// card holds one cycle of it and may not know which, so for "is this tariff
// theirs" all cycles of a card are one.
const cardKey = id => tariffKey(id).replace(/-\d+$/, '');

// But ceme-v2 numbers a card's conditional versions the same way: EDP's
// "-4" is the price for its home-electricity clients, "-6" the fleet one,
// and there is a staff price. Holding the plain card meets none of those
// conditions, so another number of the card only counts as theirs when it has
// none left to meet: no other contract (`bundle`, which eligible clears for an
// audience the user is in) and not only for new sign-ups. The exact tariff
// they named (either voltage) always counts.
function holds(tariffIds) {
  const exact = new Set((tariffIds || []).map(tariffKey));
  const cards = new Set((tariffIds || []).map(cardKey));
  return t => exact.has(tariffKey(t.id)) || (cards.has(cardKey(t.id)) && !t.bundle && !t.newCustomers);
}

export const DEFAULT_SHOWN = 3;

// Pricing thousands of sockets runs on the event loop, and everything else
// waits for it, /healthz included. So: a few rankings at once per process
// (MAX_RANKINGS, ceme.js), a short line behind them, and a turn for the loop
// every RANK_CHUNK sockets.
export { MAX_RANKINGS, MAX_SIMS_PER_CALL };
export const MAX_RANKINGS_QUEUED = 12;
export const RANK_CHUNK = 100;
const rankings = limiter({
  concurrent: MAX_RANKINGS, queued: MAX_RANKINGS_QUEUED,
  full: () => Object.assign(new Error('too many rankings'), { busy: true }),
  gone: () => new Error('the ranking was abandoned'),
});
// Runs `job` with a ranking's place. The caller takes it before searching, so a
// refused or abandoned call costs nothing. Throws { busy: true } past the line.
export const rankingSlot = (signal, job) => rankings(job, signal);

// Which CEME tariffs to price at this point, cheapest first.
//   - The user's own tariffs (cards/subscriptions they told their assistant
//     about): every one of them that applies here.
//   - Otherwise the top `shown` of ceme-v2's "popular" filter. The headline is
//     the cheapest one without conditions, so a price that needs another
//     contract (home electricity client, club member...) is never "the" price.
// The same card in two cycles often has the same price: shown once.
// The tariffs this driver can have: those for everyone, those for an
// audience they said they belong to, and any they passed in tariff_ids by its
// exact id (they have it; the plain card isn't the staff price of it). An
// audience tariff is "bundle" in ceme-v2 (being an employee is the
// condition); for someone in that audience the condition is met, so it can
// headline.
export function eligible(quotes, audiences = [], tariffIds = []) {
  const exact = new Set((tariffIds || []).map(tariffKey));
  return quotes.filter(q => forAudiences(q, audiences) || exact.has(tariffKey(q.id)))
    .map(q => q.audience ? { ...q, bundle: false } : q);
}

export function pickTariffs(quotes, point, tariffIds, shown = DEFAULT_SHOWN) {
  const ok = applicable(quotes, point);
  const best = ok.find(t => !t.newCustomers) || null;
  if (tariffIds?.length) {
    const options = ok.filter(holds(tariffIds));
    return { options, headline: options[0] || null, best, missing: !options.length };
  }
  const seen = new Set();
  const options = ok.filter(t => {
    if (!t.popular) return false;
    const k = `${t.ceme}|${t.name}|${t.totalEur}`;
    return !seen.has(k) && seen.add(k);
  }).slice(0, shown);
  const headline = options.find(t => !t.bundle && !t.newCustomers) || ok.find(t => !t.bundle && !t.newCustomers) || best;
  return { options, headline, best, missing: false, unlistedCheaper: unlistedCheaper(ok, options, best, headline) };
}

// Tariffs left out of the default list (not popular) that would cost less
// than the headline here. Plenty of drivers hold one without knowing it beats
// what they see: a CEME's tariff for its home-electricity clients, or an old
// one closed to new sign-ups that existing clients keep. Only a count goes
// out, so the answer stays short and the driver can say which card they have.
// The cheapest of all (`best`) is shown anyway as a tip, so it isn't counted;
// new-sign-up-only tariffs aren't either (a driver can't already hold one).
function unlistedCheaper(ok, options, best, headline) {
  if (!headline) return 0;
  const shown = new Set([...options, ...(best ? [best] : [])].map(t => cardKey(t.id)));
  const cards = new Set();
  for (const t of ok) {
    if (t.newCustomers || t.totalEur >= headline.totalEur) continue;
    if (!shown.has(cardKey(t.id))) cards.add(cardKey(t.id));
  }
  return cards.size;
}

// The CEME's own bill, line by line, as ceme-v2 builds it (same rounding, so
// the lines add up to its total). Euros, VAT excluded except `vatEur`:
//   energyTar   energy + network access (TAR) for the kWh; `energy` and `tar`
//               split it when the CEME publishes the split (else null)
//   iec         electricity excise tax per kWh
//   activation  EGME activation fee, once per session; `support` a CEME's
//               own per-session charge. activationStale: the CEME still
//               publishes last year's legal EGME value (egmeLegal)
//   base        sum of the lines above; vatEur the VAT on it; total = base + vatEur
// With a promotion in the total (`promoApplied`) these lines are the tariff
// without it: they won't add up to `energyEur`.
function cemeComponents(t, w) {
  const { energyTar, energy, tar, iec, activation, support, base, vatEur } = t.parts;
  return {
    energyTar, energy, tar, iec, activation, support, base, vatEur, total: t.totalEur,
    ...(t.egme_legal != null && { egmeLegal: t.egme_legal }),
    ...(t.activation_stale && { activationStale: true }),
    ...(w.final || w.energyEur !== t.totalEur ? { promoApplied: true } : {}),
  };
}

// One CEME tariff as a way to pay here: ceme-v2's energy total plus the
// operator fee with VAT, with the tariff's promotions for every customer at
// this network already in (promos.js; new-customer ones never are). An
// all-in promotion (FINAL) replaces the sum: energyEur is null and
// opcIncluded says the operator fee is inside the total.
// kwhByPeriod is there when the session crosses periods for this tariff
// (each tariff has its own cycle, so one session can cross for one and not
// for another): { VAZIO: 12.4, FORA_VAZIO: 20.1 }.
//   opc: { low, high } operator fee excl. VAT; vat: the region's multiplier;
//   kwh: the kWh billed
//   tr: the translator, for the note of a tariff billed by the session average
//   unplugLocal: when the driver said they unplug, if after charging ends
function cemeOption(t, { site, opc, vat, kwh, detail, tr, unplugLocal, feeType }) {
  const promos = promosHere(t, site).filter(appliesToCustomers);
  const w = withPromos(promos, { energyEur: t.totalEur, opc, vat, kwh });
  return {
    kind: 'ceme', label: `${t.ceme} · ${t.name}`, total: w.high,
    ...(w.low !== w.high && { low: w.low }),
    tariffId: t.id, ceme: t.ceme, name: t.name, tariffKind: t.kind, period: t.period,
    ...(t.kwhByPeriod && Object.values(t.kwhByPeriod).filter(k => k > 0).length > 1 && { kwhByPeriod: Object.fromEntries(Object.entries(t.kwhByPeriod).filter(([, k]) => k > 0)) }),
    requiresOtherContract: !!t.bundle, ...(t.audience && { audience: t.audience }), energyEur: w.energyEur,
    ...(detail && t.parts && { components: cemeComponents(t, w) }),
    // A tariff only for people who sign up now, often a dated campaign
    // (`until`: its last day). Never the headline or `best` by default.
    ...(t.newCustomers && { newCustomersOnly: true }), ...(t.valid_until && { until: t.valid_until }),
    ...(w.applied.length && { promos: w.applied.map(p => p.id), ...(w.opcPct && { opcDiscountPct: w.opcPct }), ...(w.opcEurKwh && { opcFixedEurKwhExVat: w.opcEurKwh }), ...(w.final && { opcIncluded: true }) }),
    ...(t.billing === 'MEDIA_SESSAO' && sessionBilling(t, w, detail, tr, unplugLocal)),
    // The NAP's price on a socket MOBI.E has no tariff for is in this total
    // as a fee; it may already have the energy in it (feePlan).
    ...(feeType === 'nap' && !w.final && { mayCountEnergyTwice: true }),
  };
}

// An indexed tariff the CEME bills by the session's average OMIE (ceme-v2's
// `billing: 'MEDIA_SESSAO'`, LUZiGÁS today): the plain average of the hourly
// OMIE price over every hour the car is plugged in, start to end, applied to
// every kWh. Not the load curve, where each kWh pays the OMIE of the
// quarter-hour it went in: charging at noon with OMIE at zero and staying
// plugged in overnight pays the night's average. ceme-v2 already priced the
// total that way (that's what the CEME bills) and sends the load-curve price
// beside it (`curve`); with `detail` the option carries that too
// (byLoadCurve), same operator fee and promotions, so the driver sees what
// the billing method costs. The session ends when charging does unless the
// driver said when they unplug (`unplug`, local time): the note says which.
// Without `curve`, ceme-v2 lacked the OMIE of some of those hours (not
// published yet) and priced the load curve instead.
function sessionBilling(t, w, detail, tr, unplug) {
  if (!t.curve) return { billing: 'sessionAverage', note: tr('option.sessionAverage.unknown', { ceme: t.ceme }) };
  const delta = t.curve.totalEur - t.totalEur;
  // An all-in promotion (FINAL) is one price whatever the energy: no other.
  const curve = !w.final && { total: r2(w.high + delta), energyEur: r2(w.energyEur + delta) };
  return {
    billing: 'sessionAverage', sessionOmieEurKwh: r4(t.sessionOmie.eurKwh),
    note: tr('option.sessionAverage', { ceme: t.ceme, hours: t.sessionOmie.hours, omie: tr.num(t.sessionOmie.eurKwh, 4), unplug, curve: detail && curve ? tr.num(curve.total, 2, 2) : null }),
    ...(detail && curve && { byLoadCurve: curve }),
  };
}

// The story of a session, for a driver (or a QA run) who asks how the price
// was built: when the kWh go in, and for each CEME tariff shown, the period,
// price and OMIE over time. Quarter-hours that look the same are merged into
// one run (from-to, how many quarters, their kWh): a 9-hour AC session at one
// price is one line, not 36 (~20 KB per result before). A run breaks when the
// power, the period, the price, the OMIE or the UTC offset changes, so
// indexed tariffs (OMIE every quarter) and the October repeated hour still
// show quarter by quarter.
function timeline(region, slices, tariffs, sim) {
  const local = (at, minutes = 0) => localTime(new Date(Date.parse(at) + minutes * 60_000), region);
  const runs = (items, same) => {
    const out = [];
    items.forEach((x, i) => {
      const s = slices[i];
      const row = { ...x, utcOffset: localOffset(s.at, region) };
      const last = out[out.length - 1];
      if (last && same(last, row) && last.utcOffset === row.utcOffset) {
        last.to = local(s.at, s.minutes); last.quarters++; last.kwh = r4(last.kwh + s.kwh);
      } else out.push({ from: local(s.at), to: local(s.at, s.minutes), utcOffset: row.utcOffset, quarters: 1, kwh: s.kwh, ...x });
    });
    return out;
  };
  return {
    timeZone: REGION_TZ[region] || REGION_TZ.CONT,
    omieQuartersKnown: sim.profile ? `${sim.profile.withSpot}/${sim.profile.slices}` : null,
    quarters: slices.length,
    slices: runs(slices.map(s => ({ kw: s.kw })), (a, b) => a.kw === b.kw),
    tariffs: tariffs.filter(Boolean).map(t => ({
      tariffId: t.id, label: `${t.ceme} · ${t.name}`,
      runs: runs((t.slices || []).slice(0, slices.length).map(x => ({ period: x.period, eurKwhExVat: x.final,
        ...(x.omie != null && { omieEurKwh: Math.round(x.omie * 1e5) / 1e5, omieSpot: x.omieSpot }) })),
      (a, b) => a.period === b.period && a.eurKwhExVat === b.eurKwhExVat && a.omieEurKwh === b.omieEurKwh && a.omieSpot === b.omieSpot),
    })),
  };
}

// The OPC fee plan for a point, where it came from, and what kind of price it
// is. Three prices are never the same thing (docs/02-cost-math.md):
//   opc.REGULAR       the operator's fee, energy NOT in it: added to a CEME's
//                     energy. MOBI.E's file, with the per-minute tiers.
//   opc.AD_HOC_PAYMENT the no-contract price, energy in it: its own option
//                     (adhocOption), never added to a CEME.
//   napPrice          outside MOBI.E (sem_ceme): one €/kWh, energy in.
// A MOBI.E socket missing from MOBI.E's file (mobie_sem_tarifa) only has the
// NAP's numbers, live or the dataset's copy (napFees). The NAP doesn't say
// whether they are the operator's fee or a price with the energy in it (seen
// between the two), so `type` is 'nap' and the quote says the total may count
// the energy twice. Where MOBI.E publishes an ad hoc price, the NAP's €/kWh is
// that ad hoc price, so it's never used as a fee there.
//   source: 'mobie' | 'nap' (live feed) | 'napStatic' (dataset) | null
//   type:   'opc_fee' | 'nap' | null;  adhocOnly: the NAP's price is the ad hoc
// Outside MOBI.E (sem_ceme) there's no CEME to add a fee to: the NAP's
// numbers are the whole price, typed 'outside' (lookup_charger shows them).
export function feePlan(point, live) {
  if (point.regime === 'sem_ceme') {
    const lp = live && napPlan(live.fees);
    return lp ? { plan: lp, source: 'nap', type: 'outside' } : { plan: null, source: null, type: null };
  }
  if (point.opc?.REGULAR) return { plan: point.opc.REGULAR, source: 'mobie', type: 'opc_fee' };
  if (point.opc?.AD_HOC_PAYMENT) return { plan: null, source: null, type: null, adhocOnly: true };
  const lp = live && napPlan(live.fees);
  if (lp) return { plan: lp, source: 'nap', type: 'nap' };
  const sp = napFeesPlan(point.napFees);
  if (sp) return { plan: sp, source: 'napStatic', type: 'nap' };
  return { plan: null, source: null, type: null };
}

// What each kind of price says about itself, for every answer that shows one:
// a type the code can test and a label in the user's language.
//   includesEnergy: null when nobody knows (the NAP's price on MOBI.E)
const PRICE_TYPES = {
  opc_fee: { key: 'price.opc', includesEnergy: false },
  adhoc: { key: 'price.adhoc', includesEnergy: true },
  outside: { key: 'price.outside', includesEnergy: true },
  nap: { key: 'price.nap', includesEnergy: null },
};
export const priceType = (type, t) => type && PRICE_TYPES[type]
  ? { priceType: type, priceLabel: t(PRICE_TYPES[type].key), includesEnergy: PRICE_TYPES[type].includesEnergy }
  : {};

// MOBI.E's ad hoc price, which comes without VAT like its operator fees.
// "Ad hoc" says no CEME is needed, not how you pay: at most of these chargers
// neither the NAP nor OpenStreetMap lists a card terminal, so it's done on the
// phone (QR code or website at the charger). The label says what the site's
// data says (cardPayment: data.js), and stays vague when it says nothing.
//   minutes: how long the car is plugged in (per-minute fees run until then)
function adhocOption(point, session, t, region, site, minutes = session.minutes) {
  const plan = point.opc?.AD_HOC_PAYMENT;
  if (!plan) return null;
  const vat = vatFor(region);
  const c = opcCost(plan, { kwh: session.kwh, minutes });
  const { value: card, toConfirm } = site ? cardPayment(site) : {};
  const label = card === true ? 'option.adhoc.card' : site?.osm?.qr === true ? 'option.adhoc.qr' : card === false ? 'option.adhoc.noCard' : 'option.adhoc';
  return {
    kind: 'adhoc', label: t(label),
    total: r2(c.high * vat), low: r2(c.low * vat), high: r2(c.high * vat),
    tariff: describePlan(plan, t), ...priceType('adhoc', t),
    note: [t('option.adhoc.note', { vat: pct(vat, t) }), ...(toConfirm ? [t('option.adhoc.cardToConfirm')] : [])].join('; '),
  };
}

// Direct offers at this point: kWh x the offer's price for the point's power
// band. A subscription's fee is listed, not added, since one fee covers every
// session in the month/year; a per-session fee (sessionEur) is added, and so
// is a per-minute price (eurPerMin, manual.json minuteEur) for the minutes
// plugged in, like an operator's time fee. These prices are final with mainland VAT (23 %);
// on the islands (lower VAT) nobody tells us whether they change, so we show
// them as they are and say so.
// `mine`: the card keys of the user's tariff_ids. An offer whose
// `cemeTariffs` (manual.json) names one of them is how that tariff is billed
// here, so it's the user's own price: listed, like their CEME tariffs
// (myAtlante's app has a flat price on DC, where its CEME tariff doesn't apply).
function directOptions(direct, session, t, region, mine = new Set(), minutes = session.minutes) {
  const island = region && region !== 'CONT';
  return direct.map(({ offer, eurPerKwh, eurPerMin, cashback, signupFee }) => {
    const total = r2(eurPerKwh * session.kwh + (eurPerMin ? eurPerMin * minutes : 0) + (offer.sessionEur || 0));
    const back = cashback && { pct: cashback.pct, eur: r2(total * cashback.pct / 100), spendAt: cashback.spendAt, ...(cashback.until && { until: cashback.until }) };
    return {
    kind: 'direct', offerId: offer.id, label: offer.label, provider: offer.provider, ...(offer.audience && { audience: offer.audience }),
    ...(offer.cemeTariffs?.some(k => mine.has(k)) && { listed: true, viaTariff: true }),
    total, eurPerKwh, ...(eurPerMin && { eurPerMin }), ...(offer.sessionEur && { sessionEur: offer.sessionEur }), walkUp: !!offer.walkUp, ...(offer.until && { until: offer.until }), ...(offer.priceChange && { priceChange: true }),
    subscription: offer.subscription ? { ...(offer.fee || {}), text: offer.fee ? t('option.fee', offer.fee) : t('option.feeUnknown') } : null,
    ...(back && { cashback: back }), ...(signupFee && { signupFee }),
    // What holds for every direct price (outside the CEME system, final with
    // VAT) is one note per answer (directNote), and the blog's name one entry
    // in `sources` (slim.js): here only the key, or the URL of a hand-checked
    // offer, and the date.
    source: offer.origin === 'custofinal' ? 'custofinal' : offer.source, checked: offer.checkedAt,
    ...optionNote([
      offer.walkUp && t('option.walkUp'),
      eurPerMin && t('option.minuteFee', { eur: eurPerMin, minutes: Math.round(minutes) }),
      offer.sessionEur && t('option.sessionFee', { eur: offer.sessionEur }),
      offer.until && t(offer.priceChange ? 'option.priceChange' : 'option.until', { until: offer.until }),
      back && t('option.cashback', back),
      signupFee && t('option.signupFee', signupFee),
      isStale(offer) && t('option.stale'),
      island && t('option.islandVat'),
    ]),
    stale: isStale(offer), vatUnverified: island || undefined,
    };
  }).sort((a, b) => a.total - b.total);
}
const optionNote = parts => { const note = parts.filter(Boolean).join(' '); return note ? { note } : {}; };

// A tariff the user put in tariff_ids: they have it (see eligible()), so its
// conditions stay on the option but don't keep it from `best`.
const listed = o => ({ ...o, listed: true });

// A cheaper CEME tariff than any the user listed in tariff_ids. It stays visible and says so, but it's not
// a price they can pay today, so it's never `best` (bestOption).
const notYours = (o, t) => ({ ...o, notYours: true, note: [t(o.requiresOtherContract ? 'option.notYours.contract' : 'option.notYours'), o.note].filter(Boolean).join(' ') });

export const directOptionsForTest = (direct, session, lang, region, minutes) => directOptions(direct, session, translator(lang), region, undefined, minutes);

// The part of a quote known before asking ceme-v2: the session and, for a socket
// on MOBI.E, the key of the ceme-v2 call it shares with others of its speed.
// unplugAt: when the driver unplugs, if they leave the car plugged in after
// charging. Only a later time counts (`plugged`): the idle quarters go to
// ceme-v2 as 0 kWh slices, and per-minute fees run until then. Capped at
// MAX_SESSION_HOURS from the start, like the slices.
// -> null when the session would run past MAX_SESSION_HOURS.
function planSession({ site, point }, car, { at, lang, detail = false, qa = false, unplugAt = null }) {
  const session = estimateSession(point, car, translator(lang));
  if (!(session.minutes <= MAX_SESSION_HOURS * 60)) return null;
  // The session starts at `at` (or now), to the minute so points share the
  // ceme-v2 call, and runs for `minutes`.
  const start = new Date(Math.floor((at ?? new Date()).getTime() / 60_000) * 60_000);
  const end = new Date(start.getTime() + session.minutes * 60_000);
  const until = unplugAt && new Date(Math.min(unplugAt.getTime(), start.getTime() + MAX_SESSION_HOURS * 3_600_000));
  const plugged = until && until > end ? { until, minutes: (until - start) / 60_000 } : null;
  const slices = sessionProfile(session.segments, start);
  if (plugged && slices.length) slices.push(...idleSlices(end, until));
  const key = point.regime === 'sem_ceme' ? null
    : `${site.region}|${detail || qa ? 1 : 0}|${slices.map(x => `${x.at}=${x.kwh}`).join(',') || `${start.toISOString()}=${session.kwh}`}`;
  return { session, start, slices, key, plugged, early: !!unplugAt && !plugged };
}

// A private charger connected to MOBI.E, as quotePoint takes it. A DPC (see
// docs/00-glossary.md) holds it: it isn't in the NAP and has no operator, so
// there's no fee, walk-up price or direct offer, only the user's CEME tariff
// (energy + TAR + IEC + EGME + VAT, all ceme-v2's). `level`: a home or a
// condominium is low voltage (BTN); a big workplace car park may be MT. AC
// only: a DPC with a DC charger is rare enough not to cost every assistant
// the schema for it.
// kw: the charger's power, null when the user doesn't know it (then the car's
// AC limit, assumed).
// isPublic: almost every DPC charger is private, so it isn't in MOBI.E's
// public list and a CEME app can't find it to start a session: only the
// CEME's card (RFID) works there, and tariffs without one are left out
// (cardOnly). A few DPCs mark theirs public; then the app works too.
export function privateCharger({ kw = null, level = 'BTN', region = 'CONT', isPublic = false }) {
  return {
    site: { id: 'private', private: true, public: isPublic, region },
    point: { id: 'private', private: true, kw, dc: false, level, regime: 'mobie', connector: 'T2', cable: null, opc: null },
  };
}

// ceme-v2's `access` for a tariff: CARTAO (card only), APP (app only) or
// AMBOS (card and app). A tariff that doesn't say is kept:
// better a price the driver can check than a tariff dropped on a guess.
const CARD = new Set(['CARTAO', 'AMBOS']);
const cardOnly = quotes => quotes.filter(q => q.access == null || CARD.has(q.access));

const simArgs = ({ site }, { session, start, slices }, { detail = false, qa = false, monthKwh = null, signal }) =>
  ({ kwh: session.kwh, at: start, region: site.region, profile: slices, detail: detail || qa, monthKwh, signal });

// Quotes one point. `simCache` lets a caller pricing many points share the
// ceme-v2 call: they need one per distinct charging speed. `plan`: planSession's
// result, for a caller that already has it.
//   detail: add `timeline` (when the kWh go in, and the period and price
//           over time for each tariff shown). qa: also `debug` (what went to
//           ceme-v2 and what came back).
//   monthKwhLost: the user gave month_kwh, but it couldn't be used.
//   monthKwh: { ceme-v2 tariff id: kWh the user already charged with it this
//           month }, for free-kWh promotions (see ceme.js expandMonthKwh).
// -> the quote, or null when the session would run past MAX_SESSION_HOURS.
export async function quotePoint(hit, car, opts = {}) {
  const { site, point } = hit;
  const { tariffIds, shown, live, lang, detail = false, qa = false, audiences = [], simCache = new Map(), signal } = opts;
  signal?.throwIfAborted();
  const t = translator(lang);
  const planned = opts.plan ?? planSession(hit, car, opts);
  if (!planned) return null;
  const { session, start, slices, key, plugged } = planned;
  const end = new Date(start.getTime() + session.minutes * 60_000);
  // How long the car occupies the socket: per-minute fees and opening hours.
  const out = plugged?.until ?? end, pluggedMinutes = plugged?.minutes ?? session.minutes;
  const priv = !!site.private;
  const lp = priv ? null : live?.get(site.id, point.id) ?? null;
  const base = {
    pointId: `${site.id}/${point.id}`, siteId: site.id, code: site.code,
    operator: site.operator, ...(site.operatorInferred && { operatorInferred: true }), address: site.address, city: site.city,
    lat: site.lat, lon: site.lon, region: site.region,
    kw: point.kw, ...(point.napKw !== undefined && { napKw: point.napKw }),
    // What this DC socket can give the car at its battery voltage (or a
    // 400 V car's, without it), when it's less than kw (socket.js); with the
    // car's voltage the duration already uses it.
    ...forCarFields(point, car.volts), volts: point.v ?? undefined,
    cable: point.cable ?? undefined, connector: point.connector, dc: point.dc, regime: point.regime,
    // Which plug to use, and on MOBI.E the grid (BT/MT) and its TAR: the
    // driver has to know both (socket.js).
    plug: plugLabel(point, t), ...gridOf(point, t),
    status: lp?.status ?? null,
    session: {
      kwhBilled: r2(session.kwh), kwhToBattery: r2(session.batteryKwh),
      minutes: Math.round(session.minutes), peakKw: session.peakKw, targetPct: session.targetPct,
      start: start.toISOString(), end: end.toISOString(),
      startLocal: localTime(start, site.region), endLocal: localTime(end, site.region),
      ...(plugged && { unplug: out.toISOString(), unplugLocal: localTime(out, site.region), pluggedMinutes: Math.round(pluggedMinutes) }),
    },
    assumptions: [...session.assumptions],
    options: [],
  };
  // Power from OpenStreetMap instead of the NAP (data.js): it sets the
  // duration and the price band, so the estimate says so.
  if (point.napKw !== undefined) base.assumptions.push(t('assume.osmKw', { kw: point.kw, nap: point.napKw }));
  if (site.operatorInferred) base.assumptions.push(t('assume.operatorInferred', { operator: site.operator }));
  const hours = siteOpen(site, start);
  // With two different hours, say whose is whose: "24/7 / 09:00-21:00" read
  // as one schedule. The site counts as closed when either says so (hours.js).
  const hoursText = hours.nap && hours.osm && hours.nap !== hours.osm ? t('hours.both', hours) : hours.nap ?? hours.osm;
  if (hours.open === false) base.assumptions.push(t('assume.closedAt', { hours: hoursText }));
  const closes = hours.open ? closesDuring(site, start, out) : null;
  if (closes) base.assumptions.push(t('assume.closesDuring', { hours: hoursText, at: localTime(closes, site.region), days: daysLater(start, closes, site.region), end: base.session.unplugLocal ?? base.session.endLocal }));
  if (plugged) base.assumptions.push(t('assume.unplug', { at: base.session.unplugLocal, minutes: Math.round(pluggedMinutes - session.minutes) }));
  else if (planned.early) base.assumptions.push(t('assume.unplugEarly', { end: base.session.endLocal }));
  // An offer only a CEME tariff's holders get (manual.json `holdersOnly`, e.g.
  // myAtlante Business's DC price) is left out for everyone else. So is one
  // only a company's customers can choose, known by the customer tariff they
  // hold (`customersOf`, Goldenergy's all-in plan): another plan of the same
  // company, so not how that tariff is billed.
  const mine = new Set((tariffIds || []).map(cardKey));
  const holds = ({ offer }) => (!offer.holdersOnly || offer.cemeTariffs?.some(k => mine.has(k)))
    && (!offer.customersOf || offer.customersOf.some(k => mine.has(k)));
  const direct = priv ? [] : offersAt(site, point, audiences, start).filter(holds);
  // An offer that bills per minute here too has no rate to price it with:
  // it's left out of the options, and the assumptions say so.
  const perMinute = priv ? [] : perMinuteAt(site, point, audiences, start).filter(holds);
  if (perMinute.length) base.assumptions.push(t('assume.directPerMinute', { labels: [...new Set(perMinute.map(x => x.offer.label))].join(', ') }));
  // The same sentence as an operator's time fee (below): said once.
  const minutesNote = plugged ? t('assume.perMinute.plugged', { at: base.session.unplugLocal }) : t('assume.perMinute');
  if (direct.some(x => x.eurPerMin)) base.assumptions.push(minutesNote);

  if (point.regime === 'sem_ceme') {
    // Outside MOBI.E: no CEME, the operator bills directly. The NAP has one
    // pricePerDeliveryUnit per point, without VAT like every NAP price; we
    // take it plus the region's VAT as the operator's whole €/kWh (an
    // assumption, stated) and rank it like any other price, unless
    // offers/nap-notes.json says it's wrong for this charger, or that this
    // operator publishes it with VAT in (then no VAT is added). It sits next to
    // the direct offers, not instead of them: an offer is one price for the
    // whole network, the NAP's is this site's (Tesla's vary by site).
    // When MOBI.E also lists an AD_HOC_PAYMENT price for the socket, that's
    // the same walk-up price (HighGreenPower: 0.28 in both): it says how to
    // pay (bank card / QR, no app or account) and stands in when the live
    // feed is down.
    const nap = napEurPerKwh(lp, point.napPrice);
    const vat = vatFor(base.region);
    const note = napNote(site);
    const wrong = note && !note.vatIncluded && !note.timeOfUse;
    const walkUp = !!point.opc?.AD_HOC_PAYMENT;
    base.options.push(...directOptions(direct, session, t, base.region, undefined, pluggedMinutes));
    if (nap != null && wrong) base.assumptions.push(t('assume.napWrong', { why: note.why }));
    else if (nap != null) {
      // A note's walkUp: the operator's card terminal charges the app price
      // (Tesla), so one option covers both.
      const label = note?.walkUp ? t('option.opcDirect.appOrCard', { operator: site.operator || '' })
        : walkUp ? t('option.opcDirect.walkUp', { operator: site.operator || '' })
        : site.operator ? t('option.opcDirect', { operator: site.operator }) : t('option.opcDirect.noName');
      // Tesla's NAP price is what its app shows, VAT in: adding VAT again
      // put it above Tesla's own card terminal price.
      const withVat = note?.vatIncluded ? nap : nap * vat;
      base.options.push({ kind: 'opc_direct', label, ...priceType('outside', t),
        total: r2(withVat * session.kwh), eurPerKwh: r4(withVat), eurPerKwhExVat: r4(withVat / vat),
        ...(note?.vatIncluded && { napVatIncluded: true }),
        // Tesla publishes one fixed price on the NAP, its daily peak, and no
        // public source has the hourly one: the total is a ceiling.
        ...(note?.timeOfUse && { peakPrice: true }),
        note: [note?.vatIncluded ? t('option.opcDirect.noteVatIn', { price: t.num(nap) }) : t('option.opcDirect.note', { price: t.num(nap), vat: pct(vat, t) }),
          ...(note?.timeOfUse ? [t('option.opcDirect.peak')] : [])].join('; ') });
      base.assumptions.push(note?.vatIncluded ? t('assume.napVatIn') : t('assume.napPrice', { vat: pct(vat, t) }));
      if (note?.timeOfUse) base.assumptions.push(t('assume.napTimeOfUse'));
    } else if (walkUp) {
      base.options.push(adhocOption(point, session, t, base.region, site, pluggedMinutes));
    }
    base.options.sort((a, b) => a.total - b.total);
    const first = base.options[0];
    base.total = first ? { eur: first.total, complete: true } : null;
    base.best = bestOption(base.options, null);
    base.note = t('note.outside');
    return base;
  }

  // An operator whose own walk-up price is in the offers replaces MOBI.E's
  // ad hoc price here: it's the operator's own word, and can be newer than
  // MOBI.E's file (IONITY: 0.51 €/kWh there, 0.63 with VAT, the same as its
  // own price today).
  const adhoc = priv || ownWalkUp(site, direct) ? null : adhocOption(point, session, t, base.region, site, pluggedMinutes);
  const want = detail || qa;
  if (!simCache.has(key)) simCache.set(key, simulate(simArgs(hit, planned, opts)));
  let sim;
  try {
    // Stop waiting when this caller aborts; the shared ceme-v2 call stays up for the others.
    sim = await abortable(simCache.get(key), signal);
  } catch (e) {
    if (signal?.aborted) throw e;
    if (!e.ceme) throw e;
    // ceme-v2 is down, or this server held the call back: the CEME prices
    // are missing, but the walk-up price, the direct offers and the status
    // didn't come from it. Answer with those, flagged, and never pass a
    // partial total off as complete.
    base.total = null;
    base.cemeUnavailable = true;
    if (e.refused) base.cemeHeldBack = true;
    base.note = t(e.refused ? 'note.cemeBusy' : 'note.noCeme');
    base.driverNote = t(e.refused ? 'note.cemeBusy.driver' : 'note.noCeme.driver');
    base.options.push(...(adhoc ? [adhoc] : []), ...directOptions(direct, session, t, base.region, mine, pluggedMinutes));
    base.options.sort((a, b) => a.total - b.total);
    base.best = bestOption(base.options, null);
    return base;
  }
  // A ceme-v2 without profile support priced everything at the start.
  base.assumptions.push(sim.profile
    ? t('assume.window', { from: base.session.startLocal, to: base.session.endLocal })
    : t('assume.startOnly', { from: base.session.startLocal }));
  if (opts.monthKwhLost) base.assumptions.push(t('assume.monthKwhLost'));
  if (sim.staleSince) base.assumptions.push(t('assume.cemeStale', { minutes: Math.ceil((Date.now() - sim.staleSince) / 60_000) }));
  // opc.js keeps a copy of ceme-v2's table for prices that don't go through
  // it (the ad hoc price too, below, even when no CEME tariff is shown): a
  // difference means one of the two changed alone.
  const simVat = sim.data.find(q => typeof q.vat === 'number')?.vat;
  if (simVat != null && simVat !== vatFor(base.region)) warnVatDrift(base.region, simVat);
  const byCard = priv && !site.public;
  const quotes = eligible(byCard ? cardOnly(sim.data) : sim.data, audiences, tariffIds);
  if (byCard) base.assumptions.push(t('assume.privateCard'));
  const picked = pickTariffs(quotes, point, tariffIds, shown);
  const ceme = picked.headline;
  const extras = [...(adhoc ? [adhoc] : []), ...directOptions(direct, session, t, base.region, mine, pluggedMinutes)];
  if (!ceme) {
    // None of the user's CEME tariffs prices this socket, but one of them may
    // bill it as a direct offer: then that's their total.
    const own = cheapest(extras.filter(o => o.viaTariff));
    base.total = own ? { eur: own.total, low: own.total, high: own.total, complete: true } : null;
    if (own) {
      base.note = t('note.userTariffDirect', { label: own.label });
      base.driverNote = t('note.userTariffDirect.driver', { label: own.label });
    } else {
      base.note = picked.missing ? t('note.noUserTariff') : t('note.noTariff');
      if (picked.missing) base.driverNote = t('note.noUserTariff.driver');
    }
    base.options.push(...extras);
    base.best = bestOption(base.options, null);
    return base;
  }
  if (point.level == null) base.assumptions.push(t('assume.levelUnknown'));

  const vat = ceme.vat; // the region's VAT multiplier, e.g. 1.23 on the mainland
  const { plan, source, type, adhocOnly } = priv ? { plan: null, source: null } : feePlan(point, lp);
  let opc = { low: 0, high: 0, parts: null };
  if (plan) opc = opcCost(plan, { kwh: session.kwh, minutes: pluggedMinutes });
  else if (priv) base.assumptions.push(t('assume.private'));
  else base.assumptions.push(t(adhocOnly ? 'assume.napIsAdhoc' : 'assume.noFee'));
  if (source === 'nap') base.assumptions.push(t('assume.napFee'));
  if (source === 'napStatic') base.assumptions.push(t('assume.napFeeStatic'));
  if (type === 'nap') base.assumptions.push(t('assume.napMayIncludeEnergy'));
  if (opc.low !== opc.high) base.assumptions.push(t('assume.feeRange'));
  if (plan?.time?.length && !base.assumptions.includes(minutesNote)) base.assumptions.push(minutesNote);

  const ctx = { site, opc, vat, kwh: session.kwh, detail: want, tr: t, unplugLocal: base.session.unplugLocal, feeType: type };
  const shownOpts = picked.options.map(o => cemeOption(o, ctx)).map(o => tariffIds?.length ? listed(o) : o);
  // The headline, now that promotions may have changed the order: with the
  // user's tariffs, the cheapest of them; otherwise the cheapest shown one
  // that needs no other contract (pickTariffs' pick when none qualifies).
  // Without promotions this is pickTariffs' headline: every option pays the
  // same operator fee, so the energy order is the total order.
  const head = (tariffIds?.length ? cheapest(shownOpts) : cheapest(shownOpts.filter(o => !o.requiresOtherContract && !o.newCustomersOnly)))
    ?? cemeOption(ceme, ctx);
  // complete: false when the operator fee is unknown, so the total is only
  // the energy part. Rankings put these after the complete ones.
  // With the NAP's price on a socket MOBI.E has no tariff for, the total adds
  // a number that may already have the energy in it: still ranked as complete
  // (it is the dearest reading), and flagged so nobody takes it as certain.
  base.total = { eur: head.total, low: head.low ?? head.total, high: head.total, complete: !!plan || priv,
    ...(type === 'nap' && { mayCountEnergyTwice: true }) };
  base.eurPerKwh = session.batteryKwh > 0 ? r2(head.total / session.batteryKwh) : null;
  base.headline = head;
  if (!priv) base.opc = {
    tariff: plan ? describePlan(plan, t) : null, source, ...priceType(type, t),
    eurExVat: r2(opc.high), eurWithVat: r2(opc.high * vat),
    parts: opc.parts && Object.fromEntries(Object.entries(opc.parts).map(([k, v]) => [k, r2(v.high)])),
  };
  base.options = shownOpts;
  if (picked.unlistedCheaper) base.unlistedCheaper = picked.unlistedCheaper;
  if (!base.options.some(o => o.tariffId === head.tariffId)) base.options.unshift(head);
  if (picked.best && !picked.options.some(o => o.id === picked.best.id)) {
    const b = cemeOption(picked.best, ctx);
    if (b.total < head.total) {
      const tip = { ...b, cheaperElsewhere: true };
      base.options.push(tariffIds?.length ? notYours(tip, t) : tip);
    }
  }
  // Promotions: the ones that took effect in a shown total get an assumption;
  // all of them at this network (new-customer ones, and those that lost to a
  // better one, included) are listed as tips. A notYours option's promotion
  // isn't in any price the user pays: its note discloses it. `applied` keeps
  // the tariff too: one promotion can win on one tariff and lose on another.
  const applied = new Map();
  for (const o of base.options.filter(x => !x.notYours)) {
    for (const id of o.promos || []) applied.set(id, (applied.get(id) ?? new Set()).add(o.tariffId));
  }
  const shownIds = new Set(base.options.map(o => o.tariffId));
  const tips = promoTips(applicable(quotes, point), site, { opc, vat, kwh: session.kwh, applied, shown: shownIds }, t);
  for (const p of tips) if (p.applied) base.assumptions.push(t('assume.promo', { label: p.label, until: p.until }));
  // A fixed operator price (OPC_FIXO) has no per-minute fee in it: name the
  // tariffs it holds for, and drop the sentence that says the fee is counted
  // when no price shown has it any more.
  const fixed = base.options.filter(o => o.opcFixedEurKwhExVat);
  if (fixed.length) {
    const counted = direct.some(x => x.eurPerMin) || adhoc || base.options.some(o => !o.opcFixedEurKwhExVat && !o.opcIncluded);
    if (!counted) base.assumptions = base.assumptions.filter(a => a !== minutesNote);
    base.assumptions.push(t('assume.promoOpcFixed', { tariffs: fixed.map(o => o.label).join(', ') }));
  }
  if (tips.length) base.promos = tips;
  // A promotion we can't price (promos.js) is a guess by omission: name it.
  for (const q of quotes) {
    if (shownIds.has(q.id) && unpricedHere(q, site)) base.assumptions.push(t('assume.promoUnknown', { tariff: `${q.ceme} · ${q.name}` }));
  }
  base.options.push(...extras);
  base.best = bestOption(base.options, base.total);
  base.omieSpotEurKwh = sim.omieSpot?.eurKwh ?? null;
  base.pricedAt = sim.at;
  if (want) {
    // Same order as the options the driver sees.
    const byId = new Map(sim.data.map(q => [q.id, q]));
    const shown = [...new Set(base.options.filter(o => o.kind === 'ceme').map(o => o.tariffId))].map(id => byId.get(id));
    base.timeline = timeline(base.region, slices, shown, sim);
  }
  if (qa) base.debug = { segments: session.segments, profileSent: slices, ceme: { at: sim.at, kwh: sim.kwh, profile: sim.profile ?? null, omieSpot: sim.omieSpot ?? null }, feeSource: source, feePlan: plan };
  return base;
}

// The cheapest of a list of options, the first one on a tie.
const cheapest = list => list.reduce((a, o) => (a && a.total <= o.total ? a : o), null);

// The cheapest option the driver can use now: open to anyone, or a tariff
// they listed, and never a tariff they'd have to switch to (notYours). A CEME
// option only counts when its total is complete (operator fee known).
function bestOption(options, total) {
  const open = o => !o.requiresOtherContract && !o.newCustomersOnly;
  return cheapest(options.filter(o => !o.notYours && !o.subscription && (o.listed || open(o))
    && (o.kind !== 'ceme' || total?.complete)));
}

// Statuses where a car can plug in now. "unknown" stays in (a lot of the
// network reports it), the rest are out.
const USABLE = new Set(['available', 'unknown', null]);

// Ranked by `best`. Without one (operator fee unknown, or only prices that
// need a subscription or another contract), the energy-only total goes after
// all the complete ones, and points with no price at all go last.
const sortKey = q => q.best ? q.best.total : q.total ? 1e6 + q.total.eur : Infinity;
export const byBest = (a, b) => sortKey(a) - sortKey(b);

// Waits for `promise` but stops waiting (rejects with the abort reason) when `signal` aborts.
// The shared work behind the promise keeps running for whoever else is waiting on it.
export function abortable(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) return Promise.reject(signal.reason ?? new Error('aborted'));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason ?? new Error('aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => { signal.removeEventListener('abort', onAbort); resolve(value); },
      error => { signal.removeEventListener('abort', onAbort); reject(error); },
    );
  });
}

// The charging-speed key of a socket's session: the same key means the same ceme-v2 call.
export function simulationKey(hit, car, opts = {}) {
  return planSession(hit, car, opts)?.key ?? null;
}

// The shared ceme-v2 simulation budget for callers that price many sockets themselves (rank
// and the HTTP API): one simulate() per distinct charging speed, in the order given, at most
// MAX_SIMS_PER_CALL calls that really go out (what the cache or ceme-v2 already covers is free).
// Speeds past the cap go into `overCap`, so the caller leaves those sockets out instead of
// starting more calls. An item may carry its own `plan` to avoid planning it twice.
export function budgetSimulations(items, car, opts = {}) {
  const simCache = opts.simCache ?? new Map();
  const overCap = new Set();
  const free = cemeOff();
  let calls = 0;
  for (const item of items) {
    const planned = item.plan ?? planSession(item, car, opts);
    const key = planned?.key;
    if (!key || simCache.has(key) || overCap.has(key)) continue;
    const args = simArgs(item, planned, opts);
    const covered = free || isCovered(args);
    if (!covered && calls >= MAX_SIMS_PER_CALL) { overCap.add(key); continue; }
    if (!covered) calls++;
    simCache.set(key, simulate(args));
  }
  return { simCache, overCap, uncachedCalls: calls };
}

// Ranks sites by `best` (see sortKey), one row per site (its cheapest
// point). MOBI.E and the networks outside it share one list: no network is
// preferred, the price decides. `tooLong` on the list counts the kinds of
// socket the session limit left out, among those that passed the filters;
// `nonePriced` says no socket had a quote, filters or not.
//
// In three steps, because what costs is the ceme-v2 call and what blocks is
// pricing thousands of sockets once the replies are in:
//   1. Work out every session. Duration and status are known by now, so
//      max_minutes and available_only go first: a socket they drop spends no call.
//   2. Ask for the distinct speeds, nearest first, all together (ceme.js's line
//      keeps them at MAX_CONCURRENT), up to MAX_SIMS_PER_CALL calls that really go
//      out: what the cache covers is free.
//   3. Price in chunks, with a turn for the event loop in between. Every reply
//      is in, so a chunk takes no longer than its own math.
// A socket whose speed didn't make the cap is left out (`socketsLeftOut`), and
// only that: another price can't stand in, since a reply is for its own kWh,
// spread over its own quarters, and adapting it would redo ceme-v2's math. The
// first calls always go out, so the cap never empties a ranking. With the
// breaker open or the quota spent the cap is off: those calls are refused here
// and cost nothing, so the sockets stay listed on their other prices, flagged.
// `sitesPriced`: the candidates with something left.
export async function rank(candidates, car, opts = {}) {
  const { signal } = opts;
  // One instant for the whole ranking: read per socket, a minute boundary in
  // the middle would change every session's slices.
  const at = opts.at ?? new Date();
  const shared = { ...opts, at };
  // A socket with no quote still goes through the filters, as a session just
  // past the limit: if the driver's own filters drop it, the limit didn't, and
  // the note shouldn't say it did.
  const noQuote = { tooLong: true, session: { minutes: MAX_SESSION_HOURS * 60 + 1 } };
  const todo = [];
  for (const [index, { site, points, ...dist }] of candidates.entries()) {
    for (const point of points) {
      if (todo.length % RANK_CHUNK === RANK_CHUNK - 1) { await nextTurn(); signal?.throwIfAborted(); }
      const plan = planSession({ site, point }, car, shared);
      todo.push({ site, point, dist, index, plan, status: opts.live?.get(site.id, point.id)?.status ?? null, minutes: plan ? Math.round(plan.session.minutes) : noQuote.session.minutes });
    }
  }
  const nonePriced = todo.every(x => !x.plan);
  const kept = todo.filter(x => (!opts.maxMinutes || x.minutes <= opts.maxMinutes) && (!opts.availableOnly || USABLE.has(x.status)));

  signal?.throwIfAborted();
  const { simCache, overCap } = budgetSimulations(kept, car, shared);
  // An abandoned ranking doesn't wait for a call someone else is sharing.
  await Promise.race([
    Promise.allSettled(simCache.values()),
    new Promise((_, stop) => signal?.addEventListener('abort', () => stop(signal.reason), { once: true })),
  ]);

  const toPrice = kept.filter(x => !overCap.has(x.plan?.key));
  const quotes = [];
  for (let i = 0; i < toPrice.length; i += RANK_CHUNK) {
    signal?.throwIfAborted();
    quotes.push(...await Promise.all(toPrice.slice(i, i + RANK_CHUNK).map(async x => (x.plan
      ? { ...await quotePoint(x, car, { ...shared, plan: x.plan, simCache }), ...x.dist }
      : noQuote))));
    await nextTurn();
  }
  const withSomething = new Set(toPrice.map(x => x.index));
  const lost = new Set(kept.filter(x => !withSomething.has(x.index)).map(x => x.index));
  const best = list => {
    const bySite = new Map();
    for (const q of list) {
      const cur = bySite.get(q.siteId);
      if (!cur || sortKey(q) < sortKey(cur)) bySite.set(q.siteId, q);
    }
    return [...bySite.values()].sort((a, b) => sortKey(a) - sortKey(b));
  };
  return Object.assign(best(quotes.filter(q => !q.tooLong)), { tooLong: quotes.filter(q => q.tooLong).length, nonePriced, socketsLeftOut: kept.length - toPrice.length, sitesPriced: candidates.length - lost.size });
}
