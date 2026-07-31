// The swgoh-utils/gamedata repository as a data source.
//
// The community publishes, on a public repository, the same game data and localization this service
// otherwise gets out of swgoh-comlink. An operator who does not want to run and maintain a comlink
// can point at it instead: `DATA_SOURCE=gamedata`, and nothing else -- no url, no keys, and nothing
// in the service that will try to reach a comlink.
//
// Two things about it shape everything below.
//
//   - **It publishes game data already built.** `gameData.json` is a `{version, data}` envelope
//     around exactly the six sections `buildData` emits, and it is a genuine drop-in: verified
//     against the live repository, all 410 units compute unmodified, every mastery table resolves,
//     nothing dangles. So `buildData` is not merely unnecessary here, it must not run -- it expects
//     raw comlink collections and would throw on the first line. That is also the memory story for
//     this source: building game data is the single most expensive thing this service does, and
//     this path does not do it.
//
//   - **It is a third party running its own copy of that build logic.** It agrees with this
//     service's `buildData` today and nothing enforces that it will after an upstream game change
//     the two handle differently. So what arrives is checked before it is adopted -- see
//     ../gameDataShape -- and a payload that fails is rejected with the current data left alone.
//
// Localization lives in that repository too, as one brotli file per language, and it is what makes
// `DATA_SOURCE=gamedata` a complete answer: with both kinds here the service runs with no
// swgoh-comlink configured at all. It is also where the memory budget is won or lost. Those files
// decode to roughly 224 MB across fourteen languages and this service wants about a hundred keys out
// of each, so they are read as a stream feeding an incremental scanner -- see ./localizationScanner,
// which is where the reasoning and the measurements for that sit.

const { StringDecoder } = require('string_decoder');

const DataSource = require('./dataSource');
const { GamedataRepository } = require('./gamedataRepository');
const LocalizationScanner = require('./localizationScanner');
const { assertBuiltGameData } = require('../gameDataShape');
const { isSameVersion } = require('../dataVersion');
const { collectStatName } = require('../localization');
const { localizationMap } = require('../statEnums');
const { LanguageSelection } = require('../languages');

// Derived from the manifest, never hard-coded: the repository renamed `Loc_ENG_US.txt.json` to
// `Loc_ENG_US.txt.json.br` within the last quarter and deleted the old name, and `units.json` and
// `effect.json` went the same way. `gameData.json` is plain today and the `.br` alternative costs
// one character to accept.
const GAME_DATA_FILE = /^gameData\.json(\.br)?$/;

// `Loc_ENG_US.txt.json.br` -> `eng_us`. Deliberately loose about the locale token, for the same
// reason ../languages does not validate one: no source publishes a list of its locales worth
// trusting, and a language this service has never heard of should arrive rather than be filtered
// out by a pattern written before it existed.
const LOCALIZATION_FILE = /^Loc_([A-Za-z][A-Za-z0-9]*_[A-Za-z0-9]+)\.txt\.json(\.br)?$/;

// Published alongside the fourteen languages and matching the pattern above, but not localization:
// it is a client-UI alias and format-string table, 313 entries of which not one is a stat name key.
// Nothing in it can resolve anything this service looks up, so fetching it would cost a request and
// a decode to arrive at an empty result.
const KEY_MAPPING_FILE = /^Loc_Key_Mapping\.txt\.json(\.br)?$/i;

// The localization keys worth accumulating a value for, which is what the scanner is given so that
// the other ~70,000 values in each file are walked past rather than built. Every accepted key,
// including the compatibility aliases, because which one a given snapshot carries is exactly what
// this cannot know in advance.
const WANTED_KEYS = new Set(Object.keys(localizationMap));

// Every language the manifest publishes, newest naming preferred, as { language, name, version }.
//
// File names come from here rather than from this code, and the same is now true of the *language
// list*: this source needs no equivalent of the comlink source's hard-coded locale set, because the
// manifest names exactly what exists. A language added upstream is fetched without this service
// being changed.
const localizationFiles = (manifest) => {
  const byLanguage = new Map();

  for (const file of manifest.matching(LOCALIZATION_FILE)) {
    if (KEY_MAPPING_FILE.test(file.name)) continue;

    const language = file.name.match(LOCALIZATION_FILE)[1].toLowerCase();
    const already = byLanguage.get(language);

    // Both names published at once is what a migration looks like -- the repository listed the
    // plain and the compressed variants side by side for three months -- and the compressed one is
    // the one that survived.
    if (already && !file.name.endsWith('.br')) continue;

    byLanguage.set(language, { language: language, name: file.name, version: file.version });
  }

  return [...byLanguage.values()];
};

module.exports = class GamedataSource extends DataSource {
  constructor(options = {}) {
    super('gamedata');

    this.repository = new GamedataRepository({ url: options.gamedataUrl });
    // Defaults to every language, so a source constructed on its own fetches what this service has
    // always fetched.
    this.languages = options.languageSelection || new LanguageSelection();
  }

  describe() {
    return this.repository.describe();
  }

  // Both versions come out of one 5 KB file, and on the poll where nothing has changed out of a
  // conditional request with no body at all. `gameVersion` and `localeVersion` genuinely move
  // independently upstream -- sampled across ten revisions, the game version advanced twice while
  // localization stood still -- which is what lets a game update skip the localization pass
  // entirely. Reporting both separately is how that reaches the caller.
  async getVersions() {
    const manifest = await this.repository.refreshManifest();

    return {
      latestGamedataVersion: manifest.gameVersion,
      latestLocalizationBundleVersion: manifest.localeVersion
    };
  }

  async getGameData(versionString) {
    const manifest = await this.repository.manifest();
    const file = manifest.one(GAME_DATA_FILE, 'game data file');

    // The manifest's per-file entries exist to expose partial upload state: the repository's README
    // says the two headline versions are only advanced once every file has uploaded, but a snapshot
    // taken mid-upload showed files sitting at three different versions at once. Checking the entry
    // for the file about to be fetched costs nothing -- the manifest is already in hand -- and turns
    // "fetched an older payload and recorded it as the current version, so it will never be
    // refetched" into "skipped this interval and tried again on the next".
    if (file.version && versionString && !isSameVersion(file.version, versionString)) {
      throw new Error(
        `${this.describe()} lists ${file.name} at ${file.version} while reporting ${versionString} ` +
        `as the current game version. That is an upload still in progress, or a stale CDN copy of ` +
        `one of the two; either resolves on its own, so this update is skipped and the next check ` +
        `will try again.`
      );
    }

    const payload = await this.repository.getJson(file.name);

    // `{version, data}` is the envelope this repository puts around every collection it publishes.
    // A payload without it is not this repository's game data, whatever else it may be.
    if (!payload || typeof payload !== 'object' || !('data' in payload)) {
      throw new Error(
        `${file.name} from ${this.describe()} is not the {version, data} envelope this source ` +
        `expects, so its game data has been rejected and the data already in use is unaffected.`
      );
    }

    if (payload.version && versionString && !isSameVersion(payload.version, versionString)) {
      throw new Error(
        `${file.name} from ${this.describe()} carries version ${payload.version} while ` +
        `${versionString} was expected. Recording data under a version it is not would leave it ` +
        `never refetched, so this update is skipped and the next check will try again.`
      );
    }

    // Returned as-is. No buildData: this is already what buildData produces.
    assertBuiltGameData(payload.data, `${file.name} at ${this.describe()}`);

    return payload.data;
  }

  // One language at a time, each one decoded as it arrives and let go before the next is asked for.
  //
  // Nothing is downloaded that this deployment did not ask for: the manifest names every language
  // that exists, so a narrowed LANGUAGES makes one request per wanted language rather than fourteen
  // requests filtered afterwards. And nothing is *held*: what a language costs is the pairs it
  // yields, not the 12-30 MB it decodes to.
  async *getLocalization(versionString) {
    const manifest = await this.repository.manifest();

    const published = localizationFiles(manifest);

    // The repository has renamed its localization files before -- and deleted the old names -- so
    // publishing none under any name this service recognises is a thing that can actually happen,
    // and it needs saying rather than passing for an update that fetched nothing.
    if (published.length === 0) {
      throw new Error(
        `${this.describe()} publishes no localization files: nothing in its version manifest ` +
        `matches ${LOCALIZATION_FILE}. It has renamed its files before, so this most likely means ` +
        `this service needs updating rather than that the repository is broken.`
      );
    }

    const selected = published.filter(({ language }) => this.languages.includes(language));

    // Wanting languages this repository does not publish is the same failure as it publishing none:
    // an update that fetches nothing. Left to complete quietly it would record this version as
    // fetched with no languages at all, so it would never be retried and /api would have nothing to
    // answer with. Reachable by pointing DEFAULT_LANGUAGE or LANGUAGES at locales this repository
    // does not carry, which ../dataBuilder also warns about after the pass -- but a warning is not
    // enough when the result is an empty, permanently-recorded update.
    if (selected.length === 0) {
      throw new Error(
        `${this.describe()} publishes none of the languages this deployment asked for ` +
        `(${this.languages.describe()}). It publishes ${published.map(({ language }) => language).join(', ')}. ` +
        `The localization already in use is unaffected and the next check will try again.`
      );
    }

    // The default language goes first, so the language every request can fall back to is on disk
    // before any other is attempted -- the rule ../languages states and comlinkSource honours. The
    // manifest lists files alphabetically, which would otherwise leave the fallback until whenever
    // its name happens to sort.
    const files = [
      ...selected.filter(({ language }) => language === this.languages.defaultLanguage),
      ...selected.filter(({ language }) => language !== this.languages.defaultLanguage)
    ];

    // Checked for all of them before any of them is fetched. The manifest's per-file entries exist
    // to expose partial upload state, and the fourteen languages move in lockstep upstream -- so a
    // file listed at an older version is not one stale language, it is a snapshot mid-upload, and
    // fetching the other thirteen to find that out costs 24 MB for nothing.
    for (const file of files) this._assertPublished(file, versionString);

    const failures = [];

    for (const { language, name } of files) {
      let localization;

      try {
        localization = await this._readLocalization(name);
      } catch (error) {
        // Being told to go away is not a fact about this language. Every remaining file would fail
        // the same way without reaching the network, and thirteen skipped languages recorded as
        // successfully fetched is a deployment that serves one language until the next version bump.
        if (error.backoff) throw error;

        // Anything else is one language that did not arrive, and must not cost the thirteen that
        // did. Warned about below rather than here, so the languages that worked are yielded first.
        failures.push({ language, error });
        continue;
      }

      // The file's own version, cross-checked against what was asked for now that it has been read
      // -- which cost nothing, the scanner picked it up on the way past. Recording data under a
      // version it is not would leave it never refetched, so this ends the pass rather than skipping
      // one language: the versions move in lockstep, so what is true of this file is true of all of
      // them.
      if (localization.version && versionString && !isSameVersion(localization.version, versionString)) {
        throw new Error(
          `${name} from ${this.describe()} carries localization version ${localization.version} ` +
          `while ${versionString} was expected. Recording it under a version it is not would leave ` +
          `it never refetched, so this update is skipped and the next check will try again.`
        );
      }

      yield { language: language, entries: localization.entries };
    }

    // Not one language came back. That is not fourteen bad language names, it is the repository
    // having a bad minute -- and completing quietly would record this version as fetched with
    // nothing to show for it, leaving /api with no languages to serve until the version moves again.
    // Ending the pass keeps what is already on disk and retries on the next check.
    if (failures.length === files.length) {
      throw new Error(
        `No localization at all could be read from ${this.describe()} ` +
        `(${failures[0].error.message}). The localization already in use is unaffected and the next ` +
        `check will try again.`
      );
    }

    for (const { language, error } of failures) {
      console.warn(`Unable to fetch ${language} localization from ${this.describe()}: ${error.message}`);
    }
  }

  _assertPublished(file, versionString) {
    if (!file.version || !versionString) return;
    if (isSameVersion(file.version, versionString)) return;

    throw new Error(
      `${this.describe()} lists ${file.name} at ${file.version} while reporting ${versionString} ` +
      `as the current localization version. That is an upload still in progress, or a stale CDN ` +
      `copy of one of the two; either resolves on its own, so this update is skipped and the next ` +
      `check will try again.`
    );
  }

  // One localization file, read as a stream and never held. The repository hands back plain decoded
  // bytes -- it has already unwrapped both the negotiated transport encoding and the file's own
  // brotli -- and StringDecoder turns those into text without splitting a multi-byte character
  // across a chunk boundary. What comes out the other end is the ~59 pairs this service wanted.
  async _readLocalization(fileName) {
    const entries = {};
    const scanner = new LocalizationScanner(WANTED_KEYS, (key, value) => collectStatName(entries, key, value));
    const decoder = new StringDecoder('utf8');

    const stream = await this.repository.open(fileName);

    try {
      for await (const chunk of stream) scanner.write(decoder.write(chunk));

      const tail = decoder.end();
      if (tail) scanner.write(tail);
    } catch (error) {
      // A connection dropped part way through, or a body that would not decompress. Named, because
      // an unadorned zlib message says nothing about which file or which host.
      throw new Error(`${fileName} from ${this.describe()} could not be read: ${error.message}`);
    }

    // `{version, data}` is the envelope this repository puts around everything it publishes, and
    // the scanner reads the version on its way past whether or not anything else matched. A body
    // that decoded without one is not this repository's localization -- an error page served with a
    // 200 is what that usually is -- and letting it through would record a version against a
    // language file with nothing in it.
    if (!scanner.version) {
      throw new Error(
        `${fileName} from ${this.describe()} is not the {version, data} envelope this source ` +
        `expects, so it has been rejected and the localization already in use is unaffected.`
      );
    }

    return { version: scanner.version, entries: entries };
  }
};
