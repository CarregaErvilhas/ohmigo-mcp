# 05 — The dataset

"The dataset" is the slow-changing half of the data: where each charger is, its plugs, power and voltage level, how the site lets you pay, and the operator fees from MOBI.E's tariff file. It's one JSON file, served gzipped (the URL is `DEFAULT_URL` in `src/data.js`).

It is Postos PT's network model: the site at postos.ocarroeletrico.com reads the same file for what it shows about each charger, and checks on every refresh that it does (`scripts/model_parity.py` there). So a fix to how a charger's power, fees or regime are worked out goes into Postos PT, once, and both see it.

What's **not** in it: live status (changes by the minute, see [03](03-live-status.md)), CEME prices (ceme-v2's job), and operator direct offers (`offers/`, see [04](04-operator-offers.md)).

## Where it comes from

```
 02:49, 08:49, 14:49 and 20:49 UTC, Postos PT's refresh.yml
   │  downloads the NAP static XML and MOBI.E's tariff CSV
   │  runs its pipeline (including the OpenStreetMap dump), then scripts/ohmigo_dataset.py
   │  checks it, and uploads it with the site's data as the "network" Actions artifact
   ▼
 Postos PT's publishing workflow
   │  uploads the newest one to a public R2 bucket
   ▼
 https://proximacentauri.ocarroeletrico.com/chargers.json     (Cloudflare R2, behind its CDN)
   │
   ▼
 ohmigo: loaded at boot, re-checked every hour
```

The builder lives in Postos PT because that's where the raw files and the pipeline already are. ohmigo only downloads the result. The file also carries `planned`, the sites under construction that olh'o'posto reads; ohmigo ignores it.

## Checking every hour

The server can run for weeks without a restart, so it needs a way to notice a new file. Every hour (`DATASET_CHECK_HOURS`) it asks the CDN "has this changed?", sending the `ETag` of the copy it has:

- **Unchanged** (most checks): it answers `304 Not Modified`, a few hundred bytes, and nothing else happens.
- **Changed** (up to four times a day): the server downloads the new file, checks it, and swaps it in. Requests already running finish on the old copy.
- **Failed** (host down, bad file): the server keeps the copy it has and tries again an hour later.
- **Refused** (a file that downloaded fine but looks broken): the server keeps the copy it has, logs why, and `/healthz` lists `dataset: last update refused` until a later file passes.

### What counts as a broken file

A downloaded file replaces a good one with nobody looking, so `Dataset.load` (`src/data.js`) holds it to more than "right schema, some sites":

- at most `MAX_DATASET_BYTES`, so a runaway download can't fill memory;
- at least `MIN_SITES` sites, even at boot, when there's nothing to compare with: a near-empty file fails the boot instead of serving;
- on a reload, at least `MIN_RATIO` of the sites and of the points of the copy in memory, so a truncated file can't swap thousands of chargers for a handful. The ratio matches AmpereArchive's collector.

A local file (`DATASET_PATH`, `data/chargers.json`) skips the floor and the ratio: tests and development use small ones on purpose.

So new data shows up at most an hour after each refresh, for almost no traffic: most checks are a 304. `/healthz` reports `dataset: older than 2 days` when the refreshes have stopped.

## The format

Postos PT writes this file, and its [`docs/network-model.md`](https://github.com/CarregaErvilhas/nap-dashboard/blob/main/docs/network-model.md) is the producer's spec: how each block is built, joined and guarded. This section is the consumer's side: the fields ohmigo reads and what it does with them. When the two disagree, the producer is right and this page is stale.

```json
{
  "schema": 2,
  "generatedAt": "2026-10-28T16:55:50+00:00",
  "sites": [{
    "id": "IOY-ALB-00019", "code": "ALB-00019",
    "lat": 40.6779, "lon": -8.472228, "region": "CONT",
    "city": "Albergaria-a-Velha", "address": "...",
    "operator": "IONITY GmbH", "operatorId": "IONY", "website": "https://ionity.eu",
    "payment": ["apps", "rfid"],
    "name": "IONITY Albergaria", "hours": "24/7", "phone": "...",
    "locationDescription": "Parque Exterior",
    "osm": { "name": "IONITY Albergaria", "brand": "IONITY", "operator": "IONITY",
             "openingHours": "24/7", "access": "yes", "parkingFee": "no",
             "payment": ["app", "membership_card"], "cards": false,
             "phone": "...", "manufacturer": "Tritium", "capacity": 4 },
    "points": [{
      "id": "ALB-00019-01", "kw": 350, "a": 500, "cable": true,
      "connector": "CCS", "dc": true, "phases": null,
      "level": "MT", "regime": "mobie", "v": 1000, "napV": 920,
      "opc": { "REGULAR": { "energy": [0.51], "time": [{ "eur": 0.0813, "from": 60, "to": 560 }] },
               "AD_HOC_PAYMENT": { "energy": [0.51] } }
    }]
  }]
}
```

- `region`: `CONT`, `MAD` or `AZO`; it decides VAT and off-peak hours in ceme-v2.
- `connector`: the plug (`CCS`, `T2`...). The NAP leaves some blank, which arrives as the text `"nan"`; `src/clean.js` turns it into `null`.
- `v`, `a`: the connector's voltage (V) and max current (A): the operator's declaration on the NAP, or OpenStreetMap's where it corrects it (below). Optional: datasets built before Postos PT published them have neither, and then ohmigo ignores `min_voltage` and says so. Mostly declared, not measured: some DC sockets carry a placeholder (750 or 600 V), which is why every answer filtered by voltage carries a sentence saying so.
- `cable`: `true` when the cable is fixed to the charger, `false` when it's a socket and the driver brings their own (the NAP's `connectorFormat`).
- `operator`, `operatorId`: as the NAP publishes them, or, where the NAP has neither, inferred by Postos PT from the operator code in the sockets' EVSE ids, with `operatorSrc: 'evse'`. `src/lookup.js` turns that into `operatorInferred` when it loads the file (see [01](01-how-it-works.md#finding-the-charger-the-user-means)).
- `name`, `hours`, `locationDescription`, `phone` (site): the operator's name for the site ("Auchan Cascais"), its opening hours (Postos PT converts the NAP's DATEX II into OpenStreetMap's `opening_hours` syntax, so `src/hours.js` reads both sources the same way), where the charger is in the car park ("Parque Coberto - Piso -1") and the operator's phone. Each is there only when the NAP has it.
- `napKw`, `napV`, `napA`, `napCable` (point): present only where OpenStreetMap corrected the NAP. The community reads kW/V/A off the charger's plate (the OSM socket of the same plug type at the site with the nearest power), so they are usually more right than the NAP's declaration (DC sockets declaring a 750 V placeholder, powers that V×I can't give), and Postos PT puts them in `kw`/`v`/`a`/`cable`, keeping the NAP's value here (`null` when the NAP declared none). Filters, the session duration and the price band all use the corrected value, and every answer that does says so. Postos PT ignores an OSM number that isn't believable (out of range, or too far from a believable NAP value: `osm_tags.sane_osm` there). The point's `osm` (what OSM said, where it differs from the NAP) is in the file too; `src/clean.js` drops it on load, since nothing here reads it.
- `osmSame` (point): the fields (`kw`, `v`, `a`) where OpenStreetMap agrees with the NAP. With `napA`, it tells a value checked on the charger from one only the operator declared: `src/data.js` turns it into `ampsSource` (`osm` or `nap`), which every `kwAt400V`/`kwForCar` carries. Optional: older files don't have it, and then every current not corrected by OSM reads as `nap`.
- `level`: the voltage level of the site's grid connection (`BTN`, `BTE`, `MT`), which picks the BT or MT version of each CEME tariff. Not the socket's voltage (that's `v`).
- `regime`: `mobie` (on MOBI.E, fee in the file), `mobie_sem_tarifa` (on MOBI.E, missing from the file; ohmigo uses the NAP's price, live or `napFees`), `sem_ceme` (outside MOBI.E).
- `opc`: the plans described in [02](02-cost-math.md), in MOBI.E's raw form, per-minute tiers included.
- `napFees` (point, `mobie_sem_tarifa` only): the NAP's fees for the socket, `{ "kwh", "min", "flat" }`, each optional, € without VAT. Optional: an older file without it prices those sockets from the live feed alone. `clean.js` keeps only sane numbers. It may already include the energy ([02](02-cost-math.md) says how ohmigo handles that).
- `issues` (point): what Postos PT's NAP-only checks found on this socket (`tensao_placeholder`: a 750/600 V placeholder on a DC connector; `trifasico_sem_3p`: declared three-phase with single-phase voltage and power). Optional. ohmigo doesn't read it yet: an answer that used it would need its sentences in `src/i18n.js` and an evals run.
- `osm`: what OpenStreetMap has for the site, joined by the MOBI.E code in its `ref` tag (only when the OSM element is within 1 km of the NAP's coordinates). Optional, and so is every field in it: `name`, `brand`, `operator`, `openingHours`, `location` (`underground`...), `access`, `parkingFee`, `maxstay`, `level` (floor), `covered`, `indoor`, `phone`, `email`, `manufacturer`, `model`, `hardware`, `capacity` (cars at once), `payment` (the `payment:*`/`authentication:*` methods tagged yes) `cards` and `qr` (true/false when OSM says whether there is a bank card terminal or a QR code at the charger; `cards` false is its mappers' default, none known) and `payAsks` (what someone still has to check about it: `card`, `terminal`, `qr`). `cardPayment` in `src/data.js` reads them: the NAP's `payment` can't tell a terminal from a QR code, so a card there makes a question, never a yes. Its `brand`/`operator` are often the chargers' owner or the shop they're at (Lidl owns its chargers, Galp operates them), not the OPC that bills the fee (that's the site's `operator`). `lookup_charger` searches it and shows it ([01](01-how-it-works.md)). `hardware` lists every charger mapped at the site ("Alpitronic HYC_150", "Efacec QC45"), most common first; `manufacturer`/`model` are only the commonest one, kept for older readers. `src/clean.js` keeps only the fields the code or a driver uses: `payment` stays in the file but never reaches an answer; `hardware` (or, from an older file, `manufacturer` + `model`) reaches `lookup_charger`, which also finds a site by it ("Alpitronic Porto"). `wheelchair` (yes / limited / no: can a wheelchair user reach the charger), `sharedKw` (the total a charger gives when its sockets share it: with another car plugged in, each gets less; `lookup_charger` says so) and `oldRefs` + `oldOperator` (the codes and operator the site had before: the old sticker may still be on the charger, so `lookup_charger` and `estimate_charging_cost` find the site by them and say the operator changed). `fixme` (the community's open questions, "Verificar se aceita pagamento com cartão bancário") reaches `lookup_charger` trimmed and capped in number, with a note to present them as things to check on site, never as facts, and to send whoever checks to the mappers' Telegram group (`FIXME_FEEDBACK` in `src/i18n.js`).
- `models`: the charger models at the site, from Alexandre Moleiro's list of chargers used in Portugal, which Postos PT joins to the OSM `hardware` (`scripts/charger_models.py` there). Each has a `name` and `variants`, the versions of that model that fit the site's sockets: `totalKw`, `maxV`, `maxA`, `acKw`, and `cars`, `[[cars plugged in, kW each at 400 V, kW each at 800 V], ...]` (null where the list has no figure, as for 800 V on a 500 V charger). A socket's `model` is its index into `models`, when Postos PT could tell which charger the socket is. `src/socket.js` (`chargerSpec`) reads the lowest figure of the versions, and `kwForCar` uses it (see [02](02-cost-math.md)); `lookup_charger` and `find_chargers` show it as `chargerModels`, with a note to credit the list.
- `photos` (per site) and `models[].photo`: photos to recognise the charger. `src` is a thumbnail, always a direct link to olh'o'posto's, never a copy (including OSM `panoramax=` refs pointing to our federated Panoramax): its static link on `pictures.ocarroeletrico.com`, or its thumbnail on `panoramax.ocarroeletrico.com`. `cleanPhotos` in `src/clean.js` accepts only those two and drops any other `src`. Without `src`, `page` is only a link (Mapillary). Each carries `credit`, `license`, `page` (the original) and maybe `taken`. A site's photos are of that site (from olh'o'posto or put on OpenStreetMap by the community, deduped by Postos PT when the same federated Panoramax photo appears in both); a model's is another charger of the same model, and the note tells the assistant never to call it this one. `stationAreas[].photos` (same shape) are olh'o'posto's «Local» photos, of the location as a whole (the way in, the overview), main first. `locationsOf` keeps up to `PHOTOS_MAX` (`src/clean.js`) per location, and lookup_charger lists them in a site's `photos` with `kind: "location"` and the location's name, after the site's own.
- `underground` (`osm` | `nap`): the site is in an underground car park, as OpenStreetMap or the operator's description on the NAP says. There may be no mobile signal, and the note tells the assistant to say so.
- `osm.checkDate`: the last time someone from the community checked the charger on site (OSM `check_date`). `checkedOnSite` in the answers.
- `nearby`: what is within 150 m to fill the wait, from OpenStreetMap: per type (`cafe`, `restaurant`, `fast_food`, `toilets`, `shop`, `fuel`) how many (`n`), the nearest one's distance (`m`) and `name`.
- `history`: the site over the last `days` days in the AmpereArchive, from the status operators declare: `down`, the % of the time its sockets were out of order, and `busy.wd`/`busy.we`, the % of the time they were charging per local hour on weekdays and weekends (null with too little data). `siteHistory` in `src/mcp.js` turns it into `outOfOrderPct`, `busyPctAtHour` (at the hour asked) and `quietestHours` (7 to 23). Top-level `historySource` has the window. `lookup_charger` reads the same figures, rebuilt every hour, from the per-site usage files (below), and falls back to this field only when they don't answer.
- A DC socket's `unit`: which charger of the site it is on (an OpenStreetMap post with several sockets). `chargerUnits` in `src/mcp.js` groups them with the live status: on a charger with a car on it, each gets the model's two-car figure, and `pickCharger` names a charger nobody is using.
- `accessibility`: the NAP's own DATEX II accessibility values, `|`-joined ("disabilityAccessible"). `wheelchair()` in `src/data.js` reads it first, then OpenStreetMap's `wheelchair`; the `wheelchair` filter keeps yes and limited.
- `places`: the named places from OpenStreetMap the site is in or right beside, most important first: `[{ "name": "MarShopping", "type": "mall", "osm": "way/191497844", "m": 24 }]`. `m` is metres to the place's outline (0 = inside). OSM never says which mall a charger belongs to, so Postos PT works it out (`scripts/osm_places.py` there: point in polygon, a small radius that depends on the type). That's why a charger can be "at" a mall and actually be in the street beside it, and why the assistant is told to say "at or beside". Optional; `src/clean.js` lists the types and limits it accepts. `lookup_charger` searches the names, so "Mar Shopping" finds the chargers there though none is named so.
- `stationAreas` (top level, next to `sites`): the locations Postos PT groups sites into, with the rules in the Architecture repo (`Docs/hubs.md`). A station area (`EST-w…`) is the OSM area around one group of chargers, named after the shopping centre or service area it is in. Each lists its `sites`. `locationsOf` (`src/data.js`) gives each site a `location`, its station area, whose name `lookup_charger` searches, so "Galp Colombo" finds the Galp sites there that the NAP names only by their code. `lookup_charger` also returns `locations`: for the location of each site shown, every operator there with its sites, sockets and top power, so the assistant can compare them; "Colombo" shows each of its station areas. The model used to have `hubs` too (places holding several station areas); they were dropped, and `hubs` is ignored if present. Optional: without them nothing changes.
- `schema`: bumped by Postos PT when the format changes incompatibly. ohmigo reads 1 and 2 (2 is 1 without `hubs`) and refuses any other, rather than misreading it.

## Third-party text

Anyone with an OpenStreetMap account can edit what ends up in `osm` and `places`, and operators type the NAP's text by hand, so neither is trusted as it stands. When a file loads, `cleanSite` (`src/clean.js`) runs before anything reads it: free text loses control and format characters and gets a length cap, phones, emails and websites that don't fit their shape are removed (the field is absent), and every tool, sentence and search sees the result. `npm test` holds this in `test/third-party.test.js`.

The limits sit well above real values. Each load logs one line with what they hit (`[ohmigo] third-party limits: cut address 2, dropped osm.phone 1`): if those are real values, raise the limit in `src/clean.js`.

## Building it locally

From a nap-dashboard checkout whose pipeline has run (`fetch_data.sh` + `nap_etl.py`):

```bash
npm run build:data
# = ../nap-dashboard/venv/bin/python ../nap-dashboard/scripts/ohmigo_dataset.py ../nap-dashboard/data data/chargers.json
```

The builder needs pandas, hence Postos PT's venv.

With `data/chargers.json` present, the server uses it instead of the published copy.

## Per-site usage files

Postos PT also publishes, next to the dataset, how each site has been used: `data/sites/<xx>.json.gz` on the same host, 256 gzip files rebuilt every hour from the AmpereArchive (`scripts/site_history.py` there, which documents the format). A site's file is the FNV-1a hash of its NAP id, mod 256 (`shardOf` in `src/usage.js`). Per socket it has buckets `[cells, charging, available, down]` per hour, local day, local month and weekday x hour of the last 4 weeks; a cell is one socket in one hour with a status read, and the other three count hundredths of a cell, so buckets of different sockets add up.

`lookup_charger` fetches the files of the sites it shows (`src/usage.js`), turns each into one small summary per site in the shape of `history` above (4 weeks: days with a read, % of the time down, % charging per hour on weekdays and weekends, the site's time zone) and drops the file. Summaries stay for an hour, as long as the files take to change. A file that fails or is slow leaves `history` out of the answer, never the answer itself.

The states are what the operator declares, not measured. Where one charger has two plugs (CCS + CHAdeMO), many operators report the idle plug `outOfOrder` while the other charges, so `outOfOrderPct` reads high at those sites.

