# Research: the comlink contract — items, segments, and streaming

Measured 2026-07-30 while planning the configurable data sources added in 2.1.0.

## Evidence grades

Every claim below is tagged with how it was established. There is no running comlink instance,
so **nothing here is verified against a live server.**

| Grade | Meaning |
| --- | --- |
| **[CODE]** | Read directly from the installed stub source. Highest trust — this is the code that will run. |
| **[SPEC]** | Read from the first-party OpenAPI document shipped as a release asset by the comlink service itself. Authoritative for the request/response contract, but describes the *service*, which we cannot exercise. |
| **[WIKI]** | Read from the first-party `swgoh-utils/swgoh-comlink` GitHub wiki. First-party prose; less rigorous than the spec. |
| **[MEASURED]** | Measured locally on this machine with Node 26 against real game data pulled from `swgoh-utils/gamedata`, reproducing the code path by hand. Numbers are real; the *inputs* are close stand-ins, not literal comlink responses. |
| **[INFERRED]** | Reasoned from the above. Called out explicitly wherever it appears. |

### Primary sources

- `node_modules/@swgoh-utils/comlink/index.js` — the installed stub, v2.0.0 (269 lines, entire client).
- `openapi.json` from [swgoh-comlink v4.4.1](https://github.com/swgoh-utils/swgoh-comlink/releases/download/v4.4.1/openapi.json) (OpenAPI 3.1.0, `info.version` 0.40.1), cross-checked against the v4.1.1 asset.
- [swgoh-comlink wiki: Game Data](https://github.com/swgoh-utils/swgoh-comlink/wiki/Game-Data).
- [`swgoh-utils/gamedata`](https://github.com/swgoh-utils/gamedata) — real collection payloads, used for sizing, plus `gameDataItems.json`, a machine-readable copy of the items enum.

---

## The two findings that bind the design

Stated up front because they invert what the ticket expected.

1. **Per-language localization IS available on the comlink path, download-side.** The ticket
   anticipated a "no". The answer is **yes**: the `/localization` payload `id` accepts a locale
   suffix (`":ENG_US"`), and the installed stub already passes `id` through untouched — so
   `getLocalizationBundle(`${version}:ENG_US`, false)` works **with no stub change and no HTTP
   bypass**. [SPEC] + [CODE]. Measured effect: peak RSS **299.6 MiB → 89.0 MiB**, bytes on the
   wire **38.6 MiB → 2.8 MiB**. This means ticket 04 does *not* have to settle for a decode-side
   filter on the comlink path.
2. **Streaming is flatly unavailable through the stub, and `USE_UNZIP=true` is the OOM.** Every
   stub method hardcodes `responseType: 'json', resolveBodyOnly: true` with no options
   passthrough, so nothing can be streamed. [CODE] More urgently: the `USE_UNZIP=true` path
   **peaks at 947.4 MiB — 435 MiB over the 512 MB ceiling** [MEASURED]. The default
   (`unzip=false`) path peaks at 299.6 MiB. If the observed OOM happened with `USE_UNZIP=true`,
   that is the whole explanation.

---

## 1. `getGameDataWithItems`

### Answer

The method exists and the `feature/use-items` branch is **correct in every particular I can
check without a live server**. Signature is `getGameDataWithItems(version, items, includePveUnits = true)`
[CODE]. All seven bit values and all seven enum names in the branch's comment verify exactly
against the first-party items map. The apparent eight-vs-seven discrepancy resolves cleanly:
**`table` and `xpTable` share a single bit, `32` ("AllTables")** — so seven bits cover eight
collections, with nothing missing. The branch's `BigInt` and its `String()` wrapper are both
load-bearing, not stylistic.

Size: the eight collections total **~71 MiB** against **200+ MB** for an unfiltered
`getGameData()` — roughly a **3x** reduction. But see the caveat at the end of this section:
that is not the win it appears to be.

### Evidence

Stub, `index.js:127-137` — note the argument order (`version`, `items`, `includePveUnits`),
which the branch calls correctly:

```js
async getGameDataWithItems(version, items, includePveUnits = true) {
  return await this._postRequestPromiseAPI(`/data`, {
    "payload": {
      "version": version,
      "includePveUnits": includePveUnits,
      "items": items
    }
  })
```

Note it sends **no `requestSegment` key at all** — relevant to question 2.

The spec types `items` as a **string**, not a number [SPEC]:

> `"items": { "type": "string", "description": "Mutually exclusive with the requestSegment parameter. Uses a binary bit mask converted to integer string where each collection to include in the response is represented by its digit being set to 1 to include, 0 to not include." }`

**The `xpTable` question.** The wiki's copyable items list is unambiguous [WIKI]:

```json
"skill": "4",
"equipment": "8",
"xpTable": "32",
"table": "32",
```

and the narrative confirms the grouping is deliberate — bit 32 is listed as `tables | 32` with
`xpTable` and `table` nested beneath it. `gameDataItems.json` in the gamedata repo names that
bit `AllTables: 32`, matching the branch's comment verbatim.

**Verification of the branch's mask**, checked against `gameDataItems.json`:

| Branch enum name | Branch value | First-party value | |
| --- | --- | --- | --- |
| `SkillDefinitions` | 4 | 4 | OK |
| `EquipmentDefinitions` | 8 | 8 | OK |
| `AllTables` | 32 | 32 | OK (covers `table` **and** `xpTable`) |
| `StatProgression` | 4194304 | 4194304 | OK |
| `StatMod` | 33554432 | 33554432 | OK (covers `statMod` and `statModSet`) |
| `RelicTierDefinitions` | 68719476736 | 68719476736 | OK |
| `UnitDefinitions` | 137438953472 | 137438953472 | OK |

Union = **`"206196178988"`**, which is exactly what the branch's `GAME_DATA_ITEMS` evaluates to
[MEASURED].

**Why `BigInt` is required, not stylistic.** JavaScript's `|` coerces operands to **int32**. The
same expression written with plain numbers silently wraps [MEASURED]:

```
BigInt mask                  = 206196178988   <- correct
naive Number OR (int32 wrap) =     37748780   <- silently drops relicTierDefinition AND units
```

So a well-meaning "simplification" that removes the `n` suffixes would quietly stop fetching
units and relic tiers. Worth a comment in the code if this branch lands.

**Why `String()` is required.** `JSON.stringify` throws on a BigInt —
`TypeError: Do not know how to serialize a BigInt` [MEASURED]. The stub JSON-serialises the
payload twice: once in `got`'s `json:` option (`index.js:79`) and once inside HMAC signing
(`index.js:17`, `hash.update(body ? JSON.stringify(body) : "")`). A raw BigInt would throw in
signing before the request was ever made. `String()` also matches the spec's declared
`"type": "string"`. The branch gets this right.

### Size, and the caveat that matters

Measured uncompressed sizes of the eight collections, from `swgoh-utils/gamedata` [MEASURED]:

| Collection | Size |
| --- | --- |
| `units` | **63.42 MiB** |
| `statProgression` | 3.52 MiB |
| `skill` | 2.74 MiB |
| `equipment` | 0.93 MiB |
| `table` | 0.21 MiB |
| `relicTierDefinition` | 0.04 MiB |
| `xpTable` | 0.01 MiB |
| `statModSet` | 0.004 MiB |
| **Total** | **~70.9 MiB** |

Against `requestSegment: 0` at "200+ MB" [WIKI], that is a solid ~3x cut in bytes transferred.

**The caveat:** `units` alone is 63.4 MiB — **89% of the total**, and it is indivisible. There
is no bit that splits it. Because the stub buffers and parses the entire response, the peak cost
is set almost entirely by `units`, and `items` cannot reduce it. Measured, walking
buffer → string → `JSON.parse` on the real `units` collection [MEASURED]:

```
baseline RSS               :  45.0 MiB
after Buffer (63.4 MiB)    : 196.2 MiB
after Buffer -> string     : 259.6 MiB
after JSON.parse           : 317.4 MiB   <- all three live simultaneously
```

**~272 MiB above baseline for one collection.** `items` and `requestSegment: 3` land in the same
place, because both must carry `units`. Ticket 05 should treat this — not the localization
bundle — as the game-data floor.

---

## 2. Items versus segments

### Answer

**They cannot be combined — the service declares them mutually exclusive** [SPEC], and the stub
makes combining them impossible anyway, since `getGameData` sends only `requestSegment` and
`getGameDataWithItems` sends only `items`, with no method sending both [CODE].

**Items supersedes segments on bytes transferred** (~71 MiB in one request vs ~150 MB across
three), **but not on peak memory**, for the `units` reason above. Segments' one genuine
advantage is that its peak is *sequential* — three separate buffer/parse cycles that can be
GC'd between — whereas items is a single larger response. Both are dominated by whichever
request carries `units`.

**What a too-old server does: I could not determine this, and it is an open question.** See below.

### Evidence

The spec states the exclusivity on both parameters [SPEC]:

> `items`: "Mutually exclusive with the requestSegment parameter."
> `requestSegment`: "Mutually exclusive with the items parameter."

Segment → collection mapping, with the collections this service needs marked [WIKI]:

| Segment | Size | Collections we consume |
| --- | --- | --- |
| 0 | 200+ MB | all eight |
| 1 | ~50 MB | `equipment`, `skill`, `table`, `xpTable` |
| 2 | ~50 MB | `statModSet`, `statProgression` |
| 3 | 80+ MB (50+ MB with `includePveUnits: false`) | `relicTierDefinition`, `units` |
| 4 | ~25 MB | *(none)* |

`/enums` gives `GameDataSegment` five entries — `GAMEDATA_SEGMENT_ALL: 0` plus `1..4` [MEASURED,
from the gamedata repo's `enums.json`].

### Two latent bugs in the existing `USE_SEGMENTS` loop

Both are pre-existing on `main`, unrelated to the items branch, but ticket 05 should know:

**(a) Segment 4 is never fetched.** `src/dataBuilder.js:318` bounds the loop at
`segments.length - 1`:

```js
const segments = Object.entries(GameDataSegment);
let found = 0;
for (let i = 0; i < segments.length - 1; i++) {
```

With five enum entries the loop runs `i = 0..3`; `i = 0` is segment 0 and is skipped by
`if (!val) continue`. So it fetches segments **1, 2, 3 only**. This is *accidentally* correct
today — segment 4 holds none of the eight collections — but it is not correct *by design*. If CG
ever moves one of the eight into segment 4, `USE_SEGMENTS` silently produces incomplete game
data rather than failing.

**(b) The early-exit does not exit.** `src/dataBuilder.js:332-334` logs that it can stop, then
keeps looping:

```js
if (found === collections.length) {
  console.log(`Found all data collections by segment ${val}, no need to continue`);
}
```

No `break`. Harmless today only because (a) already caps the loop at segment 3, which is where
the last collection is found.

### Open question: behaviour against a server too old for `items`

**I could not establish this.** Two candidate behaviours, with materially different consequences:

- If the server validates the request body against its own schema, the payload declares
  `"additionalProperties": false` [SPEC], so an unknown `items` key would be rejected with a
  4XX. Clean, loud failure.
- If the server ignores unknown keys, the request carries no `requestSegment` at all
  (`index.js:127-137`), which would likely default to segment 0 — a **silent 200+ MB download**,
  the worst possible outcome under a memory ceiling.

I have no way to distinguish these without a live old server. Mitigating context: `items` is
present in the earliest comlink 4.x spec still published (v4.1.1, 2026-04-06), and this project
already requires comlink 4.0.0+ (commit `2788a5a`, "support for comlink 4.0.0"). Only GitHub's
five most recent releases remain available, so I could not date `items` further back or test a
3.x server. **If `USE_ITEMS` ships, it should be treated as opt-in with a documented minimum
comlink version, not auto-detected.**

---

## 3. Per-language localization

### Answer

**Yes — the service supports requesting a single language, and the installed stub can already do
it unmodified.** This contradicts the outcome the ticket anticipated, and it means language
subsetting on the comlink path can be **download-side**, not merely a decode-side filter.

The mechanism is a suffix on the bundle id, not a separate parameter: append `":<LOCALE>"` to
the `id` from `/metadata`.

### Evidence

The spec's `/localization` request schema [SPEC] — the description is the whole finding:

> `"id": { "type": "string", "minLength": 22, "description": "The localization bundle ID from the /metadata response can be appended with the locale desired to decrease the response size, example: ':ENG_US'" }`

Present identically in both the v4.4.1 and v4.1.1 spec assets, so it is not a brand-new
addition.

Critically, the stub passes `id` straight through with no parsing or validation
(`index.js:139-148`):

```js
async getLocalizationBundle(id, unzip = false) {
  return await this._postRequestPromiseAPI(`/localization`, {
    "unzip": unzip ? true : false,
    "payload": {
      "id": id
    }
  })
```

So `getLocalizationBundle(`${versionString}:ENG_US`, unzip)` requires **no stub change, no fork,
no HTTP bypass**. The `minLength: 22` constraint is satisfied comfortably — a suffixed id is
strictly longer than a bare one.

There is **no** separate per-language method on the stub. The full method list is `getUnitStats`,
`getEnums`, `getEvents`, `getGameData`, `getGameDataWithItems`, `getLocalizationBundle`,
`getMetaData`, `getNameSpaces`, `getGuild`, `getGuildLeaderboard`, `getGuildsByCriteria`,
`getGuildsByName`, `getPlayer`, `getPlayerArenaProfile`, `getSegmentedContent` [CODE]. The id
suffix is the only route.

### Measured effect

Single-language vs all-fourteen, same code path [MEASURED]:

| | 14 languages | 1 language | Ratio |
| --- | --- | --- | --- |
| zip `Z` | 29.0 MiB | 2.1 MiB | 14x |
| base64 on the wire | 38.6 MiB | 2.8 MiB | 14x |
| **peak RSS** | **299.6 MiB** | **89.0 MiB** | **3.4x** |

### Open questions — flagging rather than guessing

- **Unverified against a live server.** This is a spec read. The behaviour is documented by the
  service's own OpenAPI asset, which is the strongest source available without a running
  instance, but it is not the same as having seen it work. **Verify before designing on it.**
- **Response shape when subsetted.** I assume the response is still
  `{localizationBundle: <base64 zip>}` containing a single `Loc_<LOCALE>.txt` entry, because the
  response schema does not vary by request. Not confirmed.
- **Whether `Loc_Key_Mapping.txt` is still included** in a subsetted bundle. It exists in the
  gamedata repo as a separate small file; this service does not currently consume it, so this is
  probably moot, but I did not establish it.
- **Locale token spelling.** The spec's only example is `ENG_US`. The 14 tokens implied by the
  gamedata repo filenames are `ENG_US`, `CHS_CN`, `CHT_CN`, `FRE_FR`, `GER_DE`, `IND_ID`,
  `ITA_IT`, `JPN_JP`, `KOR_KR`, `POR_BR`, `RUS_RU`, `SPA_XM`, `THA_TH`, `TUR_TR`. I did not
  confirm the service accepts all fourteen, nor what it does with an unknown locale.
- **Whether N single-language calls beat one bundled call.** 14 sequential subsetted requests
  would hold ~89 MiB peak instead of ~300 MiB, at the cost of 14 round trips and 14x the request
  overhead. Rate limits are ~20 req/s [service README], so 14 requests is not a concern.
  A design option for ticket 04/05, not something this ticket decides.

---

## 4. Streaming the bundle

### Answer

**No. The stub cannot stream, cannot return a raw response, and cannot be configured to.** Every
request funnels through two private helpers that hardcode full buffering, and the constructor
accepts no `got` options to override it. [CODE]

A direct HTTP bypass **is** feasible — the endpoint is an ordinary signed POST — but it requires
re-implementing HMAC signing, because the signing function is module-private and not exported.
And a bypass alone buys much less than it appears to, because the base64-in-JSON envelope
defeats naive streaming.

**Given finding 3, streaming is probably the wrong lever anyway.** Per-language requests get the
peak to 89 MiB with a one-line change; streaming is a large engineering effort for a comparable
result.

### Evidence

All POSTs go through `index.js:70-87`, all GETs through `index.js:89-99`. Both hardcode the same
three options:

```js
return await got(`${this.url}${uri}`, {
  method: method,
  headers: headers,
  json: payload,
  decompress: this.compression,
  responseType: 'json',      // <- forces full buffer + JSON.parse
  resolveBodyOnly: true      // <- discards the response object entirely
})
```

`resolveBodyOnly: true` is the decisive one: even the `got` response object — from which a
stream might otherwise be reachable — is thrown away before the caller sees anything.

The constructor (`index.js:25-34`) accepts only `url`, `statsUrl`, `accessKey`, `secretKey`,
`log`, and `compression`. **There is no options passthrough of any kind.** `got` 11.8.6 (the
pinned dependency) does support `isStream: true`, so the capability exists in the transport and
is simply not surfaced.

Minor related observation: `_getRequestPromiseAPI(uri, json = true)` declares a `json` parameter
that is never referenced in the body (`index.js:89-99`) — dead parameter, possibly a vestige of
an intended raw-response mode.

### Measured peak on the current default path

Reproducing `updateLocalizationBundle()` with `unzip=false` against a realistic 14-language
bundle [MEASURED]:

```
baseline                                        50.1 MiB
1. got: raw response Buffer                    230.5 MiB
2. got: Buffer -> string                       230.6 MiB
3. got: JSON.parse -> {localizationBundle}     269.3 MiB
4. Buffer.from(b64) [dataBuilder:367]          269.3 MiB
5. JSZip.loadAsync [dataBuilder:366-367]       272.9 MiB
6. after decoding language 1/14                298.6 MiB
6. after decoding language 14/14               299.6 MiB

PEAK RSS: 299.6 MiB   (212 MiB under the 512 MB ceiling)
```

So the default path, on its own, **does fit** — with roughly 40% headroom. The live-at-once set
is three ~38.6 MiB copies of the base64 (got's buffer, got's string, the parsed property) plus
the 29.0 MiB decoded `Buffer` plus JSZip's ~29 MiB internal copy.

One mildly reassuring detail: base64 is pure ASCII, so V8 stores it as a one-byte string. The
string copy costs 1x, not 2x. This is *not* true of the unzip path — see below.

### The actual budget-breaker: `USE_UNZIP=true`

`updateLocalizationBundle()` branches on `this.useUnzip` (`dataBuilder.js:353, 365-371`). With
`USE_UNZIP=true` the service returns all fourteen languages as raw JSON strings. Same
measurement harness [MEASURED]:

```
baseline                                          43.4 MiB
1. got: raw response Buffer                      213.7 MiB
2. got: Buffer -> string                         549.8 MiB   <- +336 MiB
3. got: JSON.parse -> {lang: text}               882.3 MiB
4. Object.entries [dataBuilder:370]              882.3 MiB
5. during split() of language 1/14               887.8 MiB

PEAK RSS: 947.4 MiB   -- 435 MiB OVER the 512 MB ceiling
```

The response body is **168.3 MiB** of JSON. The step-2 jump is the important mechanism:
localization text contains non-ASCII, so V8 cannot use a one-byte string and allocates
**UTF-16 — exactly 2x**, 168.3 → 336.6 MiB. That doubling does not occur on the base64 path.

`processFileContentsByLine` (`dataBuilder.js:58-72`) then does `content.split(/\n/g)`,
materialising ~70,560 separate strings per language on top of everything else.

**Conclusion: `USE_UNZIP=true` cannot fit in 512 MB and never could.** If the OOM was observed
with that flag set, this is a complete explanation and no redesign is needed to fix it — just
don't use it. Ticket 05 should probably deprecate or hard-disable this flag. (Note the
additive-only constraint: the flag must keep existing, but its default is already `false`.)

### If a bypass is nonetheless wanted

The signing algorithm, from `index.js:5-22` [CODE] — `signPostRequest` is module-private
(`module.exports` is the class alone, `index.js:24`), so a bypass must reimplement it:

```js
const hmac = crypto.createHmac('sha256', secretKey);
const reqTime = `${new Date().getTime()}`;
headers['X-Date'] = reqTime;
hmac.update(reqTime);                                  // request time
hmac.update(method);                                   // 'POST'
hmac.update(uri);                                      // '/localization'
const hash = crypto.createHash('md5');
hash.update(body ? JSON.stringify(body) : "");
hmac.update(hash.digest('hex'));
headers['Authorization'] = `HMAC-SHA256 Credential=${accessKey},Signature=${hmac.digest('hex')}`;
```

Two practical constraints: the bytes sent must be **byte-identical** to the `JSON.stringify(body)`
that was hashed, and when `accessKey`/`secretKey` are empty the stub signs nothing at all
(`index.js:7`), so unsecured deployments need no signing.

**But streaming the response is still awkward**, because the zip arrives base64-encoded *inside a
JSON string*. A streaming consumer needs a streaming JSON parser feeding a streaming base64
decoder feeding a streaming unzip — and ZIP central directories live at the *end* of the file,
so `JSZip` cannot operate incrementally on a forward-only stream regardless. This is a real
project, not an afternoon. **Recommend the `:LOCALE` suffix instead.**

---

## 5. `getEnums` and `getMetaData` cost

### Answer

**Both are cheap and neither is a memory concern: `/enums` is ~31 KiB, `/metadata` is ~41 KiB**
[MEASURED, via the gamedata repo's mirrored `enums.json` and `meta.json`]. At five-minute polling
that is ~41 KiB every interval — negligible.

**`buildMetaData`'s result is not needed at all — the function returns `undefined`.** It is dead
code and can be deleted outright, along with the `formattedData` local and the `getEnums()` call
that accompanies it.

There is, however, **redundant request traffic** worth cleaning up (details below).

### Evidence

`/enums` — 32,030 bytes of payload, 111 top-level enums. The only one this service uses is
`GameDataSegment`, and only when `USE_SEGMENTS` is on:

```json
{"GAMEDATA_SEGMENT_ALL":0,"GAMEDATA_SEGMENT_1000":1,"GAMEDATA_SEGMENT_2000":2,"GAMEDATA_SEGMENT_3000":3,"GAMEDATA_SEGMENT_4000":4}
```

`/metadata` — 42,203 bytes of payload across 19 keys. The breakdown is lopsided:

| Key | Bytes | Used by this service? |
| --- | --- | --- |
| `config` | **40,156** (550 entries) | only by dead code |
| `eadpParameters` | 604 | no |
| `serverProperty` | 465 | no |
| `qualityData` | 247 | no |
| `clientCache` | 102 | no |
| `latestGamedataVersion` | 31 | **yes** |
| `latestLocalizationBundleVersion` | 24 | **yes** |
| *(12 others)* | ~570 | no |

**95% of the metadata response is `config`, and `config` feeds only dead code.** The two fields
actually consumed total **55 bytes**.

**`buildMetaData` is dead.** `src/dataBuilder.js:455-462` in full:

```js
function buildMetaData(metaData) {
  let i = metaData.config.length;
  const configMap = {};
  while (i--) {
    const config = metaData.config[i];
    configMap[config.key] = config.value;
  }
}
```

No `return`. It builds `configMap` across all 550 entries and discards it. Its sole caller,
`src/dataBuilder.js:412`, therefore always assigns `undefined`:

```js
const formattedData = buildMetaData(metaData);
```

`formattedData` is never read. Beyond being pointless, it is a latent crash: `metaData.config.length`
throws a `TypeError` if `config` is ever absent from the response — a real possibility given
`config` is not marked required in the spec. Deleting the function removes a failure mode and
gains nothing to lose.

### Redundant requests in `updateCheck`

`src/dataBuilder.js:396-413`. On the polling path — `_enablePolling` (`:244-257`) has already
fetched metadata and passes both versions down through `listenForUpdates` (`:265`) — so
`gameVersion` and `localizationVersion` are both truthy and the first block is skipped. `metaData`
is therefore still `undefined` when control reaches `:409`:

```js
if (!metaData && (shouldUpdateGameData || shouldUpdateLocalization)) {
  metaData = await this.clientStub.getMetaData();   // redundant: poller just fetched this
  enums = await this.clientStub.getEnums();         // used only by dead code below
  const formattedData = buildMetaData(metaData);    // returns undefined
}
```

So every polling-triggered update issues:

- **a second `getMetaData()`**, duplicating what the poller fetched moments earlier;
- **a `getEnums()`** whose result is assigned to `enums` and never read — and when `USE_SEGMENTS`
  is on, `updateGameData` calls `getEnums()` *again* at `:301`, making **two `/enums` calls per
  update**.

All three lines can be deleted. Savings are trivial in bytes (~73 KiB per update) but it removes
two network round trips from the update path and eliminates the dead code and its latent
`TypeError`.

---

## Summary of open questions

Carried forward rather than guessed:

1. **The `:LOCALE` suffix is spec-read, not live-verified.** Highest-value item to confirm
   against a real comlink instance before ticket 04 designs on it.
2. **Response shape of a subsetted localization request** — assumed unchanged; unconfirmed.
3. **Whether all 14 locale tokens are accepted**, and the failure mode for an unknown locale.
4. **What a pre-`items` comlink server does** with an `items` payload — clean 4XX, or a silent
   200 MB segment-0 download. Undeterminable without an old server; argues for `USE_ITEMS` being
   explicitly opt-in with a documented minimum comlink version.
5. **Whether `Loc_Key_Mapping.txt` accompanies a subsetted bundle.** Probably moot.
6. **Measurement inputs are stand-ins.** Sizes come from `swgoh-utils/gamedata`, and the
   localization bundles were reconstructed by re-encoding real loc data into comlink's
   pipe-delimited-in-a-zip shape. Magnitudes and ratios are sound; exact byte counts against a
   live comlink will differ somewhat.
