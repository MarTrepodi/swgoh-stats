# swgoh-stats

A microservice version of Crinolo's stat calc which works directly with the swgoh-comlink service, and accepts data in the raw format in addition to .help's format.

For further help using this tool see the [wiki](https://github.com/swgoh-utils/swgoh-stats/wiki) or you can access help documentation from a web browser at [http://localhost:3223/](http://localhost:3223/) where 3223 is the port number you have it set to.

# Environment Variables

- PORT - the port that the service will listen to
- ACCESS_KEY - the access key to use for signing messages to the swgoh-comlink service. Defaults to "" which disables HMAC signing.
- SECRET_KEY - the secret key to use for signing messages to the swgoh-comlink service. Defaults to "" which disables HMAC signing.
- CLIENT_URL - the url of the swgoh-comlink service to use for building the game data
- DATA_SOURCE - where the service gets its data. Accepts `comlink`, `gamedata` or `local`, and defaults to `comlink`, which is where it has always got it. Sets the default for both `GAME_DATA_SOURCE` and `LOCALIZATION_SOURCE`, so for the common case of moving everything at once this is the only variable to set — `DATA_SOURCE=gamedata` runs the service with no swgoh-comlink configured at all, and `DATA_SOURCE=local` runs it with no network access at all. An unrecognised value stops the service at startup rather than letting it half-start.
- GAME_DATA_SOURCE - where game data specifically comes from. Same values as `DATA_SOURCE`, and defaults to it. Set this only if game data should come from somewhere other than localization. See [the gamedata repository](#the-gamedata-repository).
- LOCALIZATION_SOURCE - where localization specifically comes from. Same values as `DATA_SOURCE`, and defaults to it. Game data and localization have independent versions and can be sourced independently, so a local swgoh-comlink can be paired with community-published localization or the reverse.
- GAMEDATA_URL - the base url the `gamedata` source reads files from. Defaults to `https://raw.githubusercontent.com/swgoh-utils/gamedata/main`, which is the published repository. Point it at a mirror, a fork, or a pinned branch of the same layout if you cannot reach raw.githubusercontent.com or want to control when data moves.
- LOCAL_DATA_PATH - the directory the `local` source reads its data from. Required when `local` is selected for either kind of data, and has no default. Either this service's own layout or a clone of the `swgoh-utils/gamedata` repository, read as-is; which one it is is detected from the directory's contents, so there is nothing to configure. It is **read and never written to**, and it must not be `DATA_PATH` — the service refuses to start if the two are the same directory, or if either one sits inside the other. See [local files](#local-files).
- LANGUAGES - the languages to fetch, comma separated and matched case-insensitively, e.g. `eng_us,ger_de`. Defaults to unset, which fetches every language the source offers — all fourteen, exactly as it always has. Narrowing this reduces what is downloaded on every localization update, not just what is written. See [languages](#languages).
- DEFAULT_LANGUAGE - the language `/api` answers with when a request names none, or names one this deployment did not fetch. Defaults to `eng_us`. Always fetched regardless of `LANGUAGES`.
- DATA_PATH - used to set the directory where game data assets are stored. When run as a docker container, this should be defined as a volume with an absolute path on the local host, such as `-v $(pwd)/statCalcData:/app/statCalcData`.  The default value is the `statCalcData` directory in the current working directory, which in docker is `/app`.
- UPDATE_INTERVAL - how often to check for game data updates, in minutes.  Defaults to 5 minutes.
- MAX_LEVEL - defaults to 85
- MAX_GEAR_LEVEL - defaults to 13
- MAX_MOD_PIPS - defaults to 6
- MAX_RARITY - defaults 7
- MAX_RELIC - defaults to 12 (relic 10)
- MAX_MOD_LEVEL - defaults to 15
- USE_ITEMS - Fetches the game data using the `items` parameter, requesting only the seven collections the stat calculator actually needs. This is by far the least memory intensive option and is also the fastest.  Requires a swgoh-comlink version that supports the `items` parameter on `/data`.  Takes precedence over USE_SEGMENTS when both are set.  Defaults to false.  See [memory usage](#memory-usage).
- USE_SEGMENTS - Fetches the game data using segments parameter. Fetching in segments may be less memory intensive, but may take longer.  Defaults to false.
- USE_UNZIP - Fetches the localization bundle game data as either a base64 string that needs to be unzipped, or a JSON object that has already been unzipped and processed.  Fetching as JSON is more memory intensive for the client.  Defaults to false (client does not request bundle as unzipped files in a json object).
- ZIP_GAME_DATA - creates/updates a zip of the game data during game data updtes.  Used when bundling a zip of the game data with the docker container which is used to speed up startup when no data exists.  This is not necessary to enable if not building a container to publish.  Defaults to false.  It works from whichever source the service is configured for; `npm run bundle:refresh` is this flag driven from the gamedata repository, and is the documented way to rebuild the bundle. See [bundled data](#bundled-data).

# Data versions

Game data and localization carry their own version strings upstream, and those versions move
independently — most game updates change the game data and leave localization exactly where it was.
The service now decides on each separately, so an update that only bumps the game version fetches
only the game data and does no localization work at all. That is roughly half the work of a full
update, and by far the larger half of its memory cost. Each check says what it did in the log, so a
pass that was skipped is distinguishable from one that quietly repeated itself:

```
No localization update needed: Localization already at mpomIBgkS_CFcTWMxKn5ZA.
```

`dataVersion.json` in `DATA_PATH` records what the service currently has. It gained two fields:

```json
{
  "game": "0.40.2:A0y4VNgeTKaWaXgEbWR2Lg",
  "gameSource": "comlink",
  "language": "mpomIBgkS_CFcTWMxKn5ZA",
  "languageSource": "comlink",
  "languages": ["eng_us", "ger_de"]
}
```

`gameSource` and `languageSource` name which source produced each kind of data. A file written by
an earlier release has neither, and a missing field means *unknown*, never *stale* — upgrading does
not trigger an update. Each field is filled in the next time that kind of data is actually fetched.

Changing source does not on its own cause a refetch. swgoh-comlink and `swgoh-utils/gamedata`
publish byte-identical game data versions, so the same version from a different place is the same
data; where two sources genuinely disagree, their version strings differ and the ordinary
comparison catches it. If a source cannot report a version at all, the service keeps what it has
rather than refetching on every poll.

# The gamedata repository

The community publishes both the game data and the localization this service needs at
[`swgoh-utils/gamedata`](https://github.com/swgoh-utils/gamedata). Point everything at it and you do
not need a swgoh-comlink at all:

```sh
DATA_SOURCE=gamedata
```

That is the whole configuration. Nothing else is required, no `CLIENT_URL`, no access keys, and
nothing in the service will attempt to reach a swgoh-comlink. If you would rather move only one kind
of data — community game data with your own comlink's localization, or the reverse — set
`GAME_DATA_SOURCE` or `LOCALIZATION_SOURCE` instead; each defaults to `DATA_SOURCE`, and game data
and localization are versioned and fetched independently.

Stats are identical either way. The repository publishes game data **already built** — the same six
sections this service otherwise assembles from swgoh-comlink's raw collections — so on this path the
build step is skipped entirely. That is why it is so much cheaper: building game data is the single
most expensive thing this service does, and a full cold-start game data update from the repository
peaks at **~44MB** in a 512MB container against ~315MB for the same update from swgoh-comlink with
`USE_ITEMS=true`. See [memory usage](#memory-usage).

Localization is published there as one brotli file per language, and those fourteen files decode to
around 224MB — the largest single language to 29.6MB — while this service wants about a hundred keys
out of the 70,000 in each and writes roughly 1.5KB per language. So they are never read whole.
Each file is decoded as it arrives, feeding a scanner that keeps only the keys this service is
looking for, and one language is finished and written out before the next is asked for. Measured
across a full fourteen-language update, that is **113MB against 305MB** for reading each file and
then parsing it, at a cost of about 600ms over all fourteen. Those two are host-process figures
taken on macOS, not container figures, and are quoted only against each other — the ratio is the
point. In a 512MB container the whole `DATA_SOURCE=gamedata` update, game data and all fourteen
languages, peaks at **57.8MB**, with the localization phase itself at 53.0MB. The uncompressed variants of those
files no longer exist upstream, so brotli is not optional here and there is no fallback to configure.

What it costs to keep up to date is close to nothing. Change detection reads one 5,512-byte file
(900 bytes gzipped) that carries both the game and localization versions, and reads it
conditionally, so a check that finds nothing new is answered with an empty `304` and no body at all.
The 1.7MB game data file is only downloaded when that version has actually moved. The GitHub API is
never used — it is rate limited far more aggressively than raw file reads, which need no token — and
there is no token to configure.

That data is produced by a third party running its own copy of the build logic, so what arrives is
checked before it is adopted: the six sections must be present and non-empty and every unit's
mastery table must resolve. A payload that fails, or that is truncated, or that carries a version
other than the one the manifest advertised, is **rejected with the data already in use left
untouched**, and the next check tries again. The same applies to the repository being unreachable:
the service keeps serving what it has, logs why, and retries on the next interval. If the repository
asks to be left alone — a `429` or a `403` — requests pause for a while rather than being retried,
and pause for longer if it happens again.

File names are read out of the version manifest rather than written into this service. The
repository renamed its localization files within the last quarter and deleted the old names, so a
hard-coded name is a liability; a rename is now a no-op here. The *language list* comes from there
too, so a language added upstream is fetched without this service being changed. The one file that
is deliberately never fetched is `Loc_Key_Mapping`, which is a client-UI alias table containing no
stat name keys at all — reading it could only ever produce an empty result.

If you would rather control *when* that data moves, or cannot reach GitHub from the host at all,
`git clone` the repository and point [`LOCAL_DATA_PATH`](#local-files) at the clone. It is read
exactly as cloned — same envelope, same brotli files, same streaming decode — so pinning to a known
commit is a checkout and a restart rather than a conversion step.

# Local files

Point the service at a directory and it runs from what is in it, fetching nothing of its own:

```sh
DATA_SOURCE=local
LOCAL_DATA_PATH=/data/swgoh
```

With both kinds of data set to `local` the service makes **no outbound call of any kind** — nothing
to swgoh-comlink, nothing to GitHub, and no name lookups. That is not a mode you switch on, it is
simply what a deployment that fetches nothing does: no client is built for a source nobody selected,
so there is nothing to fail and nothing warned about being absent. `CLIENT_URL` and the access keys
are not needed and are not read.

One configuration, four uses:

- **Air-gapped operation.** No egress, and nothing in the log about the services it is not talking to.
  [How](#running-with-no-outbound-access).
- **A sidecar feed.** Another process owns fetching, writes files into the directory, and the service
  picks them up on the ordinary update interval.
- **Development and test fixtures.** Run the real service against a committed directory with nothing
  to stand up. This service's own test suite does exactly that.
- **Disaster recovery.** Pin to a known-good snapshot when upstream publishes something broken,
  without rolling back the image. [How](#pinning-to-a-known-good-snapshot).

`LOCAL_DATA_PATH` is **input**. It is read and never written to, so a snapshot you pinned is still
the snapshot you pinned however long the service runs against it. `DATA_PATH` remains the service's
own working directory and is where everything it produces goes — mount it read-write as usual. The
two must be separate directories, neither one inside the other, and the service refuses to start if
they are not, because a source that wrote into its own input would quietly destroy the thing a pin
exists to preserve. `DATA_PATH=/data/swgoh/cache` under `LOCAL_DATA_PATH=/data/swgoh` is the easy
version of that mistake to make, and it is refused like any other.

## What the directory holds

Two layouts are accepted and **you do not tell the service which one you have** — it reads that out
of the directory. There is no variable for it, because a variable that can disagree with the files
eventually will.

**This service's own layout**, which is what it writes into `DATA_PATH`, so the simplest way to
produce one is to copy a working deployment's data directory:

```
gameData.json      required — game data in built form, as this service writes it
eng_us.json        one per language, mapping stat id to localized stat name
ger_de.json
dataVersion.json   optional — see below
```

**A clone of [`swgoh-utils/gamedata`](#the-gamedata-repository)**, exactly as cloned, with nothing
done to it:

```
gameData.json              required — the {version, data} envelope that repository publishes
Loc_ENG_US.txt.json.br     one per language, brotli, keyed by the game's own name keys
Loc_GER_DE.txt.json.br
allVersions.json           optional — its gameVersion and localeVersion, see below
```

Everything else that repository publishes — the other ninety-odd collection files, `README.md`,
`.git` — is ignored. So is `Loc_Key_Mapping.txt.json.br`, which matches the localization name pattern
but is a client-UI alias table with no stat name in it.

The brotli localization files are decoded **as a stream**, one language at a time, and the whole
decoded document is never in memory: a real language file is 12–30 MB decoded and this service wants
about a hundred keys out of it, so what is resident while one is read is a 64 KB chunk and the ~1.5 KB
it will write out. That is the same reader the [gamedata repository](#the-gamedata-repository) source
uses over the network.

`LANGUAGES` works here as it does everywhere else, in both layouts — a narrowed deployment reads only
the files it wants, which on a clone is the difference between decoding two files and decoding
fourteen.

A directory that matches neither layout, or matches one and is missing something that layout needs,
is refused with a message naming **what was found and what was expected** — not "unrecognised data
directory", which only tells you to go looking.

## Pinning to a known-good snapshot

When upstream publishes something broken, the recovery does not involve rebuilding or rolling back
your image:

```sh
git clone https://github.com/swgoh-utils/gamedata /data/swgoh-pin
cd /data/swgoh-pin && git checkout <a commit from before it broke>
```

```sh
DATA_SOURCE=local
LOCAL_DATA_PATH=/data/swgoh-pin
DATA_PATH=/data/swgoh-work        # separate directory, mounted read-write
```

Restart. The service reads the clone as-is, says at startup which layout it found, and stays on that
snapshot for as long as you leave it there — it never writes into `LOCAL_DATA_PATH`, so
`git status` in that directory stays clean and the pin stays the pin.

To come off the pin, drop `DATA_SOURCE`/`LOCAL_DATA_PATH` and restart. Nothing about `DATA_PATH`
needs clearing: the next check compares versions and updates what has actually moved.

If you would rather pin a version you know worked *here*, copy the running deployment's `DATA_PATH`
somewhere and point `LOCAL_DATA_PATH` at that instead. That is the other layout, and it is read the
same way.

## Running with no outbound access

The clone is also how an air-gapped host gets its data. On a machine that does have access:

```sh
git clone --depth 1 https://github.com/swgoh-utils/gamedata gamedata
tar cf gamedata.tar gamedata          # ~25 MB; the .git directory is what --depth 1 keeps small
```

Copy it across by whatever means you have, unpack it, and point at it:

```sh
DATA_SOURCE=local
LOCAL_DATA_PATH=/data/gamedata
DATA_PATH=/data/swgoh-work
```

With both kinds of data on `local` the service opens no socket to anything. To refresh, `git pull`
on the connected machine, copy the directory across again, and the service picks it up on its next
check — no restart. `git pull` into the live directory works too, and a check that lands mid-pull
costs one interval rather than corrupting anything (see below).

## How a change is noticed

Change detection is polling, on `UPDATE_INTERVAL`, exactly like every other source: the version file
plus each file's size and modification time. There is deliberately no filesystem watching, which is
unreliable across container volume mounts — which is precisely where this runs.

A directory has no version of its own to publish, so the service derives one from what it finds: the
version the directory declares if it declares one — `dataVersion.json` in this service's own layout,
`allVersions.json`'s `gameVersion` and `localeVersion` in a clone — together with the identity of the
files themselves. Both halves count. A snapshot with no version file at all is still identified, so
an unchanged one is not re-read and a changed one is; and a sidecar that rewrites the data without
bumping the version file has still published new data, so that is noticed too. Game data and
localization are identified separately, so new game data does not send unchanged language files
around the update path again.

Size and modification time stand in for the bytes. A snapshot swapped for another of exactly the same
size with the modification time preserved is the one case this misses — which is a good reason to
keep the version file alongside a snapshot rather than trimming it out.

## Half-written files, and what is checked

A sidecar caught mid-copy is the normal case here, not an exotic one, so the whole directory is
treated as a single candidate: everything is read and checked before any of it is adopted. A file
that will not parse, or that is not shaped like the thing it claims to be, discards the **whole**
candidate — including the game data sitting complete beside it — leaves the data already in use
exactly as it was, and is retried on the next interval. A partial copy can cost you an interval's
freshness; it cannot corrupt what you are serving.

Validation is always on and there is no strictness setting, because a setting there would mostly
serve to let you switch off the thing protecting you. What differs is only the consequence:

- **At startup, unusable input is fatal.** The service says which file and stops, rather than falling
  back to the bundled data and answering `/api` from it while you believe you are serving your
  snapshot.
- **After startup, it is survivable.** The update is abandoned, the reason is logged, what is already
  in use keeps being served, and the next check tries again.

The checks are the same ones the [gamedata repository](#the-gamedata-repository) payload gets: game
data must have all six sections, none of them empty, with every unit's mastery table resolving, and
each language file must be a map of stat id to name.

On a clone there is a little more to check and it costs nothing, because the manifest has already
been read. A brotli file caught mid-copy fails to decode and says so. An uncompressed one decodes
happily right up to wherever it was cut off, so the reader also tracks whether the document actually
ended. And `allVersions.json` lists a version per file precisely to expose a partial upload — a clone
taken while that repository was mid-upload carries files at two different versions at once, and it is
refused rather than adopted as current.

# Languages

Every update has always fetched all fourteen languages, whether or not a deployment ever serves
more than one. `LANGUAGES` names the ones you actually want:

```
LANGUAGES=eng_us,ger_de
```

Leaving it unset fetches every language the source offers, which is what has always happened, so a
deployment that changes nothing sees nothing change.

The saving is on the wire. Against swgoh-comlink every deployment now asks for one language at a
time, using the locale suffix the localization endpoint accepts — a single language is a fifteenth
of the size of the full bundle (2.08 MiB against 32.13 MiB zipped). Against
[the gamedata repository](#the-gamedata-repository) a language is already its own file, around 1.5MB
of it. Either way, narrowing means making one request instead of fourteen; it is not a filter
applied to something that has already been downloaded.

Fetching per language rather than in one bundle is worth having even when you want all fourteen,
because swgoh-comlink cannot stream a response: whatever is asked for is fully in memory before any
of it is decoded. Measured through `scripts/memory-test.sh` with `USE_ITEMS=true` in a 512MB
container, all fourteen languages either way, the localization phase peaked at 288–336MB when it
asked for the bundle and 145–147MB asking one locale at a time, and the whole cold-start update
peaked at ~335MB against ~313MB. It costs the extra requests: 12–13 seconds of localization became
10–20 seconds.

Fetching per locale needs a swgoh-comlink new enough to accept the suffix, which is every version
whose published API description mentions it. An older one that refuses it is not broken by this:
the whole bundle is fetched in a single request exactly as before, a warning says so once, and the
memory figures above are the ones you keep.

A few rules are worth knowing before you narrow:

- **`DEFAULT_LANGUAGE` is always fetched**, whether or not `LANGUAGES` lists it. It is what `/api`
  answers with when a request names no language, or names one this deployment did not fetch, so
  excluding it would leave that fallback with no file to read. Excluding it explicitly logs a
  warning and fetches it anyway.
- **A request for a language you did not fetch falls back to the default language**, exactly as a
  request for an unrecognised language always has. Callers get stat names in another language, not
  an error.
- **Adding a language takes effect on the next check**, even though the localization version
  upstream has not moved. Removing one takes effect immediately and fetches nothing: the files are
  already on disk and simply stop being offered through `/api`. They are left in `DATA_PATH` — they
  are stale rather than sensitive — so they remain readable through the static file handler until
  something removes them.
- **Language names are not checked against a list.** swgoh-comlink's own error message advertises
  seventeen locales: it omits four that demonstrably work and adds seven this service has never
  seen, and the set genuinely differs between sources. So a name is validated by attempting the
  fetch; one that produces nothing is named in a warning, and the languages that did arrive are
  unaffected. (On the gamedata repository there is nothing to attempt: the version manifest names
  every language that exists, so one you asked for that is not there costs no request at all.)

`dataVersion.json` gains a `languagesConfigured` field recording the set that was configured when
the localization was fetched, which is what makes a widened configuration distinguishable from an
unchanged one. It is absent when every language is wanted, so a deployment that sets neither
variable writes exactly the record it always has. `languages` continues to list what was actually
produced.

# Stat names

Stat names come from the game's own localization data, keyed by the name keys in `src/statEnumMap.json`. Two long-standing defects in that lookup were fixed, and both change what `/api` returns once the service has fetched localization at least once. Nothing else about the API changed.

- **Stat 4 is named again.** The game renamed `UnitStat_Intelligence` to `UnitStat_Intelligence_TU7` ("Tactics"), so nothing matched and the stat came back keyed by the string `"4"` instead of a name. Both keys are now accepted, so a pinned snapshot old enough to carry the original key still resolves.
- **Chinese, Japanese, Thai, Russian and Turkish stat names no longer carry display markup.** They were coming back as e.g. `[00FF4B]Güç (GÜÇ)[-]` rather than `Güç`, because the pattern that removes that decoration assumed a space before the abbreviation and a Latin-uppercase abbreviation inside it. Consumers of those five languages that stripped the markup themselves can stop.

Data already on disk is not rewritten; both fixes take effect the next time the localization version changes, or immediately for a fresh `DATA_PATH`.

If a stat name key ever stops matching the game's data again, the update logs a warning naming the key, so the next rename does not go unnoticed the way this one did.

# Bundled data

The image ships with a copy of the game data and all fourteen languages, at `src/statCalcData.zip`.
It is the **cold-start fallback**, and nothing else: when the service starts and finds no usable data
in `DATA_PATH` — which is every fresh container — it unpacks the bundle into `DATA_PATH` and answers
`/api` from it until the first update replaces it. That is a supported thing to be doing and a
temporary thing to be doing, so the service [says so in its log](#startup-warnings) every time it
starts on bundled data, naming the version.

It is the fallback for **every** source, including [`gamedata`](#the-gamedata-repository) and
[`local`](#local-files). A deployment whose source is unreachable therefore still starts, still
serves, and still tells you what is wrong — rather than failing at startup with nothing to read. The
one thing it does not paper over is a `local` input directory this service cannot use, which stops
the service on purpose; see [startup warnings](#startup-warnings).

It is not a source. There is no value of `DATA_SOURCE` that selects it, and the service never
prefers it over data it already has.

## What the committed bundle holds

<!-- bundled-data:start -->

- **Game data** — `0.40.2:q27-gLvqThGeu53SKByhjg`
- **Localization** — `MQ6wxT78QUKYYWSf0FMT8w`
- **Languages** — 14: chs_cn, cht_cn, eng_us, fre_fr, ger_de, ind_id, ita_it, jpn_jp, kor_kr, por_br, rus_ru, spa_xm, tha_th, tur_tr
- **Built** — 2026-07-31, from https://raw.githubusercontent.com/swgoh-utils/gamedata/main

<!-- bundled-data:end -->

That block is written by the refresh command below, from the zip itself, so it says what is actually
committed rather than what somebody remembered to type. It is here because this is where a
maintainer will look when deciding whether the bundle needs refreshing again — the last time it went
stale, it sat two game versions behind for months, and nothing anywhere said so.

## Refreshing it

```sh
npm run bundle:check     # what the bundle holds, and what the repository is publishing right now
npm run bundle:refresh   # rebuild src/statCalcData.zip from the repository, and verify it
```

Both read [the gamedata repository](#the-gamedata-repository) and nothing else. **No swgoh-comlink,
no credentials, no access keys and no GitHub token** — the repository is public files over HTTPS, so
a refresh is one command on any machine that can reach `raw.githubusercontent.com`. `--url` (or
`GAMEDATA_URL`) points either command at a mirror or a fork of the same layout.

`bundle:refresh` runs the service against a throwaway working directory with `DATA_SOURCE=gamedata`
and `ZIP_GAME_DATA=true`, then reads the zip back and checks it. So the bundle is built by exactly
the code that builds an operator's data, and the `ZIP_GAME_DATA` path stays exercised rather than
becoming the thing nobody runs. That flag continues to work as it always has: enabling it on a
running service still rewrites the zip during a game data update, from whichever source that service
is configured for.

The refresh reads nothing from your environment except the repository url. A maintainer's own `.env`
naming a comlink and a narrowed `LANGUAGES` would otherwise produce an image that cold-starts in two
languages.

## Verifying before you commit

`bundle:refresh` refuses a bundle it would not want to ship, and says which check failed. It reads
the zip it has just written and requires that the game data has every collection the calculator
needs and no dangling references, that all fourteen languages are present and none of them is empty,
that `eng_us` — what `/api` falls back to — is among them, and that `dataVersion.json` agrees with
what is really in the archive. If any of those fails the zip on disk is already rewritten, so put the
committed one back with `git checkout -- src/statCalcData.zip`. It also warns, without failing, when
a stat name key in `src/statEnumMap.json` matched nothing — that is the game having renamed a stat,
and it wants a new key adding alongside the old one before the bundle ships.

Two things then have to follow the new data, and the command prints both:

```sh
node test/fixtures/generate.js   # re-derive the test fixtures from the refreshed zip
npm test                         # the pinned stat values move when the game data does
```

The [test fixtures](#tests) are a slice of the bundle, and `test/api.test.js` pins real stat values
computed from them, so a game data change is expected to move some of those numbers. Re-check them
rather than adjusting them until the suite is green: a stat that moved because the game rebalanced a
character is fine, and a stat that moved because a collection arrived in a different shape is not.

Three files pin version strings that a refresh moves, and each does it deliberately rather than by
reading the new zip — a test that read the version out of the same file it is checking could not
tell whether it still worked. Their failures name the value to replace:
`test/guardrails.test.js` pins the bundled version the startup warning has to quote,
`test/dataVersion.test.js` pins the fixture's own record, and `test/bundledData.test.js` pins the
stats a cold start computes.

Then commit the zip, the fixtures, the README block and the pinned values together — they describe
one snapshot, and splitting them leaves the suite red on whichever half lands first.

# Memory usage

Game data updates are by far the most memory intensive thing this service does. How the game data
is fetched from swgoh-comlink makes a large difference, and the default is the most expensive
option.

Measured on the published `node:24-alpine` image, cold starting from the bundled game data and
running a full update (game data plus all 14 localization bundles) against a live swgoh-comlink,
in a container with a hard memory limit and no swap. Every figure in this table was produced by
`scripts/memory-test.sh`; the next section gives the command that produces each row, and
[docs/research](docs/research) records how each source was measured and on what.

| Setting | Peak memory | Result in a 512MB container |
| --- | --- | --- |
| _(neither flag set — the default)_ | over 512MB | **killed by the OOM killer** |
| `USE_SEGMENTS=true` | ~580MB | **killed by the OOM killer** |
| `USE_ITEMS=true` | ~315MB | completes, with roughly 195MB to spare |
| `GAME_DATA_SOURCE=gamedata` | ~44MB | completes; also completes in a 128MB container |
| `DATA_SOURCE=gamedata` (no swgoh-comlink) | ~58MB | completes; also completes in a 128MB container |
| `DATA_SOURCE=local` (files on disk) | ~52MB | completes |

A killed run has no peak to report — only the last reading before the kill, which is a lower bound.
The `USE_SEGMENTS=true` figure is therefore its peak in a 1GB container, where it completes.

The last row is not a comlink fetch mode and does not belong to the three above it: game data comes
from [the gamedata repository](#the-gamedata-repository) instead, which publishes it already built,
so the build step — the expensive part — does not run. Measured runs came in at 43.7–44.7MB in a
512MB container and 42.3MB in a 128MB one, with localization already current, so that figure is the
game data phase on its own. It is the cheapest way to keep game data up to date by a wide margin.

## Running entirely on the gamedata repository

`DATA_SOURCE=gamedata` takes localization off swgoh-comlink as well, so a cold start fetches the
game data and all fourteen localization files from that one place. A full cold start of exactly that
configuration — empty `DATA_PATH`, live repository, all fourteen languages — **peaked at 55–63MB in
a 512MB container, 12% of the budget**, completing in a few seconds. With `LANGUAGES=eng_us` it
peaked at 52–55MB.

Those figures sit alongside ~44MB for the game data phase alone, so the fourteen-language
localization pass costs roughly 15–20MB on top of it. The more telling comparison is the other one:
**fourteen languages cost about 7MB more than one**, against 224MB of decoded text. That flatness is
what the streaming decode buys, and it is why this configuration has the most headroom of any in
this section. Reproduce it with:

```sh
npm run test:memory -- --source gamedata
```

Add `--port` with a free one if the default host port is already taken.

Updating in place over an existing set of game data costs more than a cold start, because the
current game data stays resident while the new data is fetched and built. With `USE_ITEMS=true`
that case peaked at ~395MB, still comfortably inside 512MB. That figure predates the harness and
is the one number in this section it cannot re-derive, because the harness measures a cold start.
Treat it as the estimate it is.

**If you run this service in a container with 512MB of memory or less, set `USE_ITEMS=true`.**
Without it a game data update will very likely be killed part way through. With it the peak barely
moves with the ceiling: cold starts measured 313–320MB across 320MB, 384MB and 512MB containers
alike, so 384MB is the smallest size with real headroom. A 320MB container has completed a cold
start too, but at 98% of its limit, which is not margin worth relying on. Allow 512MB to leave room
for updating in place.

`USE_ITEMS` requires a swgoh-comlink new enough to support the `items` parameter. If your
swgoh-comlink is older, use `USE_SEGMENTS=true` and give the container at least 1GB, where a cold
start measured ~580MB.

Note that `USE_UNZIP=true` substantially increases memory usage during localization updates and
should be avoided on memory constrained hosts.

Localization is the cheaper half of an update and the harness reports it separately, because the
peak above is game data's and hides it. The figures in [Languages](#languages) — 288–336MB down to
145–147MB for all fourteen languages — are that line, from the same runs as the `USE_ITEMS=true`
row of this table.

## Re-deriving these figures

The numbers above are not folklore — `scripts/memory-test.sh` produces them, and you can run it
yourself. It builds the image from a clean tree the way CI does, starts a container with a hard
memory limit and no swap, waits for a full cold-start update to finish, and reports the peak read
from the container's own cgroup (`memory.peak`, a kernel high-water mark) rather than from
`docker stats`, which misses the peak when the kill is abrupt.

**A cold start only measures anything while the bundled data is stale.** The image ships current
data, so on a freshly built image the container starts, finds it already has the version
swgoh-comlink reports, does no update at all, and the harness reports
`the container performed no game data update, so nothing was measured`. To measure a real update,
give the container a `DATA_PATH` holding older data and let it update in place — which is also the
heavier and more realistic case, since the data being replaced stays resident while the new data is
fetched:

```sh
# Any older set of this service's own files: gameData.json, dataVersion.json, <lang>.json.
mkdir -p /tmp/stale && cp /path/to/old/statCalcData/*.json /tmp/stale/
npm run test:memory -- --volume /tmp/stale:/app/statCalcData --client-url http://your-comlink:3000 --env USE_ITEMS=true
```

The update rewrites that directory, so reset it between runs or the second run has nothing to do.

One command per row of the table above, in the same order — each needs the `--volume` above once
the bundled data is current:

```sh
# The default configuration in a 512MB container. Expected to be killed by the OOM killer.
npm run test:memory -- --client-url http://your-comlink:3000 --expect oom

# USE_SEGMENTS in a 512MB container. Also expected to be killed.
npm run test:memory -- --client-url http://your-comlink:3000 --expect oom --env USE_SEGMENTS=true

# USE_SEGMENTS again with room to finish, which is where its ~580MB peak comes from.
npm run test:memory -- --client-url http://your-comlink:3000 --limit 1g --env USE_SEGMENTS=true

# USE_ITEMS in a 512MB container. Expected to complete, and to report a peak around 315MB.
npm run test:memory -- --client-url http://your-comlink:3000 --env USE_ITEMS=true

# Game data from the gamedata repository with localization still from swgoh-comlink, in a 512MB
# container. Expected to report a peak around 44MB, plus whatever localization adds if it also
# had to update.
npm run test:memory -- --source gamedata --env LOCALIZATION_SOURCE=comlink \
  --client-url http://your-comlink:3000

# Everything from the gamedata repository, in a 512MB container. Needs no swgoh-comlink at all,
# which is why no --client-url is passed. Expected to report a peak around 55-63MB.
npm run test:memory -- --source gamedata
```

Every run also reports what localization alone peaked at, sampled from the moment the service says
it has started fetching it. Sampling understates a short peak, so treat that one as a floor, and
pass `--poll 1` when it is the figure you are after — the phase lasts seconds. Comparing it across
a change is what it is for:

```sh
# What localization costs, before and after a change to how it is fetched.
npm run test:memory -- --client-url http://your-comlink:3000 --env USE_ITEMS=true --poll 1
npm run test:memory -- --client-url http://your-comlink:3000 --env USE_ITEMS=true --poll 1 \
  --working-tree
```

Each invocation exits non-zero if the result is not the one named, so a change that reintroduces
the out-of-memory failure — or one that fixes it for the wrong reason — shows up as a failure
rather than as a surprising number. The memory limit (`--limit`), the pass/fail budget
(`--budget`), the data source (`--source`), volumes (`--volume`) and any extra configuration
(`--env`) are all parameters. `scripts/memory-test.sh --help` lists them, along with what each
exit code means.

Peaks move a little between runs and between machines, because Node sizes its heap against the
cgroup limit; treat the figures as the ~10MB band they are rather than as exact numbers.

It needs docker and, for the comlink source, a reachable swgoh-comlink; there is deliberately no
address baked into the script. It also checks the data the update produced — that
`/gameData.json` has every collection the calculator needs, and that `/api/characters` still
answers — so a run that saves memory by fetching less than it should does not pass.

# Startup warnings

Everything above is documentation, which reaches the operators who read documentation. The service
also says these things in its own log at startup, because the deployment most likely to be
OOM-killed during the next game update is the one whose operator has never opened this file.

Three concern memory and staleness, each naming the setting behind it and the measured figures:

- **Game data is coming from swgoh-comlink with neither `USE_ITEMS` nor `USE_SEGMENTS` set.** That
  is the fetch path that gets killed in a 512MB container. Stops as soon as either is set.
- **`USE_UNZIP=true`.** Supported, but unsafe on a constrained host. Stops when it is unset.
- **The service is serving the data bundled into the image** rather than data it fetched, naming
  the bundled version and why the configured source was not used. Bundled data is only ever as
  current as the image, so a deployment stuck on it is computing stats from stale game data. Data
  unpacked from the bundle is marked `"gameSource": "bundled"` in `dataVersion.json`, so the
  warning survives a restart and stops on its own as soon as a real update replaces it.

Two more can fire for a deployment that has narrowed its [languages](#languages), and neither can
fire for one that has not:

- **`LANGUAGES` does not list `DEFAULT_LANGUAGE`.** It is fetched anyway, because it is what `/api`
  falls back to. Said once, at startup.
- **A configured language produced no localization.** Said after the update that tried to fetch it,
  naming the languages that did arrive so a misspelling is obvious. Nothing checks a language name
  before the attempt, because no source publishes a list worth trusting.

None of these fire on a well-configured deployment. Each is scoped to the data it actually
affects — a comlink supplying only localization is never told about `USE_ITEMS` — so a warning in
your log is a warning worth acting on.

[Local files](#local-files) are the one source that can stop the service instead of warning it.
`LOCAL_DATA_PATH` unset or naming something unreadable, `LOCAL_DATA_PATH` and `DATA_PATH` overlapping,
or a file in the input directory that cannot be used — each of those is a
configuration you are standing next to, will not fix itself, and would otherwise be discovered as
`/api` quietly answering from the bundled data instead. The same problems arising later, once the
service is running and serving, are logged and retried rather than fatal.

# tests

```sh
npm install
npm test
```

The suite boots the real Express app with `LOCAL_DATA_PATH` pointed at `test/fixtures/statCalcData`
and asserts what `/api` returns over HTTP. That is [the local-file source](#local-files) doing its
ordinary job, not a test harness: the feature and the test seam are the same mechanism, which is why
the suite needs no mocking, no network and no swgoh-comlink instance, and why there is no test-only
branch anywhere in the production code. It runs on Node's built-in test runner, so there is nothing
extra to install. The service reads its configuration when it is required, so a test file that needs
different environment variables — a narrowed `LANGUAGES`, say — boots its own copy in its own file.

One test cuts every route out of the process — `http`, `https`, `net`, `dns`, `fetch` — and then runs
a full cold start and update from local files, so "makes no outbound calls" is asserted by taking the
outbound calls away rather than by inspection. Another changes the fixture directory under a running
service and waits for `/api` to answer differently, which is the sidecar story end to end.

There are two committed fixtures and they hold the same data: `test/fixtures/statCalcData` in this
service's own layout, and `test/fixtures/gamedataClone` in the layout a clone of the gamedata
repository has — the second derived from the first, so a test can assert that both produce
byte-identical output and mean it. Regenerate both with `node test/fixtures/generate.js` after
refreshing the bundled zip, then re-check the stat values pinned in `test/api.test.js` against the
new data. See [bundled data](#bundled-data) for the whole procedure.

One test does not use the fixtures at all: it cold-starts the service over an empty working
directory with its source pointed at a dead port, which is what every fresh container does, and
asserts that `/api` answers with correct stats in all fourteen languages out of
[the bundle](#bundled-data) — and that the service says so. That is the one startup nobody watches,
and the only one where being wrong means a container that serves nothing. The same file checks that
the committed zip is fit to ship, using the same checks `npm run bundle:refresh` applies to a zip it
has just built, so a half-built bundle is caught by the suite rather than by an operator.

The [gamedata repository](#the-gamedata-repository) tests stand up a loopback HTTP server that
behaves the way raw.githubusercontent.com was measured to behave — gzip negotiation, and a
different entity tag per content encoding — so what they pin is the real conditional-request and
backoff behaviour rather than a restatement of the code. Nothing in the suite reaches the internet.

Two tests in it are memory tests, and they are there because streaming the localization decode is a
requirement that a later change could satisfy on paper while quietly breaking — `JSON.parse` is one
line away and every other test would still pass. Each generates a 400MB localization document, reads
it in a child process, and asserts that peak resident memory stayed below the size of the document,
which is a thing you cannot do while holding it. One reads it over HTTP and one reads it off disk
through `LOCAL_DATA_PATH`, because those are separate readers over the same layout. They take about
two seconds each and need nothing installed.

`npm test` deliberately does not cover the *whole update's* memory, which needs docker, a real
update and several minutes. That is `npm run test:memory`, described under
[memory usage](#memory-usage).

# building with docker
docker build -t swgoh-stats .

# running with docker

docker run --rm -it -p 3223:3223 --env-file .env swgoh-stats

# sample .env file

```
NODE_ENV=production
PORT=3223
CLIENT_URL=http://swgoh-comlink:3000
```

An air-gapped deployment, running from files on disk and reaching nothing:

```
NODE_ENV=production
PORT=3223
DATA_SOURCE=local
LOCAL_DATA_PATH=/input
DATA_PATH=/app/statCalcData
```

```sh
docker run --rm -it -p 3223:3223 --env-file .env \
  -v $(pwd)/snapshot:/input:ro \
  -v $(pwd)/statCalcData:/app/statCalcData \
  swgoh-stats
```

The input volume is mounted read-only because the service never writes to it, and mounting it that
way means nothing else can either.

# example script for updating from github docker repository

This script assumes that you set up a docker network ahead of time for swgoh-stats and swgoh-comlink to communicate on, with a command like `docker network create swgoh-comlink`.  If you do not create a network for the containers to talk to each other, you will likely need to use the public IP of your docker host (the IP reported for eth0 in `ifconfig`) and ensure that any OS level firewall like `ufw` will permit the traffic.

```sh
docker pull ghcr.io/swgoh-utils/swgoh-stats:latest
docker stop swgoh-stats
docker rm swgoh-stats
docker run --name=swgoh-stats \
  -d \
  --restart always \
  --network swgoh-comlink \
  --env-file .env-swgoh-stats \
  -p 3223:3223 \
  -u $(id -u):$(id -g) \
  -v $(pwd)/statCalcData:/app/statCalcData \
  ghcr.io/swgoh-utils/swgoh-stats:latest
```
