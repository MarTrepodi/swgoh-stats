// What swgoh-utils/gamedata publishes, and how one of its files is read.
//
// The repository is reachable two ways and this service supports both: over HTTP, in
// ./gamedataSource, and as a directory an operator cloned and pointed `LOCAL_DATA_PATH` at, in
// ./localLayouts. The transport is all that differs -- the file names, the `{version, data}`
// envelope, the brotli compression and the streaming decode are the same thing whether the bytes
// arrive from a socket or a disk. So they live here once, and a rename upstream is one edit rather
// than two that can drift apart.
//
// Two things about the layout are worth stating rather than inferring from the patterns below.
//
//   - **Names are matched, not listed.** The repository renamed its primary artifacts within the
//     last quarter -- `Loc_ENG_US.txt.json` became `Loc_ENG_US.txt.json.br`, and the plain variants
//     now 404 -- so a hard-coded name is a liability against something that has already demonstrated
//     it will move. The locale token is matched loosely for the same reason ../languages does not
//     validate one: a language added upstream should arrive rather than be filtered out by a pattern
//     written before it existed.
//
//   - **Localization is read as a stream and never held.** Fourteen of these files decode to roughly
//     224 MB, the largest single one to 29.6 MB, and this service wants about a hundred keys out of
//     the ~70,000 in each. Measured across a full update: 305.1 MB peak buffered against 112.9 MB
//     streamed. The reasoning and the measurements sit in ./localizationScanner; this is where it is
//     driven from.

const { StringDecoder } = require('string_decoder');

const LocalizationScanner = require('./localizationScanner');
const { collectStatName } = require('../localization');
const { localizationMap } = require('../statEnums');

// The file carrying `gameVersion`, `localeVersion` and one entry per published file. It is 5,512
// bytes, which is why it is the only thing a change check has to read.
const MANIFEST_FILE = 'allVersions.json';

// Published compressed. The suffix is part of the published name rather than a transport detail, so
// it is what decides whether a brotli decoder is in the way.
const BROTLI_SUFFIX = '.br';

// `gameData.json` is plain today and the `.br` alternative costs one character to accept.
const GAME_DATA_FILE = /^gameData\.json(\.br)?$/;

// `Loc_ENG_US.txt.json.br` -> `eng_us`.
const LOCALIZATION_FILE = /^Loc_([A-Za-z][A-Za-z0-9]*_[A-Za-z0-9]+)\.txt\.json(\.br)?$/;

// Published alongside the fourteen languages and matching the pattern above, but not localization:
// it is a client-UI alias and format-string table, 313 entries of which not one is a stat name key.
// Nothing in it can resolve anything this service looks up, so reading it would cost a decode to
// arrive at an empty result.
const KEY_MAPPING_FILE = /^Loc_Key_Mapping\.txt\.json(\.br)?$/i;

// The localization keys worth accumulating a value for, which is what the scanner is given so that
// the other ~70,000 values in each file are walked past rather than built. Every accepted key,
// including the compatibility aliases, because which one a given snapshot carries is exactly what
// this cannot know in advance.
const WANTED_KEYS = new Set(Object.keys(localizationMap));

// Every language among the published files, newest naming preferred, as { language, name, version }.
//
// Takes `{ name, version }` entries rather than a manifest, because a clone on disk has file names
// and may have no manifest at all, while a fetch over HTTP has both. `version` is whatever the
// manifest said about that file, or undefined.
const localizationFiles = (published) => {
  const byLanguage = new Map();

  for (const file of published) {
    if (KEY_MAPPING_FILE.test(file.name)) continue;

    const matched = file.name.match(LOCALIZATION_FILE);
    if (!matched) continue;

    const language = matched[1].toLowerCase();
    const already = byLanguage.get(language);

    // Both names published at once is what a migration looks like -- the repository listed the
    // plain and the compressed variants side by side for three months -- and the compressed one is
    // the one that survived.
    if (already && !file.name.endsWith(BROTLI_SUFFIX)) continue;

    byLanguage.set(language, { language: language, name: file.name, version: file.version });
  }

  return [...byLanguage.values()];
};

// `{version, data}` is the envelope this repository puts around everything it publishes. A payload
// without it is not this repository's, whatever else it may be -- an error page served with a 200,
// or the bare game data this service writes into DATA_PATH.
const isEnvelope = (payload) =>
  !!payload && typeof payload === 'object' && !Array.isArray(payload) && 'data' in payload;

// One localization file, read from a stream of decoded bytes and never held. StringDecoder turns
// those into text without splitting a multi-byte character across a chunk boundary; the scanner
// keeps only the pairs this service asked for. What is resident is one chunk and ~59 pairs,
// whatever the file's size.
//
// Resolves to the envelope's own `version` (picked up on the way past, so a caller can cross-check
// what it received without a second read), the pairs, and whether the document actually ended.
const scanLocalization = async (stream) => {
  const entries = {};
  const scanner = new LocalizationScanner(WANTED_KEYS, (key, value) => collectStatName(entries, key, value));
  const decoder = new StringDecoder('utf8');

  for await (const chunk of stream) scanner.write(decoder.write(chunk));

  const tail = decoder.end();
  if (tail) scanner.write(tail);

  return { version: scanner.version, entries: entries, complete: scanner.complete };
};

module.exports = {
  MANIFEST_FILE,
  BROTLI_SUFFIX,
  GAME_DATA_FILE,
  LOCALIZATION_FILE,
  KEY_MAPPING_FILE,
  WANTED_KEYS,
  localizationFiles,
  isEnvelope,
  scanLocalization
};
