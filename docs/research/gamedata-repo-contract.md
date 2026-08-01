# Research: the `swgoh-utils/gamedata` contract

Measured 2026-07-31 while planning the configurable data sources added in 2.1.0.

## Provenance of every number below

All figures were measured against a single pinned snapshot, so they are reproducible:

| Thing | Value |
| --- | --- |
| `swgoh-utils/gamedata` HEAD | `0dc8caf99a68f12d36da1619846a3fcebee38ecf` (2026-07-28T17:49:59Z, commit message `0.40.2:A0y4VNgeTKaWaXgEbWR2Lg`) |
| `gameVersion` | `0.40.2:A0y4VNgeTKaWaXgEbWR2Lg` |
| `localeVersion` | `MQ6wxT78QUKYYWSf0FMT8w` |
| `assetVersion` | `100043` |
| Node used for measurements | v26.5.0, macOS arm64 |
| Comparison baseline | `gameData.json` + 14 `<lang>.json` inside `src/statCalcData.zip`, game `0.38.1:KXhT2Xh5TDyolkfWbMedww`, locale `mpomIBgkS_CFcTWMxKn5ZA` |

Scripts live in `$TMPDIR/gd` (throwaway); each one is reproduced inline below.

> **Node version caveat.** Measurements ran on Node v26.5.0 because that is what the
> research host had. Every API used (`zlib.createBrotliDecompress`, `zlib.brotliDecompressSync`,
> `stream/promises.pipeline`, `string_decoder`) has been stable since Node 10.16, so the
> *shape* of the result holds on Node 20; the absolute RSS numbers could shift by tens of MB
> on a different V8. **Open question: re-run `full_update_sim.js` on the actual production
> Node 20 image before treating 113 MB as a hard number.**

---

## Headline — the three things that change the design

1. **Streaming brotli decode is viable, and it is the difference between fitting and not
   fitting.** A full 14-language update peaks at **305 MB RSS** buffered versus **113 MB RSS**
   streamed, in a process that also holds `gameData` resident. Buffered is not merely wasteful,
   it is ~60% of the 512 MB ceiling before Express, the HTTP server, and a concurrent request
   are accounted for. See Q3.
2. **The repo's `gameData.json` is a genuine drop-in** for `@swgoh-utils/swgoh-stat-calc` —
   all 410 units compute successfully with zero modification and zero `buildData()`. `_mastery`
   tables and `masteryModifierID` are both present. See Q6.
3. **`gameVersion` and `localeVersion` move independently**, which means a game-data update does
   *not* have to drag 14 languages through memory with it. But the 14 languages move as one
   block — there is no per-language change signal. See Q4.

Two smaller findings that will bite if missed:

- **There is no non-brotli fallback any more.** `Loc_ENG_US.txt.json` (and every other plain
  `.txt.json`) now 404s. Brotli decode is mandatory, not an optimisation. (Q3)
- **The `[color]Name (ABBR)[-]` decoration survives in 5 of 14 languages, and
  `processLocalizationLine`'s strip regex fails on every one of them** — already, today, in the
  comlink path. Not a regression this work introduces, but the spec should decide whether to
  fix it. (Q1)

---

## 1. Localization file shape

### Answer

- **Envelope: yes.** `Loc_<LANG>.txt.json.br` decodes to
  `{"version": "<localeVersion>", "data": { "<locKey>": "<value>", ... }}` — the same
  `{version, data}` envelope the README describes for collections. `data` is a **flat
  string→string map**, exactly 70,55x entries per language. `processLocalizationLine`'s
  pipe-splitting does not apply at all.
- **Keys match `statEnumMap.json`'s `nameKey` values — 59 of 62.** The three absentees are
  identical in all 14 languages: `None` (id 0), `UnitStat_Intelligence` (id 4),
  `UnitStat_Taunt` (id 59).
- **Decoration: yes, in 5 languages — and the existing regex does not strip it.**
- **Decoded size of one language file:** English is **12,814,283 bytes** from 1,507,619 bytes
  brotli (8.50×). The largest is Thai at **29,578,151 bytes** from 2,103,745 (14.06×).

### Evidence

`allVersions.json` → 14 `Loc_*.txt.json.br` + `Loc_Key_Mapping.txt.json.br`, all at
`localeVersion`. Decoded sizes, entry counts and emitted output per language:

| lang | brotli B | decoded B | ratio | `data` entries | nameKey hits | emitted `<lang>.json` B |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| CHS_CN | 1,599,108 | 12,705,833 | 7.95 | 70,560 | 59 | 1,124 |
| CHT_CN | 1,580,446 | 12,606,886 | 7.98 | 70,560 | 59 | 1,137 |
| ENG_US | 1,507,619 | 12,814,283 | 8.50 | 70,560 | 59 | 1,278 |
| FRE_FR | 1,645,611 | 15,748,862 | 9.57 | 70,558 | 59 | 1,464 |
| GER_DE | 1,634,340 | 14,731,822 | 9.01 | 70,559 | 59 | 1,511 |
| IND_ID | 1,567,673 | 13,862,369 | 8.84 | 70,560 | 59 | 1,289 |
| ITA_IT | 1,556,758 | 14,763,709 | 9.48 | 70,559 | 59 | 1,433 |
| JPN_JP | 1,583,910 | 16,150,743 | 10.20 | 70,560 | 59 | 1,466 |
| KOR_KR | 1,608,771 | 14,890,365 | 9.26 | 70,560 | 59 | 1,208 |
| POR_BR | 1,589,547 | 14,385,391 | 9.05 | 70,561 | 59 | 1,464 |
| RUS_RU | 1,890,805 | 22,807,182 | 12.06 | 70,559 | 59 | 2,372 |
| SPA_XM | 1,604,818 | 14,815,151 | 9.23 | 70,577 | 59 | 1,417 |
| **THA_TH** | **2,103,745** | **29,578,151** | **14.06** | 70,559 | 59 | 3,043 |
| TUR_TR | 1,579,271 | 14,116,769 | 8.94 | 70,560 | 59 | 1,283 |
| **total** | **23,052,422** | **223,977,516** (213.6 MiB) | | | | **21,489** |

The map's "~1.5 KB emitted per language" is confirmed: 1.1–3.0 KB. The whole point of the
memory work is that ~224 MB of intermediate produces 21 KB of output.

#### The three missing stat keys

`None` (id 0) and `UnitStat_Taunt` (id 59) are **also absent from the bundled comlink-derived
files** (`statCalcData/*.json` have 60 keys, no `0`, no `59`), so they are pre-existing and cost
nothing.

`UnitStat_Intelligence` (id 4) is **present in the bundled comlink data and absent from the
gamedata repo**. This is a genuine 59-vs-60 key drift. The cause is an upstream game rename, not
a repo defect — the raw decoded text contains:

```
ENG_US   "UnitStat_Intelligence_TU7":"Tactics"
CHS_CN   "UnitStat_Intelligence_TU7":"[00FF4B]战术(TAC)[-]"
CHT_CN   "UnitStat_Intelligence_TU7":"戰術"
```

`UnitStat_Intelligence` itself appears nowhere in any of the 14 files, and `Loc_Key_Mapping`
offers no redirect for it (see Q2). The stat was renamed Intelligence → Tactics and re-keyed with
a `_TU7` suffix, matching the `_TU5V` suffixes already in `statEnumMap.json` for ids 12–15.

> **Open question for the spec.** Comlink is unreachable from this research host, so I could not
> confirm that comlink's *current* `Loc_ENG_US.txt` also lacks `UnitStat_Intelligence`. If it
> does (near-certain — same upstream source), the two sources agree and the fix is to add
> `UnitStat_Intelligence_TU7` as the `nameKey` for id 4 in `src/statEnumMap.json`, which benefits
> both sources. If comlink still carries the old key, then the two sources disagree on id 4 and
> the spec has to say which wins. **This must be checked in ticket 03.**

#### Decoration: present, and the existing strip regex is broken

`processLocalizationLine` strips with:

```js
val.replace(/^\[[0-9A-F]*?\](.*)\s+\(([A-Z]+)\)\[-\]$/, (m,p1,p2) => p1)
```

Scanning every stat `nameKey` in every language against that exact regex:

| lang | stat values carrying `[…]` markup | values the regex actually matches |
| --- | ---: | ---: |
| CHS_CN | 2 | **0** |
| JPN_JP | 2 | **0** |
| RUS_RU | 2 | **0** |
| THA_TH | 1 | **0** |
| TUR_TR | 2 | **0** |
| other 9 | 0 | 0 |

The offending values, and why the regex misses each:

```
CHS_CN id2 UnitStat_Strength "[00FF4B]力量(STR)[-]"              -> no whitespace before "(", `\s+` fails
CHS_CN id3 UnitStat_Agility  "[00FF4B]敏捷(AGI)[-]"              -> same
JPN_JP id2 UnitStat_Strength "[00FF4B]力(STR)[-]"                -> same
JPN_JP id3 UnitStat_Agility  "[00FF4B]俊敏性(AGI)[-]"            -> same
THA_TH id2 UnitStat_Strength "[00FF4B]ความแข็งแกร่ง(STR)[-]"      -> same
RUS_RU id2 UnitStat_Strength "[00FF4B]Сила (СИЛ)[-]"            -> abbreviation is Cyrillic, `[A-Z]` fails
RUS_RU id3 UnitStat_Agility  "[00FF4B]Ловкость (ЛОВ)[-]"        -> same
TUR_TR id2 UnitStat_Strength "[00FF4B]Güç (GÜÇ)[-]"             -> Ü/Ç are not `[A-Z]`
TUR_TR id3 UnitStat_Agility  "[00FF4B]Çeviklik (ÇEV)[-]"        -> same
```

**This is pre-existing behaviour, not something the gamedata repo introduces.** The bundled
comlink-derived output files carry the identical unstripped values:

```
statCalcData/chs_cn.json  "2": "[00FF4B]力量(STR)[-]"     "3": "[00FF4B]敏捷(AGI)[-]"
statCalcData/rus_ru.json  "2": "[00FF4B]Сила (СИЛ)[-]"   "3": "[00FF4B]Ловкость (ЛОВ)[-]"
statCalcData/tur_tr.json  "2": "[00FF4B]Güç (GÜÇ)[-]"    "3": "[00FF4B]Çeviklik (ÇEV)[-]"
statCalcData/eng_us.json  "2": "Strength"                "3": "Agility"
```

So the repo's values are *byte-identical in kind* to comlink's — same upstream content, same
markup, same defect. Consequence for the spec: whatever function replaces
`processLocalizationLine` for the gamedata source must still perform a strip step, and if the
strip is to actually work the regex needs `\s*` and a Unicode-aware abbreviation class
(`/^\[[0-9A-F]*\](.*?)\s*\((\p{Lu}+)\)\[-\]$/u`). Changing it alters `/api` **response content**
for 5 languages, which brushes against hard constraint 3 — flag as a decision, don't just fix it.

### Reproduce

```js
// $TMPDIR/gd/analyze_loc.js  — sizes, entry counts, nameKey coverage, emitted size
const fs = require('fs'), zlib = require('zlib'), path = require('path');
const LANGS = ['CHS_CN','CHT_CN','ENG_US','FRE_FR','GER_DE','IND_ID','ITA_IT','JPN_JP',
               'KOR_KR','POR_BR','RUS_RU','SPA_XM','THA_TH','TUR_TR'];
const statEnumMap = require('<repo>/src/statEnumMap.json');
const localizationMap = {};
for (const [k, v] of Object.entries(statEnumMap)) if (v.nameKey) localizationMap[v.nameKey] = k;
for (const L of LANGS) {
  const br  = fs.readFileSync(`Loc_${L}.txt.json.br`);
  const dec = zlib.brotliDecompressSync(br);
  const j   = JSON.parse(dec.toString('utf8'));           // {version, data}
  const langMap = {};
  for (const [nk, id] of Object.entries(localizationMap)) if (nk in j.data) langMap[id] = j.data[nk];
  console.log(L, br.length, dec.length, Object.keys(j.data).length,
              Object.keys(langMap).length, Buffer.byteLength(JSON.stringify(langMap)));
}
```

```js
// $TMPDIR/gd/decoration_scan.js — the strip-regex check, verbatim regex from dataBuilder.js
const STRIP = /^\[[0-9A-F]*?\](.*)\s+\(([A-Z]+)\)\[-\]$/;
// for each language, for each nameKey: /\[[-0-9A-F]/.test(v) vs STRIP.test(v)
```

Fetching (the sandbox routes through an HTTP proxy; Node needs `NODE_USE_ENV_PROXY=1`):

```bash
for L in CHS_CN CHT_CN ENG_US FRE_FR GER_DE IND_ID ITA_IT JPN_JP KOR_KR POR_BR RUS_RU SPA_XM THA_TH TUR_TR; do
  curl -sSL -O "https://raw.githubusercontent.com/swgoh-utils/gamedata/main/Loc_${L}.txt.json.br"
done
```

---

## 2. `Loc_Key_Mapping.txt.json.br`

### Answer

**It is a client-UI alias / format-string table. It is irrelevant to this service and should not
be fetched.** It is not needed to interpret the other loc files, and it contains nothing that
resolves any stat `nameKey`.

### Evidence

- 4,471 bytes brotli → **23,181 bytes** decoded. Same `{version, data}` envelope; its `version`
  is `MQ6wxT78QUKYYWSf0FMT8w`, **identical to the loc files'** `localeVersion`.
- **313 entries**, of which:
  - **270 are aliases** — the value is `"__<otherLocKey>"`, i.e. "render this UI key using the
    text of that other key". Example:
    `"BattleSupport_ConfirmSquadView_Leader": "__SquadManagementView_SquadUnitTitleLeader"`.
    Every distinct alias target except the sentinel `EMPTY` exists in `Loc_ENG_US`'s `data`.
  - **43 are literal format strings** — `"{0}"`, `"+{0}"`, `"{0:N2}%"`, `"[FFC45C]{0}[-]"`,
    `"[CDFFFF]{0}[-]"`, `"[FF3333]"`, `"{0}\n\n[CDFFFF]{1}"`, etc. Pure presentation.
- **306 of its 313 keys do not exist in the loc data at all** (only 7 overlap) — it is a
  *supplement* for keys the loc dump omits, not a rewrite layer over it.
- **Zero of the 62 stat `nameKey`s appear as a mapping key.** So it can never redirect
  `UnitStat_Health` (or `UnitStat_Intelligence`) anywhere.
- 57 of the 62 stat `nameKey`s do appear as alias *targets* — i.e. various UI labels point *at*
  the stat keys. That direction is useless to us: we read `UnitStat_*` out of the loc file
  directly and never start from a UI key.
- It is language-independent (one file, not one per language), which is consistent with it being
  a key-graph rather than translated text.

**Design consequence:** skip it. Not fetching it saves one request per update and nothing else;
its 4 KB is immaterial either way. Do *not* build a resolution layer for it.

### Reproduce

```js
// $TMPDIR/gd/keymapping.js
const km  = JSON.parse(zlib.brotliDecompressSync(fs.readFileSync('Loc_Key_Mapping.txt.json.br')).toString('utf8'));
const eng = JSON.parse(zlib.brotliDecompressSync(fs.readFileSync('Loc_ENG_US.txt.json.br')).toString('utf8'));
const e = Object.entries(km.data);
const alias = e.filter(([, v]) => v.startsWith('__'));
console.log(e.length, alias.length, e.length - alias.length);           // 313 270 43
console.log(e.filter(([k]) => k in eng.data).length);                   // 7
const nameKeys = Object.values(require('<repo>/src/statEnumMap.json')).filter(v=>v.nameKey).map(v=>v.nameKey);
console.log(nameKeys.filter(k => k in km.data).length);                 // 0
```

---

## 3. Brotli in Node, and the 512 MB ceiling  ← **the crux**

### Answer

- **`zlib.brotliDecompressSync` and `zlib.createBrotliDecompress` both handle these files
  correctly with default options.** No `BROTLI_PARAM_LARGE_WINDOW`, no size hint, nothing
  special. Node's built-in `zlib` is sufficient; no dependency needed.
- **`JSON.parse` does require the whole decoded body materialised** — it has no incremental
  mode. But **you do not need `JSON.parse`.**
- **Streaming decode + incremental scan is viable and was built and verified.** A ~130-line
  character-level JSON scanner over the brotli stream extracts the 59 stat values without ever
  holding more than one 64 KB chunk of decoded text.
- **Measured peak, full 14-language update, with `gameData` resident:**

  | approach | peak RSS | vs. baseline (45 MB) | wall time |
  | --- | ---: | ---: | ---: |
  | buffered (`brotliDecompressSync` → `toString` → `JSON.parse`) | **305.1 MB** | +260 MB | 819 ms |
  | buffered + forced `global.gc()` after each language | **296.8 MB** | +252 MB | 846 ms |
  | **streaming decode + incremental scan** | **112.9 MB** | **+68 MB** | 1,423 ms |

  Streaming costs ~600 ms more across all 14 languages and saves **192 MB of peak RSS**.

- **Single-language peak** (largest file, THA_TH, isolated process, 44.7 MB baseline):
  buffered **185.1 MB**, streaming **79.6 MB**. So the marginal peak buffer for one language is
  **~140 MB buffered vs ~35 MB streamed**.

### Why buffered costs ~140 MB for a 29.6 MB file

Four live copies coexist at the moment of `JSON.parse`:

1. the compressed body — 2.1 MB (external);
2. the decoded `Buffer` — 29.6 MB (external);
3. the JS string from `.toString('utf8')` — Thai is non-Latin1 so V8 allocates a two-byte
   string, ~30 MB (heap);
4. the parsed object — 70,559 key strings + 70,559 value strings + object/map overhead,
   measured as roughly 70–80 MB (heap).

Node does not return those pages to the OS promptly, so across 14 sequential languages RSS
climbs monotonically and never comes back down — the marks show it plainly:

```
buffered:  start 45.2 → gameData resident 61.9 → chs_cn 119.4 → cht_cn 166.3 → eng_us 197.6
           → fre_fr 228.0 → ... → por_br 299.8 → ... → tur_tr 305.1
streaming: start 45.1 → gameData resident 61.8 → chs_cn  99.3 → cht_cn 101.1 → eng_us 103.0
           → fre_fr 106.3 → ... → por_br 110.3 → ... → tur_tr 112.9
```

Forcing GC between languages recovers almost nothing (305 → 297 MB) because the high-water mark
is set *inside* a single language's parse, not by carry-over. **Do not plan on `global.gc()` as
the mitigation.**

### The streaming approach that was verified

`createReadStream` → `createBrotliDecompress({chunkSize: 64*1024})` → `StringDecoder('utf8')` →
a character-level scanner that tracks JSON string/escape state and object depth, captures keys at
depth 2 under the root key `data`, and only accumulates a *value* when its key is in the wanted
set. Correctness notes:

- It is a real tokenizer, not a regex over the text, so a key-looking substring inside a value
  cannot cause a false hit.
- `StringDecoder` handles multi-byte UTF-8 sequences straddling chunk boundaries.
- Values are JSON-unescaped with `JSON.parse('"' + raw + '"')` — correct for `\n`, `\"`, `\uXXXX`.
- Verified equivalent: both paths return the **same 59 pairs** for every language, and the
  emitted `<lang>.json` files are **byte-identical** between the two modes (total 21,489 bytes,
  `tha_th.json` 3,043 B, etc.).
- Also captures the envelope `version` field, so change detection can cross-check the file's own
  version without a second read.

Its resident set is bounded by: one 64 KB read chunk + one 64 KB decoded chunk + the key
accumulator (longest loc key, ~60 chars) + the 59-entry output map. Roughly 150 KB per language,
independent of file size.

### Verdict against the constraint

With `gameData` resident and all 14 languages processed in one pass, the streaming path finishes
at **113 MB RSS**, leaving ~400 MB of headroom under the 512 MB ceiling for Express, the response
buffers, and concurrent traffic. The buffered path finishes at **305 MB**, leaving ~200 MB — and
that is measured on a quiet process doing nothing else. **Combined with a concurrent `/api`
request (which serialises all 410 units' stats into a response body) the buffered path is a
plausible explanation for the observed OOM.**

### Two things that make this non-negotiable

1. **There is no plain-JSON fallback any more.** `Loc_ENG_US.txt.json`, `Loc_THA_TH.txt.json`,
   `Loc_Key_Mapping.txt.json`, `units.json`, `statEnum.json` all return **404** on
   `raw.githubusercontent.com`. Only the `.br` variants exist. Brotli support is mandatory.
2. **There is no `gameData.json.br`** (404). `gameData.json` is served as plain JSON, 1,712,277
   bytes on disk, **248,739 bytes on the wire** when the client sends `Accept-Encoding: gzip`.
   It can safely be buffered — it costs ~9 MB of heap when parsed and is resident for the
   process's lifetime anyway.

### Wire budget for one full update

| | bytes |
| --- | ---: |
| `allVersions.json` (poll) | 5,512 (900 gzipped) |
| `gameData.json` | 1,712,277 (248,739 gzipped) |
| 14 × `Loc_*.txt.json.br` | 23,052,422 (already compressed; gzip does not help) |
| **total** | **~24.8 MB** |

### Reproduce

```bash
node full_update_sim.js naive              # -> peakRssMB 305.1
node --expose-gc full_update_sim.js naive --gc   # -> peakRssMB 296.8
node full_update_sim.js stream             # -> peakRssMB 112.9
node mem_run.js naive one                  # THA_TH alone -> 185.1
node mem_run.js stream one                 # THA_TH alone ->  79.6
```

`full_update_sim.js` loads the repo's `gameData.json`, calls
`statCalculator.setGameData(gameData)` and keeps it resident (mirroring
`src/expressServer.js`), then processes all 14 languages and writes the per-language files,
sampling `process.memoryUsage().rss` every 2 ms and at each language boundary. It asserts at the
end that `calcCharStats` still works, so the measured process is a faithful stand-in for the
service mid-update. The streaming scanner is `scanner.js`:

```js
// $TMPDIR/gd/scanner.js — DataObjectScanner(wanted:Set, onPair:(k,v)=>void)
// character-level tokenizer; tracks inString/escape/\uXXXX and object depth;
// emits pairs at depth 2 under root key `data`; only accumulates wanted values.
// Driven as:
await pipeline(
  fs.createReadStream(file, { highWaterMark: 64 * 1024 }),
  zlib.createBrotliDecompress({ chunkSize: 64 * 1024 }),
  async function* (src) {
    for await (const buf of src) scanner.write(decoder.write(buf));
    const tail = decoder.end(); if (tail) scanner.write(tail);
  }
);
```

> **Open question.** The measurements read the `.br` files from local disk. In production the
> source is an HTTP response body. `fetch(...).body` is a web `ReadableStream`; piping it through
> `zlib.createBrotliDecompress()` needs `stream.Readable.fromWeb()` (or `https.get`, which gives a
> Node stream directly). This adds one socket buffer (~64 KB) and should not move the numbers, but
> it was **not** measured end-to-end over the network and should be confirmed during
> implementation.

---

## 4. Change detection from `allVersions.json`

### Answer

**Partial updates are possible along one axis and impossible along another:**

- **Game data vs localization: genuinely independent.** Across 10 sampled historical revisions
  there are 10 distinct `gameVersion` values but only 8 distinct `localeVersion` values —
  `gameVersion` advanced twice while `localeVersion` stood still. A service can and should update
  `gameData.json` without touching the 14 loc files, and vice versa. **This is the single biggest
  lever after streaming: most updates will not need the localization pass at all.**
- **Per-language: no. The 14 languages move in lockstep.** In every revision sampled, all 14
  `Loc_*.txt.json.br` entries carry one identical value, and that value equals `localeVersion`.
  There is no per-language change signal to exploit. Re-fetching only the languages that changed
  is not a thing the data supports; the only per-language economy available is a
  *configured language subset* (ticket 04).
- **Per-collection within game data: yes, but it is a partial-upload artifact, not a feature.**

### Evidence

`allVersions.json` at HEAD has **102 keys**: 3 scalars (`gameVersion`, `localeVersion`,
`assetVersion`) and **99 file entries**. `gameData.json` **is** one of them
(`"gameData.json": "0.40.2:A0y4VNgeTKaWaXgEbWR2Lg"`), so game-data change detection has a
first-class signal and does not need an ETag. `statEnum.json` is **not** in the repo at all.

Sampled revisions of `allVersions.json` (every 4th commit touching it, newest 40 commits):

| sha | date | gameVersion | localeVersion | distinct Loc_* versions | all == localeVersion | distinct game-file versions |
| --- | --- | --- | --- | ---: | --- | ---: |
| 0dc8caf9 | 2026-07-28 | `0.40.2:A0y4VNgeTKaWaXgEbWR2Lg` | `MQ6wxT78QUKYYWSf0FMT8w` | 1 | yes | 1 |
| 0fd08207 | 2026-07-28 | `0.40.2:Ad8NIoEjSterR5OOmkn9mw` | `MQ6wxT78QUKYYWSf0FMT8w` | 1 | yes | **3** |
| 4bf60701 | 2026-07-22 | `0.40.2:rDQO5xs_RNCf5-fQ7uGG2w` | `6LiT3065SHOXRHxEjXeKRg` | 1 | yes | **3** |
| 454d505b | 2026-07-08 | `0.40.1:Ye7X8XSqSUmdSqhKsISpTA` | `_awO1yJZQYeVE2UTkjwULg` | 1 | yes | **3** |
| 6945e270 | 2026-06-24 | `0.40.1:S4bQ_g4RQdqDt2re7z4J3g` | `yvwtIoegQyarRXq4Bgn8fQ` | 1 | yes | **3** |
| 5ad7c0ef | 2026-06-10 | `0.40.1:EiuxCsSCTA-33mq6VunLBw` | `EjYA-BmyQUC7NrdNcr4n2w` | 1 | yes | **3** |
| 6a09a45b | 2026-05-19 | `0.40.0:FojpBhbzT4iFjSNHM0xH8g` | `ZNPmxSN7TLeWC3tH6Ui7NA` | — (no `.br` keys yet) | — | 2 |
| f2a3cacb | 2026-05-05 | `0.40.0:dWwksRFhTjm9mGX0bfyR8g` | `_COyvJAfRQyjYW3Uf0ZVHQ` | — | — | 2 |
| 3f700713 | 2026-04-29 | `0.39.0:32RngVaDRb6c8W_zyAixBA` | `_COyvJAfRQyjYW3Uf0ZVHQ` | — | — | 2 |
| abb59f43 | 2026-04-15 | `0.39.0:JKHTS9feTWa4LeGS6MOn9Q` | `ahW9F0k7T96kS6EOL4zk8Q` | — | — | 2 |

Rows f2a3cacb and 3f700713 are the proof of independence: `localeVersion` is the same
`_COyvJAfRQyjYW3Uf0ZVHQ` across a `0.39.0 → 0.40.0` game bump.

Drilling into the mid-update snapshot `0fd08207` shows exactly what "distinct game-file
versions: 3" means:

```
version "0.40.2:Ad8NIoEjSterR5OOmkn9mw" -> 84 files  (the bulk, matching gameVersion)
version "0.40.1:JOjlzxFcTb2_P0GEVicgSw" ->  4 files  (effect.json, units.json, units_pve.json, units_gas)
version "Dd3CijBEQ3KS6PSznNzAlg"        -> 15 files  (the OLD plain Loc_*.txt.json set)
version "MQ6wxT78QUKYYWSf0FMT8w"        -> 15 files  (the CURRENT Loc_*.txt.json.br set)
```

This matches the README exactly:

> the versions.json has `gameVersion` and `localeVersion` that is only updated with the current
> game and locale version if all files where uploaded successfully. The versions of the files may
> be update before these are due to upload errors
>
> It is recommended to just pull this file and compare to stored values before pulling all the files.

So the per-file map exists to expose *partial upload state*, not per-file change granularity. The
safe rule is the one the README states: **trust `gameVersion` / `localeVersion` as the commit
points**; use the per-file entries only as a defensive cross-check that the specific file you are
about to fetch has actually reached the version you think you're getting.

#### File-naming instability — worth an explicit note in the spec

The `.br` variants **did not exist before ~2026-05-19**; the last three months show a live
migration where both `Loc_*.txt.json` and `Loc_*.txt.json.br` were listed simultaneously, and the
plain variants have since been dropped from `allVersions.json` *and* deleted from the repo (they
404 now). `units.json` → `units.json.br` and `effect.json` → `effect.json.br` made the same
transition. A hard-coded filename list is a liability against a repo that renamed its primary
artifacts within the last quarter. **Recommendation: derive the loc filenames from the keys of
`allVersions.json` (`/^Loc_[A-Z]{3}_[A-Z]{2}\.txt\.json(\.br)?$/`) rather than hard-coding them,
and branch on the `.br` suffix to decide whether to run the brotli decoder.** That is
approximately free and makes the next rename a no-op.

### Reproduce

```js
// $TMPDIR/gd/history_check.js  (needs NODE_USE_ENV_PROXY=1 in this sandbox)
const commits = await (await fetch(
  'https://api.github.com/repos/swgoh-utils/gamedata/commits?path=allVersions.json&per_page=40')).json();
for (const c of everyNth(commits, 4)) {
  const v = await (await fetch(
    `https://raw.githubusercontent.com/swgoh-utils/gamedata/${c.sha}/allVersions.json`)).json();
  const locVals = new Set(Object.entries(v)
    .filter(([k]) => /^Loc_.*\.txt\.json\.br$/.test(k)).map(([, x]) => x));
  console.log(c.sha.slice(0,8), v.gameVersion, v.localeVersion,
              locVals.size, locVals.size === 1 && locVals.has(v.localeVersion));
}
```

---

## 5. Conditional GET and rate limits

### Answer

- **`raw.githubusercontent.com` honours `ETag` / `If-None-Match` — a 304 costs 0 bytes of body.**
  Verified directly. **Polling is nearly free.** ✅
- **`If-Modified-Since` is NOT honoured.** `raw.` never sends `Last-Modified`, and an
  `If-Modified-Since` request returns a full 200. Do not implement it. ❌
- **Serious gotcha: the ETag is content-encoding-dependent.** `raw.` sends
  `Vary: Authorization, Accept-Encoding` and returns a *different* ETag per encoding —
  a strong `"dcfda63…"` for an identity request (plain `curl`) and a weak `W/"8aa1598…"` for a
  gzip-capable request (Node `fetch`). Presenting the identity ETag on a gzip request returns
  **200 with the full 1.5 MB body**, not 304. **The implementation must persist the ETag
  alongside, and replay it with, an identical `Accept-Encoding`.** This is the kind of bug that
  silently turns "free polling" back into 24 MB every 5 minutes.
- **`raw.githubusercontent.com` publishes no rate-limit accounting at all** — no `X-RateLimit-*`
  headers on any response. It is Fastly-fronted with `Cache-Control: max-age=300`.
- **`api.github.com` unauthenticated is 60 requests/hour** (`core` resource), measured live.
  The README's suggested `/contents` listing costs 1 of those 60 and returns 89,713 bytes for 108
  entries.
- **A token would raise the `api.github.com` limit** (GitHub's documented authenticated core
  limit is 5,000/hr) but **buys nothing for `raw.`** — and adding an `Authorization` header to a
  `raw.` request changes the Fastly cache key (`Vary: Authorization`), which is a small
  pessimisation. **Recommendation: do not use `api.github.com` at all, and do not require a
  token.** Poll `raw./allVersions.json` with `If-None-Match`, exactly as the README advises.

### Evidence

```
$ curl -sSL -D - -o /dev/null https://raw.githubusercontent.com/swgoh-utils/gamedata/main/Loc_ENG_US.txt.json.br
HTTP/2 200
cache-control: max-age=300
etag: "dcfda6344a5cc3779b6b74da06f5c2fa595570340111e1ce4deb78c2f7172a90"
vary: Authorization,Accept-Encoding
content-length: 1507619
(no last-modified header)

$ curl -sS -o /dev/null -D - -H 'If-None-Match: "dcfda63…"' <same url> -w 'BYTES=%{size_download}'
HTTP/2 304
BYTES=0                                   # <- conditional GET works, zero body

$ curl -sS -o /dev/null -D - -H 'If-Modified-Since: Fri, 31 Jul 2026 00:00:00 GMT' \
     https://raw.githubusercontent.com/swgoh-utils/gamedata/main/allVersions.json -w 'BYTES=%{size_download}'
HTTP/2 200
BYTES=5512                                # <- IMS ignored, full body
```

Encoding-dependence, same file, same moment:

```
curl (identity)      etag  "dcfda6344a5cc3779b6b74da06f5c2fa595570340111e1ce4deb78c2f7172a90"  -> If-None-Match 304
node fetch (gzip)    etag W/"8aa1598fbc2c945e1ca9ace332617e7ac852f928ee756622d93af6634bd21e68" -> presenting the
                                                                                                  curl etag: 200, 1507619 B
```

Full `raw.` header surface (no `x-ratelimit-*` anywhere):

```
accept-ranges, access-control-allow-origin, cache-control: max-age=300, content-encoding: gzip,
content-length, content-security-policy, content-type, cross-origin-resource-policy, date,
etag: W/"…", expires (= date + 300s), source-age, strict-transport-security,
vary: Authorization,Accept-Encoding, via: 1.1 varnish, x-cache: HIT, x-cache-hits,
x-content-type-options, x-fastly-request-id, x-frame-options, x-github-request-id,
x-served-by, x-timer, x-xss-protection
```

`api.github.com`, measured:

```
GET /rate_limit                        -> core {limit: 60, remaining: 58, used: 2}
GET /repos/swgoh-utils/gamedata/contents -> 200, 89,713 bytes, 108 entries,
                                            etag "72eae8b0520dcd94181767e652d9d5ceaf748875",
                                            sum of listed sizes 193,379,732 B (184.4 MiB)
```

The `/contents` payload does carry two useful things the README under-sells: each entry's `size`
and its git blob `sha` — a stable content identity that could drive change detection without
ETags. That is not worth 1/60th of an hourly budget when `allVersions.json` is 5 KB on an
unmetered host.

> **Open question — treat the 304 accounting claim as unverified.** GitHub documents that a
> conditional REST request returning 304 does **not** count against the primary rate limit. My
> measurement shows the opposite: four successive `If-None-Match` requests to `/contents` each
> decremented `x-ratelimit-remaining` (58 → 57 → 56 → 55 → 54, `used` 2 → 6). However, this
> sandbox routes traffic through an intercepting proxy — `api.github.com` responses arrive with
> `server: fasthttp` rather than GitHub's usual `server: github.com` — so the accounting I
> observed may be the proxy's, not GitHub's. **I could not distinguish these.** It does not affect
> the recommendation (don't use `api.github.com`), but do not cite my number as GitHub's
> behaviour.
>
> **Open question — `raw.` abuse limits.** GitHub applies undocumented secondary/abuse limits to
> `raw.githubusercontent.com`, and publishes no headers describing them. I deliberately did not
> probe for the threshold. A 5-minute poll of one 5 KB file plus a burst of 15 files on an actual
> version change is orders of magnitude below anything plausible, but the spec should still give
> the fetch loop a retry-with-backoff on 429/403.
>
> **Note on freshness.** `Cache-Control: max-age=300` means a `raw.` read can be up to 5 minutes
> stale (the `source-age` header reports the CDN's age — I observed values up to 94 s). The
> service's default `updateInterval` of 5 minutes is already well matched to this; a poll
> interval materially below 5 minutes buys nothing.

---

## 6. Game data completeness

### Answer

**Confirmed: the repo's `gameData.json` is a drop-in for `@swgoh-utils/swgoh-stat-calc`, with no
modification and no `buildData()`.** Every structural check passes and every unit computes.

- Envelope `{version, data}`; `data` has **exactly** the six sections `buildData()` emits —
  `modSetData, crTables, gpTables, gearData, relicData, unitData`. No extras, none missing.
- **All 12 `_mastery` tables are present** in `crTables` (same 12 as the bundled output), and
  their contents are byte-identical where the game hasn't changed them:
  `agility_role_attacker_mastery = {"6":26,"7":26,"14":7.2,"15":7.2,"16":0.003}` in both.
- **`masteryModifierID` is present on all 340 characters**, and **every one resolves to an
  existing `crTables` entry** (0 dangling).
- `crTables` and `gpTables` key sets are **identical** to the bundled `buildData()` output — no
  additions, no removals.
- `unitData` field sets are identical per combat type:
  - characters: `combatType, gearLvl, growthModifiers, masteryModifierID, primaryStat, relic, skills`
  - ships: `combatType, crew, crewStats, growthModifiers, primaryStat, skills, stats`
- **Numeric coercion matches.** `buildData()` coerces with unary `+`; a leaf scan finds **zero**
  numeric-looking strings in the repo's `gearData` / `crTables` / `gpTables` / `relicData` /
  `modSetData` — same as the bundled output. Nested shapes match too (`skills[i]` is
  `{id, maxTier, powerOverrideTags, isZeta}`; `gearLvl[t]` is `{gear:[…], stats:{…}}`;
  `relicData[k]` is `{stats, gms}`).
- **Relic tiers 3–12 are present**, i.e. relic level 10 — consistent with the `MAX_RELIC` bump in
  commit `d2deb41`. `relicData` has 120 entries.

**Drift is purely additive game content**, as expected from 0.38.1 → 0.40.2:

| section | bundled (0.38.1) | repo (0.40.2) |
| --- | ---: | ---: |
| modSetData | 8 | 8 |
| crTables | 22 | 22 |
| gpTables | 14 | 14 |
| gearData | 488 | **513** |
| relicData | 120 | 120 |
| unitData | 385 | **410** (340 chars + 70 ships) |

### Proof — it actually computes

Loaded `JSON.parse(gameData.json).data` straight into `statCalculator.setGameData()` and ran the
real `/api` options (`MAX_VALUES` copied verbatim from `src/expressServer.js`) over every unit:

```
gamedata-repo gameData.json (UNMODIFIED, no buildData): units=410 ok=410 fail=0
bundled buildData() gameData.json (0.38.1):             units=385 ok=385 fail=0

common units=385   identical top-level stat-key sets = 385 / 385   differing = 0
                   identical 'final' stat-id sets     = 385 / 385   differing = 0
                   byte-identical stat blocks         = 381 / 385
```

The 4 units whose *values* differ are units the game itself rebalanced between 0.38.1 and 0.40.2 —
the **stat key sets are identical for all 385**, which is what proves shape parity. A worked
example through the gear/relic/mastery/GP paths:

```
calcCharStats({defId:'CINTA', rarity:7, level:85, gear:13, relic:{currentTier:9}, …},
              {gameStyle:true, calcGP:true})
-> {"final":{"1":48858,"2":1976,"3":2593,"4":1777,"5":192,"6":5750,"7":5592,
             "8":0.4759…,"16":1.635,"17":0.82,"18":0.64,"28":57732,"61":45}, "gp":22114}
   masteryModifierID: agility_role_attacker_mastery   present in crTables: true
```

**`buildData()` must be skipped for this source** — feeding it `{modSetData, crTables, …}` would
throw immediately (it expects raw comlink collections: `data.statProgression`, `data.statModSet`,
`data.table`, `data.equipment`, `data.units`, `data.skill`, `data.relicTierDefinition`,
`data.xpTable`). The map already recorded this; it is confirmed.

> **One caveat the spec should record.** The repo's `gameData.json` is built by a third party
> (`c3pobot/gamedatasync`, per the README) using its *own* copy of the build logic. It matches
> this repo's `buildData()` today, but nothing enforces that it will after an upstream game change
> that this repo's `buildData()` would handle differently. The comlink path remains the
> authoritative one; the gamedata repo is a convenience. A cheap structural assertion after fetch
> (six expected sections present, `unitData` non-empty, every `masteryModifierID` resolves in
> `crTables`) would catch a divergence at fetch time instead of at request time. `statEnum.json`
> is **not** in the repo — it is derived locally from `localizationMap` in
> `updateLocalizationBundle`, so that stays unchanged.

### Reproduce

```js
// $TMPDIR/gd/statcalc_smoke2.js
const gh = JSON.parse(fs.readFileSync('gameData.json','utf8')).data;   // no buildData()
statCalculator.setGameData(gh);
for (const [id, u] of Object.entries(gh.unitData)) {
  u.combatType === 1
    ? statCalculator.calcCharStats({defId:id}, OPTIONS())
    : statCalculator.calcShipStats({defId:id}, u.crew.map(c=>({defId:c})), OPTIONS());
}
// OPTIONS() = { useValues: MAX_VALUES (verbatim from src/expressServer.js), gameStyle:true, calcGP:true }
```

```js
// $TMPDIR/gd/gamedata_compare.js — structural diff against the bundled buildData() output
const zip = await JSZip.loadAsync(fs.readFileSync('<repo>/src/statCalcData.zip'));
const ref = JSON.parse(await zip.files['gameData.json'].async('text'));
// compares: section key sets, entry counts, crTables/gpTables key sets, unitData field sets
// per combatType, _mastery table count and contents, relicData/gearData/modSetData entry shapes,
// and scans every leaf for numeric-looking strings (buildData coerces with unary +)
```

---

## Summary of open questions

1. **Does comlink's *current* localization bundle also lack `UnitStat_Intelligence`?** Comlink was
   unreachable from this host. Near-certainly yes (same upstream source; the key was renamed to
   `UnitStat_Intelligence_TU7` / "Tactics"), in which case the fix is a one-line `statEnumMap.json`
   change that helps both sources. **→ verify in ticket 03.**
2. **Do the RSS numbers hold on the production Node 20 image?** All measurements were on
   v26.5.0. The 3× gap between buffered and streaming is structural and will survive, but the
   absolutes should be re-taken. **→ re-run `full_update_sim.js` during implementation.**
3. **End-to-end network→brotli→scanner was not measured.** Only disk→brotli→scanner. Expect
   +1 socket buffer; confirm during implementation.
4. **Whether 304s count against `api.github.com`'s rate limit is unresolved** — my measurement
   contradicts GitHub's documentation and this sandbox interposes a proxy on `api.github.com`.
   Moot if the design avoids `api.github.com`, which is the recommendation.
5. **`raw.githubusercontent.com`'s secondary/abuse limits are undocumented and unprobed.** Give
   the fetch loop backoff on 429/403.
6. **Should the broken decoration-strip regex be fixed?** It affects 5 languages' `/api` response
   content today, so fixing it is a visible behaviour change under hard constraint 3. A decision,
   not a bug fix.
