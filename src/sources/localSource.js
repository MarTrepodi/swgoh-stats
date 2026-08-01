// A directory of files as a data source.
//
// `LOCAL_DATA_PATH` names a directory and the service runs from it. Two layouts are accepted and
// both are read as-is, with no conversion step and no preparation script: this service's own emitted
// layout, and a directory obtained by cloning swgoh-utils/gamedata. Which one a directory is in is
// worked out from what is actually in it -- see ./localLayouts, where that decision and both readers
// live. One configuration, four uses, and the contract below has to serve all four:
//
//   - **Air-gapped operation.** With both kinds set to `local` nothing in this service reaches the
//     network: no swgoh-comlink client is constructed, no manifest is polled, and nothing is
//     warned about being absent. That falls out of the source selection rather than being a mode of
//     its own -- a deployment that fetches nothing has nobody to fetch from.
//   - **A sidecar feed.** Another process writes fresh files in and this notices on the ordinary
//     update interval.
//   - **Development and test fixtures.** The suite runs the real service over a committed directory,
//     with no external service to stand up and no test-only branch in the production code.
//   - **Disaster recovery.** Pin to a known-good snapshot when upstream publishes something broken --
//     clone the community repository at a known-good commit, point at it, restart.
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
// Change is detected by polling: the version the directory declares plus each file's size and
// modification time, on `UPDATE_INTERVAL`, exactly as every other source is polled. Filesystem
// watching is deliberately not used -- it is unreliable across container volume mounts, which is
// precisely where this feature is meant to run.

const fs = require('fs');
const path = require('path');

const DataSource = require('./dataSource');
const { detect, listing, NativeLayout, GamedataLayout } = require('./localLayouts');
const { contentVersion, KINDS } = require('../dataVersion');
const { LanguageSelection } = require('../languages');

// What a missing file contributes to a content version. A directory that has no game data yet still
// has to identify itself, and it has to identify itself differently once the file appears -- so
// "absent" is a value that gets hashed like any other rather than a reason to report nothing.
const ABSENT = '<absent>';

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
        `from, or to a clone of the swgoh-utils/gamedata repository. It is read and never written ` +
        `to, and it must not be DATA_PATH or contain it.`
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
    // The versions go first because they are what the poller asks for, and a version file that will
    // not parse would otherwise fail every check from here on without ever having been named at
    // startup.
    const input = await this._inspect();
    await this.getVersions(input);

    // Which layout the directory turned out to be in, said once, at startup. An operator who copied
    // the wrong directory in learns it here rather than from a stat name that never arrives.
    if (input.markers.length > 0) {
      console.log(`The files in ${this.path} are ${input.layout.constructor.label()}.`);
    }

    // Game data first, because reading it reads and checks the language files too when this source
    // supplies them -- see `getGameData` -- so a second pass would decode the same files again. That
    // is free on this service's own ~1.5 KB language files and is emphatically not on a clone of the
    // repository, where one language is 12-30 MB of brotli.
    if (kinds.includes(KINDS.GAME_DATA)) await this.getGameData();
    if (kinds.includes(KINDS.LOCALIZATION) && !(kinds.includes(KINDS.GAME_DATA) && this.kinds.includes(KINDS.LOCALIZATION))) {
      await this._readLocalization();
    }

    // Last, and only on the way out. Everything above ran with nothing being served yet, and so does
    // anything the entry point tries after this throws -- app.js answers a failed `init()` by
    // attempting an update, and that attempt is still part of a startup that is about to exit.
    this.started = true;
  }

  // An identity for a directory that has no version of its own to report, and a change signal for
  // one that does.
  //
  // A declared version is honoured but is not on its own enough: a sidecar that rewrites the data
  // without touching the version file has still published new data, and a version that did not move
  // reads as unchanged forever. So both go into the hash -- the version the directory declares if it
  // declares one, and what the files themselves look like -- and every case comes out right. A
  // directory carrying no version file is identified purely by its content; one carrying a version
  // file is identified by that version *and* its content. Both layouts have a version file to read
  // and neither is required to have one: this service's own `dataVersion.json`, and a clone's
  // `allVersions.json`.
  //
  // Size and modification time stand in for the bytes, which is what the spec settled on and what
  // keeps a poll cheap. It is a weaker signal than hashing the files themselves: a snapshot swapped
  // for another of exactly the same size, with the modification time preserved, is missed. That
  // costs one interval's freshness in a case nothing in this service can distinguish from no change
  // at all, and it is the reason a version file is worth keeping alongside a snapshot.
  //
  // The two kinds are hashed separately, over their own files, so a new `gameData.json` does not
  // send fourteen unchanged language files round the update path again.
  async getVersions(input) {
    input = input || await this._inspect();

    return {
      latestGamedataVersion: contentVersion(
        KINDS.GAME_DATA,
        input.declared[KINDS.GAME_DATA],
        input.gameData ? input.gameData.identity : ABSENT
      ),
      latestLocalizationBundleVersion: contentVersion(
        KINDS.LOCALIZATION,
        input.declared[KINDS.LOCALIZATION],
        // Every language file present, not only the wanted ones. The version identifies the
        // snapshot, not this deployment's selection -- narrowing LANGUAGES is not a change to the
        // data on disk, and widening it is already noticed by ../dataVersion comparing the
        // configured set against the recorded one.
        ...input.languages.map(({ identity }) => identity)
      )
    };
  }

  // Already-built game data, read and checked before it is handed over. What "read" means is the
  // layout's business: bare in this service's own directory, wrapped in a `{version, data}` envelope
  // in a clone of the repository. What comes back is the same thing either way.
  //
  // The candidate set here is the *directory*, not the file. Game data is adopted first and
  // localization second, so validating only the game data would let a snapshot caught mid-copy --
  // game data written, the ninth language still being written -- replace the game data in use and
  // then fail, which is precisely the partially-adopted data this must not produce. So the language
  // files are read and checked first, before any of this is handed back, and one that will not parse
  // stops the game data being adopted as well.
  //
  // The reverse does not need arranging. Game data that fails ends the update where it stands, so
  // the localization pass is never reached.
  //
  // `versionString` is not compared against anything. There is nothing here to compare it to -- the
  // version this source reports is derived from these very bytes, so it cannot disagree with them.
  // A version the *directory* declares is a different matter and is cross-checked by the layout.
  async getGameData(versionString) {
    const input = await this._inspect();

    if (this.kinds.includes(KINDS.LOCALIZATION)) await this._readLocalization(input);

    if (!input.gameData) this._rejectLayout(input, 'it holds no game data file');

    return input.layout.readGameData(input.gameData, input.declared[KINDS.GAME_DATA]);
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
  // the ninth is exactly the partially-adopted data the ticket forbids.
  //
  // What is accumulated is affordable in both layouts, because it is the *output* rather than the
  // input: about 1.5 KB per language, ~20 KB for all fourteen, since only the ~100 stat name keys
  // this service looks for are kept. In this service's own layout that is also all that is ever
  // read. In a clone of the repository the input is 12-30 MB of brotli per language -- and it is
  // streamed, so one chunk of it is resident at a time and never a whole file, which is what lets
  // the same whole-directory candidate rule hold there too.
  //
  // It is a method rather than the generator's body because a game data update needs the same work
  // done for its own reasons -- see `getGameData` -- and because an async generator does nothing at
  // all until something pulls on it, which would quietly turn a validating call that never iterates
  // into a no-op.
  async _readLocalization(input) {
    input = input || await this._inspect();

    if (input.languages.length === 0) this._rejectLayout(input, 'it holds no localization files');

    const selected = input.languages.filter(({ language }) => this.languages.includes(language));

    // An update that completes having fetched nothing would record this version as done and never
    // retry it, leaving /api with no language to answer in. Reachable by pointing LANGUAGES or
    // DEFAULT_LANGUAGE at locales this directory does not carry, which is a configuration error and
    // deserves to be said as one.
    if (selected.length === 0) {
      throw new Error(
        `${this.describe()} holds none of the languages this deployment asked for ` +
        `(${this.languages.describe()}). It holds ${input.languages.map(({ language }) => language).join(', ')}. ` +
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
    for (const file of ordered) {
      candidate.push({
        language: file.language,
        entries: await input.layout.readLanguage(file, input.declared[KINDS.LOCALIZATION])
      });
    }

    return candidate;
  }

  // Everything about the directory that a version can be derived from, gathered in one pass: one
  // readdir, the layout worked out from the names, and one stat per file the layout cares about.
  //
  // The layout is decided on every inspection rather than remembered, because the directory is
  // expected to change under a running service. A sidecar writes into it, and an operator recovering
  // from a bad upstream release swaps one snapshot for another -- possibly in the other layout, which
  // is the whole point of accepting two.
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

    const { Layout, markers } = detect(names);
    const layout = new Layout({ path: this.path, reject: (name, detail) => this._reject(name, detail) });

    const identify = async (name) => {
      const { size, mtimeMs } = await fs.promises.stat(path.join(this.path, name));

      return `${name}:${size}:${mtimeMs}`;
    };

    return { ...await layout.inspect({ names: names, identify: identify }), names, markers, layout };
  }

  // A directory that is not, or is not wholly, either accepted layout. The message has to name what
  // was found as well as what was expected: "unrecognised data directory" sends an operator hunting
  // through a mount they cannot see from here, and the thing they need told is almost always which
  // of the two shapes this service thought it was looking at.
  _rejectLayout({ markers, names, layout }, detail) {
    // Nothing in the directory identified either layout, so naming one of them would be a guess.
    if (markers.length === 0) {
      throw new Error(
        `${this.path} is not a data directory this service recognises: ${detail}, and it holds ` +
        `${listing(names)} -- nothing that identifies either accepted layout. This service reads ` +
        `either ${NativeLayout.label()} (${NativeLayout.expects()}) or ${GamedataLayout.label()} ` +
        `(${GamedataLayout.expects()}). ${this._consequence()}`
      );
    }

    const other = layout.constructor === NativeLayout ? GamedataLayout : NativeLayout;
    const strays = other.markers(names);

    throw new Error(
      `${this.path} holds ${layout.constructor.label()} -- ${listing(markers)} -- but ${detail}. ` +
      `That layout is ${layout.constructor.expects()}.` +
      (strays.length > 0
        ? ` It also holds ${listing(strays)}, which belong to ${other.label()}: a directory has to be ` +
          `one layout or the other, and this one has been read as the first.`
        : '') +
      ` ${this._consequence()}`
    );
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
