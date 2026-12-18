# 03 — Live status

"Is that charger free right now?" comes from the **NAP** dynamic feed (`evActualStatus`). The code is `src/live.js`.

## The problem

The feed is **one big XML file** (`bytesLast` in `/healthz` has its size) with the status of every charger in the country. There's no compression, no way to ask for part of it, and no way to ask for one charger. A download takes 13-30 seconds, and now and then the connection drops halfway through.

We've asked for a chunked version. Until then, we live with the whole file.

## What we do

**On demand, with a cache.** Nothing is downloaded until a user asks a question. Then:

1. If our copy is **less than 5 minutes old** (`LIVE_TTL_SECONDS`, ±10 % so instances drift apart), we use it, with no network at all. 5 minutes matches how often the NAP publishes (about every 5 minutes). Every refresh is a full download (see below), but only while someone is asking: with no users, there is no traffic. Results carry `live.publishedAt`, so the assistant can say how old the status is.
2. Otherwise we start **one** download. If ten users ask at the same moment, they all share it (`refresh()` hands back the one already running).
3. If our copy is younger than **`LIVE_MAX_STALE_SECONDS`**, nobody waits for that download: the request answers at once with the copy it has, marked `fresh: false` and `refreshing: true`, and the download runs behind it. A status a bit old beats 25 seconds of silence, because a charger's status is best-effort anyway.
4. With no copy at all, or one older than that, the request waits, **at most 25 seconds** (`LIVE_WAIT_SECONDS`). If the download takes longer, the request answers with what there is (the old copy, marked `fresh: false`, or no status), and the download keeps going for whoever asks next.
5. While it waits, the user sees "Getting live charger status from the NAP…" (in their language), if their chat app shows progress messages.

**So live data can be as old as `LIVE_MAX_STALE_SECONDS`**, and older while the feed is down (see the backoff below). With a copy, the answer doesn't hide it: when `live.fresh` is false, or the data was published well past the TTL ago (`outdated`), the result carries a note with how many minutes ago it was published, for the assistant to pass on, and so does the error when an old status leaves no charger. It covers NAP prices as well as status, and `available_only` and the choice among identical sockets went by that status. The age counts from `publishedAt`, not from our last check, because a publisher that has stalled keeps answering `304` and our copy looks fresh. The flags and statuses in one answer all come from the same copy: a tool takes a `LiveStatus.snapshot()` once, so a refresh landing while it prices can't label an answer built on the old copy as fresh.

**Cheap re-checks.** Every download sends the `ETag` of the copy we have (`If-None-Match`). When the file hasn't changed, MOBI.E answers `304 Not Modified` with no body. It still takes their server a few seconds, but we don't download the file again. In practice MOBI.E regenerates the file every minute or two (the ETag and size change between checks), so a 304 is rare. The feed has no gzip; asking MOBI.E to compress it would cut ~90 %.

**Streaming parse.** We read the XML as it arrives, piece by piece (with the `saxes` parser), and keep only a small map: `"SITE/POINT" → { status, fees }`. The file never sits in memory as one string. Parsing takes about 0.2 s; the download is the slow part.

**One retry** when the download arrives cut short (the parser fails with an "unclosed tag" error) or the connection resets. Other failures (an HTTP error, a refused connection) are not retried at once: the next attempts back off (`BACKOFF_MS` in `src/live.js`), and requests in between answer with the copy we have instead of starting another download. `/healthz` (with its token, see [06](06-run-and-deploy.md)) shows `failures`, `retryAt` and the size of the last download (`bytesLast`).

**One warm-up at boot**, so the first user after a deploy doesn't wait. It starts after a random 0-20 s delay, so two instances don't download together.

## Why not a poller?

A background job downloading the feed every few minutes would make every answer instant. It would also pull the whole file twelve times an hour, all day, mostly for nobody. While traffic is low, on demand is the better trade: the first user after a spell longer than `LIVE_MAX_STALE_SECONDS` waits up to ~25 s, and after a shorter one gets an instant answer with an older status while the copy refreshes for the next user.

If traffic grows, add a poller back (a `setInterval(() => live.refresh(), ...)` in `server.js`). Nothing else needs to change.

## Reading the AmpereArchive instead

With `ARCHIVE_STATUS_URL` set, a refresh asks the AmpereArchive first: one small gzip JSON file (`v1/PT/status.json.gz`, rewritten by its collector about every minute) instead of the whole NAP feed. It carries the same `SITE/POINT` keys, statuses and fees, and goes through the same status allow-list (`parseArchive` in `src/live.js`). If the archive fails, has the wrong shape, has too few points, or was published more than `ARCHIVE_MAX_AGE_SECONDS` ago (a stalled collector), the same refresh goes on to the NAP. `/healthz` and `live.source` say which one answered (`archive` or `nap`). Unset, the NAP is the only source.

## Gotcha: point ids aren't unique

Some operators publish bare numbers as charger ids ("19", "160"), and the same number shows up on several sites. So the key is always the site id plus the point id, written `SITE/POINT`. Every tool returns and accepts ids in that form.

## Status values

| NAP value | Meaning | Kept when `available_only` is on? |
|---|---|---|
| `available` | free | yes |
| `unknown` | the operator doesn't say | yes (a lot of the network reports this) |
| `charging` | in use | no |
| `outOfOrder`, `inoperative` | broken | no |
| `blocked` | blocked | no |
| `otherSocketCharging` | ours, not the NAP's: a shared socket in use by its partner (below) | no |
| `planned` | not built yet | no |
| `other` | a value ohmigo doesn't know, or none at all | no |

**Shared sockets.** Many CCS + CHAdeMO chargers (and some AC ones) charge one socket at a time, and while one charges the operator declares the other `outOfOrder`, `inoperative` or `blocked`. The dataset's `pair` (per point, learned by nap-dashboard from the AmpereArchive) lists the sockets a point shares power with. While one of them is `charging`, the point reads `otherSocketCharging`, with the declared value in `declared`: busy, not broken (`withShared` in `src/live.js`, applied to every tool's snapshot). A paired socket that is down while no partner charges stays as declared.

Any other value in the feed becomes `other` (`src/live.js`), which is not kept either: a word we don't know could be a fault. The `[ohmigo] live:` log line counts them.
