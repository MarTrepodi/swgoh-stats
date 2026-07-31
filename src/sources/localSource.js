// A directory of files as a data source.
//
// `LOCAL_DATA_PATH` names a directory holding this service's own emitted layout -- `gameData.json`,
// an optional `dataVersion.json`, and one `<language>.json` per language -- and the service runs
// from it. One configuration, four uses, and the contract below has to serve all four:
//
//   - **Air-gapped operation.** With both kinds set to `local` nothing in this service reaches the
//     network: no swgoh-comlink client is constructed, no manifest is polled, and nothing is
//     warned about being absent. That falls out of the source selection rather than being a mode of
//     its own -- a deployment that fetches nothing has nobody to fetch from.
//   - **A sidecar feed.** Another process writes fresh files in and this notices on the ordinary
//     update interval.
//   - **Development and test fixtures.** The suite runs the real service over a committed directory,
//     with no external service to stand up and no test-only branch in the production code.
//   - **Disaster recovery.** Pin to a known-good snapshot when upstream publishes something broken.
//
// Three rules shape the implementation, and all three are load-bearing:
//
//   - **The input directory is read and never written to.** That is what makes a pinned snapshot a
//     pin. `DATA_PATH` remains this service's own working directory and is where everything it
//     produces goes; the two must not be the same directory, nor may either sit inside the other, or
//     the source would write into its own input. That is rejected at startup rather than discovered
//     as a corrupted snapshot.
//   - **A half-written file is the normal case, not an edge case.** Inviting a sidecar to write into
//     this directory invites reading it mid-copy. So a candidate set is read and validated in full
//     before any of it is adopted: a file that will not parse, or that is not shaped like the thing
//     it claims to be, discards the whole candidate, leaves the data already in use alone, and is
//     retried on the next interval.
//   - **Validation is always on.** There is no strictness setting, because a flag there would mostly
//     serve to let an operator switch off the thing protecting them. What differs is only the
//     consequence: unusable input is fatal at startup -- see `validate()` -- and non-fatal
//     afterwards, where the data already in use is what matters.
//
// Change is detected by polling: the version file plus each file's size and modification time, on
// `UPDATE_INTERVAL`, exactly as every other source is polled. Filesystem watching is deliberately
// not used -- it is unreliable across container volume mounts, which is precisely where this
// feature is meant to run.
//
// This file handles this service's own layout. A directory cloned from swgoh-utils/gamedata is a
// different shape and is ticket 09's business.

const fs = require('fs');
const path = require('path');

const DataSource = require('./dataSource');
const { assertBuiltGameData } = require('../gameDataShape');
const { contentVersion, FIELDS, KINDS } = require('../dataVersion');
const { LanguageSelection, isLanguageName } = require('../languages');

const GAME_DATA_FILE = 'gameData.json';
const VERSION_FILE = 'dataVersion.json';
const JSON_SUFFIX = '.json';

// What a missing file contributes to a content version. A directory that has no game data yet still
// has to identify itself, and it has to identify itself differently once the file appears -- so
// "absent" is a value that gets hashed like any other rather than a reason to report nothing.
const ABSENT = '<absent>';

// How many offending keys a rejection message lists before it stops. A file that is wholly the wrong
// shape has every key wrong, and sixty of them in a log line buries the sentence that says which
// file it was.
const LISTED_KEYS = 5;

// Whether two resolved directories are the same one, or one of them is inside the other. Both count
// as overlapping, because a working directory nested in the input directory gets written into the
// input directory just as surely as one that *is* it. Compared with a trailing separator on, so that
// `/data/swgoh-input` is not read as being inside `/data/swgoh`.
const overlaps = (one, other) =>
  one === other || one.startsWith(other + path.sep) || other.startsWith(one + path.sep);

module.exports = class LocalSource extends DataSource {
  constructor(options = {}) {
    super('local');

    const configured = options.localDataPath === undefined || options.localDataPath === null
      ? ''
      : String(options.localDataPath).trim();

    // Said at startup, with the fix in it. A source selected without the one thing it needs is a
    // configuration that cannot ever work, and discovering that on the first update -- minutes
    // later, in a log nobody is watching -- is strictly worse than not starting.
    if (!configured) {
      throw new Error(
        `The 'local' source reads its data from LOCAL_DATA_PATH, which is not set. Set it to the ` +
        `directory holding gameData.json and the <language>.json files this service should run ` +
        `from. It is read and never written to, and it must not be DATA_PATH or contain it.`
      );
    }

    this.path = path.resolve(configured);

    // Conflating the input directory with the working directory would have this service overwrite
    // the very snapshot it was pointed at, which quietly destroys the thing a pin exists to
    // preserve. Nesting is the same mistake wearing a disguise and is refused on the same grounds:
    // LOCAL_DATA_PATH=/data/swgoh with DATA_PATH=/data/swgoh/cache has this service create a
    // directory inside the pin and fill it, and "never written to" does not survive that. Compared
    // resolved, because `./data` and `data` are the same directory.
    const working = options.dataPath ? path.resolve(options.dataPath) : '';

    if (working && overlaps(working, this.path)) {
      throw new Error(
        `LOCAL_DATA_PATH is ${this.path} and DATA_PATH is ${working}. ` +
        `${working === this.path ? 'They are one directory' : 'One is inside the other'}, and this ` +
        `service would then overwrite its own input: LOCAL_DATA_PATH is read and never written to, ` +
        `while DATA_PATH is where everything this service produces goes. Give DATA_PATH a directory ` +
        `of its own, outside LOCAL_DATA_PATH.`
      );
    }

    // Defaults to every language, so a source constructed on its own serves whatever the directory
    // holds -- which is what this service has always done.
    this.languages = options.languageSelection || new LanguageSelection();

    // Which kinds of data this deployment actually takes from here, decided in ./index. It is what
    // scopes the candidate set: a deployment reading game data from disk and localization from
    // swgoh-comlink has no language files here, and a directory with none of them is not a
    // half-written one.
    this.kinds = options.kinds || [KINDS.GAME_DATA, KINDS.LOCALIZATION];

    // Whether startup has got past `validate()`. It decides which consequence a rejection message
    // names -- see `_consequence()` -- and it starts false because until validation has passed
    // nothing is being served and an unusable file stops the process rather than costing it an
    // interval.
    this.started = false;
  }

  describe() {
    return `local files in ${this.path}`;
  }

  // Run once at startup, before anything is read or served. Unusable input is fatal here and
  // non-fatal from here on, which is the whole of the difference between the two: at startup nothing
  // is being served yet and the operator is present, so the honest answer is to stop and say why. On
  // an update there is data already in use, and abandoning that to a broken snapshot would turn a
  // bad file into an outage.
  //
  // Only the kinds this source was actually asked to supply are checked. A deployment reading game
  // data from disk and localization from swgoh-comlink has no language files here, and refusing to
  // start over their absence would be a warning about a correct configuration.
  async validate(kinds = this.kinds) {
    let stats;

    try {
      stats = await fs.promises.stat(this.path);
    } catch (error) {
      throw new Error(
        `LOCAL_DATA_PATH is ${this.path}, which cannot be read: ${error.message}. That directory is ` +
        `where this service takes its data from, so there is nothing it can serve.`
      );
    }

    if (!stats.isDirectory()) {
      throw new Error(`LOCAL_DATA_PATH is ${this.path}, which is not a directory.`);
    }

    // The same reads the first update will make, made now and thrown away, so that a snapshot that
    // cannot be served is reported while somebody is watching rather than as wrong stat calculations
    // later. It costs one extra pass over the input at startup and nothing at all after that.
    //
    // The versions go first because they are what the poller asks for, and a `dataVersion.json` that
    // will not parse would otherwise fail every check from here on without ever having been named at
    // startup.
    await this.getVersions();

    if (kinds.includes(KINDS.LOCALIZATION)) await this._readLocalization();
    if (kinds.includes(KINDS.GAME_DATA)) await this.getGameData();

    // Last, and only on the way out. Everything above ran with nothing being served yet, and so does
    // anything the entry point tries after this throws -- app.js answers a failed `init()` by
    // attempting an update, and that attempt is still part of a startup that is about to exit.
    this.started = true;
  }

  // An identity for a directory that has no version of its own to report, and a change signal for
  // one that does.
  //
  // A version file is honoured but is not on its own enough: a sidecar that rewrites the data
  // without touching `dataVersion.json` has still published new data, and a version that did not
  // move reads as unchanged forever. So both go into the hash -- the version the directory declares
  // if it declares one, and what the files themselves look like -- and the two cases the ticket
  // names both come out right: a directory carrying no version file is identified purely by its
  // content, and one carrying a version file is identified by that version *and* its content.
  //
  // Size and modification time stand in for the bytes, which is what the spec settled on and what
  // keeps a poll cheap. It is a weaker signal than hashing the files themselves: a snapshot swapped
  // for another of exactly the same size, with the modification time preserved, is missed. That
  // costs one interval's freshness in a case nothing in this service can distinguish from no change
  // at all, and it is the reason a version file is worth writing alongside a snapshot.
  //
  // The two kinds are hashed separately, over their own files, so a new `gameData.json` does not
  // send fourteen unchanged language files round the update path again.
  async getVersions() {
    const input = await this._inspect();
    const declared = (kind) => String(input.declared[FIELDS[kind].version] || '');

    return {
      latestGamedataVersion: contentVersion(KINDS.GAME_DATA, declared(KINDS.GAME_DATA), input.gameData),
      latestLocalizationBundleVersion: contentVersion(
        KINDS.LOCALIZATION,
        declared(KINDS.LOCALIZATION),
        // Every language file present, not only the wanted ones. The version identifies the
        // snapshot, not this deployment's selection -- narrowing LANGUAGES is not a change to the
        // data on disk, and widening it is already noticed by ../dataVersion comparing the
        // configured set against the recorded one.
        ...input.languages.map(({ identity }) => identity)
      )
    };
  }

  // Already-built game data, read whole and checked before it is handed over. The check is
  // ../gameDataShape's, the same one the gamedata repository's payload gets, and for the same
  // reason: this service did not build this data and nothing guarantees the thing that did agrees
  // with it.
  //
  // The candidate set here is the *directory*, not the file. Game data is adopted first and
  // localization second, so validating only `gameData.json` would let a snapshot caught mid-copy --
  // game data written, the ninth language still being written -- replace the game data in use and
  // then fail, which is precisely the partially-adopted data this must not produce. So the language
  // files are read and checked first, before any of this is handed back, and one that will not parse
  // stops the game data being adopted as well. It costs ~20 KB of reads on a game data update: this
  // service's own language files are about 1.5 KB each, which is the only reason the whole set can
  // be treated as one candidate.
  //
  // The reverse does not need arranging. A `gameData.json` that fails ends the update where it
  // stands, so the localization pass is never reached.
  //
  // `versionString` is not compared against anything. There is nothing here to compare it to -- the
  // version this source reports is derived from these very bytes, so it cannot disagree with them.
  async getGameData(versionString) {
    if (this.kinds.includes(KINDS.LOCALIZATION)) await this._readLocalization();

    const data = await this._readJSON(GAME_DATA_FILE);

    assertBuiltGameData(data, `${GAME_DATA_FILE} in ${this.path}`);

    return data;
  }

  // One language at a time, default language first, and nothing yielded until every one of them has
  // been read and checked.
  async *getLocalization(versionString) {
    yield* await this._readLocalization();
  }

  // Every wanted language, read and checked, in the order they should be written.
  //
  // Reading the whole set before handing any of it back is the one place this source departs from
  // the interface's "yield each and let it go", and it is deliberate. A sidecar mid-copy is the case
  // this feature invites, and adopting the eight languages that were already written while rejecting
  // the ninth is exactly the partially-adopted data the ticket forbids. It is affordable only
  // because of what these files are: this service's own output keeps the ~100 stat name keys it
  // looks for and discards the other ~70,000, so a language file is about 1.5 KB and all fourteen
  // together are ~20 KB. A source whose languages were the 12-30 MB the game publishes could not
  // make this trade, which is why ./gamedataSource does not.
  //
  // It is a method rather than the generator's body because a game data update needs the same work
  // done for its own reasons -- see `getGameData` -- and because an async generator does nothing at
  // all until something pulls on it, which would quietly turn a validating call that never iterates
  // into a no-op.
  async _readLocalization() {
    const { languages } = await this._inspect();

    if (languages.length === 0) {
      throw new Error(
        `${this.describe()} holds no language files. This source expects one <language>.json per ` +
        `language -- eng_us.json, ger_de.json -- alongside ${GAME_DATA_FILE}. ${this._consequence()}`
      );
    }

    const selected = languages.filter(({ language }) => this.languages.includes(language));

    // An update that completes having fetched nothing would record this version as done and never
    // retry it, leaving /api with no language to answer in. Reachable by pointing LANGUAGES or
    // DEFAULT_LANGUAGE at locales this directory does not carry, which is a configuration error and
    // deserves to be said as one.
    if (selected.length === 0) {
      throw new Error(
        `${this.describe()} holds none of the languages this deployment asked for ` +
        `(${this.languages.describe()}). It holds ${languages.map(({ language }) => language).join(', ')}. ` +
        `${this._consequence()}`
      );
    }

    // The language every request falls back to goes first, so that it is on disk before any other is
    // attempted -- the rule ../languages states and every source honours.
    const ordered = [
      ...selected.filter(({ language }) => language === this.languages.defaultLanguage),
      ...selected.filter(({ language }) => language !== this.languages.defaultLanguage)
    ];

    const candidate = [];
    for (const { language, name } of ordered) {
      candidate.push({ language: language, entries: await this._readLanguage(name) });
    }

    return candidate;
  }

  // Everything about the directory that a version can be derived from, gathered in one pass: one
  // readdir and one stat per file, whichever kind is asking.
  async _inspect() {
    let names;

    try {
      names = (await fs.promises.readdir(this.path)).sort();
    } catch (error) {
      throw new Error(
        `${this.describe()} could not be listed: ${error.message}. LOCAL_DATA_PATH must name a ` +
        `directory this service can read.`
      );
    }

    const identify = async (name) => {
      const { size, mtimeMs } = await fs.promises.stat(path.join(this.path, name));

      return `${name}:${size}:${mtimeMs}`;
    };

    const languages = [];

    for (const name of names) {
      if (!name.endsWith(JSON_SUFFIX)) continue;

      // Which files are languages is decided by the shape of their names, using the same rule
      // ../languages applies to a configured one. gameData.json, dataVersion.json and statEnum.json
      // are not locale tokens and fall out without needing to be listed, and so does anything else
      // an operator happens to keep in the directory.
      const language = name.slice(0, -JSON_SUFFIX.length).toLowerCase();
      if (!isLanguageName(language)) continue;

      languages.push({ language: language, name: name, identity: await identify(name) });
    }

    return {
      declared: names.includes(VERSION_FILE) ? await this._readJSONObject(VERSION_FILE) : {},
      gameData: names.includes(GAME_DATA_FILE) ? await identify(GAME_DATA_FILE) : ABSENT,
      languages: languages
    };
  }

  // A `<language>.json` as this service writes them: a flat map of stat id to localized stat name.
  //
  // The checks are what tell a complete file from one still being written, and they are the only
  // thing that does -- a truncated JSON document almost always fails to parse, and one that does not
  // fails to be an object of strings. They also catch a directory in the wrong layout, which is the
  // other way this goes wrong: the raw localization the game publishes is keyed by name key rather
  // than stat id and wraps its contents in an envelope, so it lands here rather than being served as
  // stat names nothing can look up.
  async _readLanguage(name) {
    const entries = await this._readJSONObject(name);
    const keys = Object.keys(entries);

    if (keys.length === 0) this._reject(name, 'it holds no stat names at all');

    const unnamed = keys.filter(key => typeof entries[key] !== 'string');

    if (unnamed.length > 0) {
      const listed = unnamed.slice(0, LISTED_KEYS);
      const remainder = unnamed.length - listed.length;

      this._reject(
        name,
        `${listed.join(', ')}${remainder > 0 ? `, and ${remainder} more` : ''} ` +
        `${unnamed.length === 1 ? 'is' : 'are'} not stat names. This source expects one file per ` +
        `language mapping stat id to name, as this service writes them into DATA_PATH`
      );
    }

    return entries;
  }

  async _readJSON(name) {
    try {
      return JSON.parse(await fs.promises.readFile(path.join(this.path, name), { encoding: 'utf8' }));
    } catch (error) {
      this._reject(name, error.message);
    }
  }

  async _readJSONObject(name) {
    const contents = await this._readJSON(name);

    if (!contents || typeof contents !== 'object' || Array.isArray(contents)) {
      this._reject(name, `it is ${Array.isArray(contents) ? 'an array' : typeof contents} rather than an object`);
    }

    return contents;
  }

  // One wording for every way a file in this directory can be unusable, because the sentence after
  // the detail is the important half.
  _reject(name, detail) {
    throw new Error(`${name} in ${this.path} could not be used: ${detail}. ${this._consequence()}`);
  }

  // That important half, and the only part of a rejection that depends on when it was said. Once the
  // service is running, an unusable file costs an interval and nothing else. At startup it costs the
  // startup: nothing has been served, there is no data in use to be reassured about, and app.js
  // exits rather than listening -- so promising a next check would tell the operator the opposite of
  // what is about to happen.
  _consequence() {
    if (!this.started) {
      return `Nothing here can be served, so this service is stopping rather than starting up on ` +
        `data it could not read. Complete or repair the file, or point LOCAL_DATA_PATH at a ` +
        `directory that is whole, and start it again.`;
    }

    return `A file being written as this was read looks exactly like this, so nothing from this ` +
      `directory has been adopted, the data already in use is unaffected, and the next check will ` +
      `try again.`;
  }
};
