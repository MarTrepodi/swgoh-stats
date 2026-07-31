# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project uses
[semantic versioning](https://semver.org/spec/v2.0.0.html).

## [2.1.0] — unreleased

Everything below is the difference between the published `2.0.0` image and this branch.

**Nothing here requires you to change your configuration.** A deployment whose `.env` contains only
`CLIENT_URL` behaves as it did before, and `/api` requests and responses are unchanged apart from
the two stat-name fixes noted under *Fixed*. Every new capability is a new environment variable
whose default reproduces the old behaviour.

**If you run in a container with 512MB or less, read *Known limitations* below.** Game data updates
have always been the memory-hungry part of this service, and on the default settings they are still
killed by the OOM killer at that size. There is now a one-line fix, a startup warning that tells you
about it, and measurements to size against.

### Added

**Where data comes from is now a choice.** swgoh-comlink is no longer the only option, and game data
and localization can come from different places.

- `DATA_SOURCE` — `comlink` (default), `gamedata`, or `local`. Sets the default for both kinds of
  data, so the common case of moving everything at once is one variable.
- `GAME_DATA_SOURCE` and `LOCALIZATION_SOURCE` — the same values, each defaulting to `DATA_SOURCE`,
  for pairing a comlink you run yourself with community-published localization, or the reverse.
- An unrecognised value stops the service at startup naming what it accepts, rather than
  half-starting and failing later against a live game update.

**The `swgoh-utils/gamedata` repository as a source.** `DATA_SOURCE=gamedata` runs the whole service
with no swgoh-comlink configured anywhere — no URL, no keys. That repository publishes game data
already built, so the expensive build step does not run at all: a full update including all fourteen
languages peaks at **57.8MB**, and completes in a 128MB container.

- `GAMEDATA_URL` — the base URL that source reads from, defaulting to the published repository.
  Point it at a mirror if you keep one.
- Change detection reads one 5,512-byte manifest, and conditional requests make an unchanged poll
  nearly free.

**Local files as a source.** `DATA_SOURCE=local` with `LOCAL_DATA_PATH` runs the service from a
directory on disk.

- Accepts either this service's own layout or a directory cloned straight from the gamedata
  repository, detected from the contents rather than needing to be declared.
- The input directory is **never written to**, so a pinned snapshot cannot be modified by the
  service.
- Changes to those files are picked up on the update interval without a restart, so a sidecar can
  own fetching. A half-written file is discarded and retried rather than partially adopted.
- With both kinds of data set to `local`, the service makes **no outbound network calls at all** and
  logs no warnings about services it was never asked to reach.

**Fetching only the languages you serve.**

- `LANGUAGES` — comma-separated, case-insensitive, e.g. `eng_us,ger_de`. Unset means every language
  the source offers, exactly as before.
- `DEFAULT_LANGUAGE` — what `/api` answers with when a request names no language, or names one this
  deployment did not fetch. Defaults to `eng_us` and is always fetched regardless of `LANGUAGES`.

**`USE_ITEMS`** — fetches game data using swgoh-comlink's `items` parameter, requesting only the
seven collections the stat calculator needs. This is the single most effective memory setting on the
comlink path: **314MB against an OOM kill**. Requires a swgoh-comlink new enough to accept the
parameter; an older one is detected and falls back automatically. Takes precedence over
`USE_SEGMENTS`.

**Startup warnings** that name the setting to change and what it costs — when the memory-hungry
default fetch path is in use, when `USE_UNZIP` is enabled, and when the service is serving data
unpacked from the image rather than fetched.

**A test suite and a memory harness**, where there were none.

- `npm test` — 281 tests. Needs no network and no swgoh-comlink.
- `npm run test:memory` — runs a real update in a memory-limited container and reports the peak read
  from the container's own cgroup. Every figure in the README's memory table is produced by it.
- `npm run bundle:check` / `npm run bundle:refresh` — report whether the data bundled into the image
  is current, and rebuild it from the gamedata repository without needing a swgoh-comlink.

### Changed

- **The data bundled into the image is current again.** It had fallen two game versions behind, so
  every fresh container served stale stats until its first update finished.
- **Game data and localization now update independently.** Their versions move separately upstream,
  and most game updates leave localization untouched — so the fourteen-language pass, the larger
  half of an update's memory cost, is now skipped when nothing about it changed.
- **swgoh-comlink localization is fetched one locale at a time** rather than as a single bundle
  containing all fourteen. A deployment that changed nothing now makes fourteen small requests where
  it made one large one. This is what keeps the whole bundle out of memory. An swgoh-comlink too old
  to serve a single locale is detected and the original single request is used instead.
- **`dataVersion.json` records more.** It gains which source produced each kind of data and which
  languages are present. A file written by 2.0.0 has neither; a missing field reads as *unknown* and
  does not trigger an update, so upgrading does not cause a spurious full refetch.
- The Docker image now sets ownership of the data directory recursively, so a locally-built image
  can write the data files it ships with.

### Fixed

- **Stat 4 came back as the string `"4"` instead of `"Tactics"`** in every `/api` response. The game
  renamed the key behind it and nothing matched. Both the old and new key are now accepted, so older
  pinned data still resolves. *This changes `/api` output.*
- **Chinese, Japanese, Thai, Russian and Turkish stat names carried display markup** —
  `[00FF4B]Güç (GÜÇ)[-]` rather than `Güç` — because the pattern that strips it assumed a space
  before the abbreviation and a Latin-uppercase abbreviation inside it. *This changes `/api` output
  for those five languages.* Consumers that stripped the markup themselves can stop.
- A localization update recorded its version **before** fetching, so a pass that failed part way left
  the record naming a version that was never fetched — and since nothing else compared as changed,
  that version would then never be fetched at all.
- A localization pass that produced **nothing** recorded its version anyway and warned about nothing,
  making it the quietest possible failure. It is now an error: the data on disk is kept and the next
  poll retries.
- `USE_ITEMS` had no fallback, so an swgoh-comlink too old to accept the parameter failed the update
  outright — while the startup warning was telling operators to set it.
- An unmatched stat name key now warns once per update, so the next upstream rename is noticed in
  days rather than years.

### Memory

Measured on the published `node:24-alpine` image against a live swgoh-comlink, in a container with a
hard limit and no swap, reading the kernel high-water mark from each container's own cgroup.

| Configuration | Peak | Result in a 512MB container |
| --- | --- | --- |
| _neither flag set — the default_ | over 512MB | **killed by the OOM killer** |
| `USE_SEGMENTS=true` | ~580MB | **killed by the OOM killer** (figure is from a 1GB container) |
| `USE_ITEMS=true` | ~314MB | completes, with roughly 195MB to spare |
| `DATA_SOURCE=gamedata` | ~58MB | completes; also completes in a 128MB container |
| `DATA_SOURCE=local` | ~52MB | completes |

### Known limitations

- **The default configuration still runs out of memory in a 512MB container.** Fixing that by
  default would mean changing what an existing deployment does, which this release deliberately does
  not do. Set `USE_ITEMS=true`, or move game data to the gamedata repository. The service now says
  so loudly at startup.
- **With `LANGUAGES` unset, the comlink source asks for a fixed list of fourteen locales.** A
  language added to the game upstream will not be fetched until that list is updated here. Naming it
  in `LANGUAGES` explicitly works regardless.
- **A cold start no longer measures anything now that the bundled data is current** — it finds it
  already has the current version and does no update. Reproducing the memory figures above needs a
  `DATA_PATH` holding older data; see *Memory usage* in the README.

### Upgrading from 2.0.0

Nothing is required. Pull the image and your existing `.env` keeps working.

Worth doing, in order:

1. If your container has 512MB or less, set `USE_ITEMS=true`. Your swgoh-comlink needs to be new
   enough to accept the `items` parameter; if it is not, the service falls back and tells you.
2. If you only serve some languages, set `LANGUAGES` to those. Updates get smaller and faster.
3. If you would rather not run a swgoh-comlink at all, set `DATA_SOURCE=gamedata` and remove
   `CLIENT_URL`, `ACCESS_KEY` and `SECRET_KEY`.

Expect `/api` stat names to change in the two ways listed under *Fixed*, the first time the service
updates its localization after upgrading.

## [2.0.0] and earlier

See the [releases page](https://github.com/swgoh-utils/swgoh-stats/releases).
