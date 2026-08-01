const { mkdirp } = require('mkdirp')
const fs = require('fs');
const path = require('path');
const util = require('util');
const JSZip = require('jszip');
const pipeline = util.promisify(require('stream').pipeline);
const { primaryNameKeys } = require('./statEnums');
const { unnamedStats } = require('./localization');
const { createSources } = require('./sources');
const { LanguageSelection } = require('./languages');
const { KINDS, FIELDS, BUNDLED_SOURCE, needsUpdate, markUpdated, markConfirmed, markLanguages, isSameVersion } = require('./dataVersion');
const { bundledDataWarning } = require('./guardrails');
const ZIP_FILE = path.join(__dirname, `statCalcData.zip`);
const UNNAMED_STATS_LOGGED = 10;

module.exports = class DataBuilder {
  constructor(options = {}) {
    this.dataPath = options.dataPath;
    this.gameData = {};
    this.zipGameData = !!(options.zipGameData && options.zipGameData === "true");

    // Which languages this deployment wants. Built before the sources, because a source that can
    // fetch one language at a time needs to know which ones to ask for -- on swgoh-comlink that is
    // the difference between a 32 MiB bundle and a 2 MiB one.
    this.languages = new LanguageSelection(options);

    // Source selection is read from the environment here rather than threaded through
    // expressServer, so that the Express layer stays unaware of where the data comes from. An
    // explicit option still wins, which is what keeps this constructible in a test.
    const { gameDataSource, localizationSource } = createSources({
      ...options,
      languageSelection: this.languages,
      dataSource: options.dataSource || process.env.DATA_SOURCE,
      gameDataSource: options.gameDataSource || process.env.GAME_DATA_SOURCE,
      localizationSource: options.localizationSource || process.env.LOCALIZATION_SOURCE
    });

    this.gameDataSource = gameDataSource;
    this.localizationSource = localizationSource;

    console.log(`Game data source: ${this.gameDataSource.describe()}`);
    console.log(`Localization source: ${this.localizationSource.describe()}`);
    console.log(`Languages: ${this.languages.describe()}`);

    this.updateInterval = options.updateInterval || 5; // in minutes

    this._version = {};

    // Which source/kind pairs have already been reported as reporting no version, so that a source
    // which cannot answer keeps saying so at most once rather than once every polling interval.
    this._unversionedSources = new Set();
  }

  // What /api can be asked for: the languages the last update actually produced, less any this
  // deployment is no longer configured to serve. A narrowed configuration takes effect immediately
  // rather than waiting for an update to stop producing them, so a language that is no longer
  // wanted cannot be selected even while its file is still on disk.
  getLanguages() {
    return this.languages.available(this._version.languages || []);
  }

  // The language /api answers with when a request names none, or names one this deployment did not
  // fetch. It is always fetched, so this always names a file that exists.
  getDefaultLanguage() {
    return this.languages.defaultLanguage;
  }

  // Every distinct source in use -- one entry in the common case where game data and localization
  // come from the same place, so anything done per-source is done once.
  _sources() {
    return [...new Set([this.gameDataSource, this.localizationSource])];
  }

  // Each distinct source paired with the kinds of data it was actually asked to supply, so that
  // anything a source is told about its configuration is scoped to data this deployment really
  // takes from it.
  _sourcesWithKinds() {
    return this._sources().map(source => {
      const kinds = [];
      if (source === this.gameDataSource) kinds.push(KINDS.GAME_DATA);
      if (source === this.localizationSource) kinds.push(KINDS.LOCALIZATION);

      return [source, kinds];
    });
  }

  // The versions currently available upstream, asking each source only about the kind of data it
  // supplies.
  async _availableVersions() {
    let versions;

    if (this.gameDataSource === this.localizationSource) {
      versions = await this.gameDataSource.getVersions();
    } else {
      const [gameVersions, localizationVersions] = await Promise.all([
        this.gameDataSource.getVersions(),
        this.localizationSource.getVersions()
      ]);

      versions = {
        latestGamedataVersion: gameVersions.latestGamedataVersion,
        latestLocalizationBundleVersion: localizationVersions.latestLocalizationBundleVersion
      };
    }

    this._warnUnversioned(versions);

    return versions;
  }

  // A source that resolves without a version for the kind it supplies has not reported "unchanged",
  // it has reported nothing -- and nothing compares as unchanged forever, so that data is kept and
  // never refreshed again. Only the startup check says so, once; the poller skips a kind it was
  // told nothing about and is silent from then on. A source whose upstream publishes no version of
  // its own is expected to derive one from the content it would serve -- `contentVersion()` in
  // ./dataVersion -- rather than report none, and this is where that expectation stops being only a
  // comment on the source interface.
  //
  // Said once per source and kind. A source that cannot report a version cannot report one on the
  // next poll either, and repeating this every interval would bury the first one.
  _warnUnversioned(versions) {
    const kinds = [
      ['latestGamedataVersion', 'game data', this.gameDataSource],
      ['latestLocalizationBundleVersion', 'localization', this.localizationSource]
    ];

    for (const [key, label, source] of kinds) {
      if (versions[key]) continue;

      const reported = `${source.name}:${key}`;
      if (this._unversionedSources.has(reported)) continue;
      this._unversionedSources.add(reported);

      console.warn(
        `The ${label} source (${source.describe()}) reported no version. The ${label} on disk will ` +
        `be kept and never refreshed while that holds, because a version that cannot be compared ` +
        `reads as unchanged. A source whose upstream publishes no version of its own must derive ` +
        `one from the content it would serve rather than report none.`
      );
    }
  }

  async _readGameData() {
    try {
      // attempt to read the game data
      this.gameData = await this.readFile('gameData');
      this._version = await this.readFile('dataVersion');
    } catch(error) {
      throw(error);
    }
  }

  async _unzipGameData() {
    const skipFiles = [
      'gameData.json',
      'dataVersion.json'
    ];
    try {
      console.log(`Falling back to zipped game data included with the stat calc image...`);

      // try to build the game data
      const staticDataFile = await fs.readFileSync(ZIP_FILE);
      const zip = await JSZip.loadAsync(staticDataFile);

      this.gameData = JSON.parse(await (zip.files['gameData.json'].async('text')));
      await this.writeFile('gameData', this.gameData);
      this._version = JSON.parse(await (zip.files['dataVersion.json'].async('text')));
      // Stamped onto the record as it is written out, so that the next restart can still tell that
      // what is on disk came out of the image rather than off the wire. Without this the warning
      // below would fire once, on the boot that unpacked the zip, and never again -- and a
      // deployment whose source has never once been reachable is exactly the one that needs
      // telling every time it starts. Both fields are replaced the moment the configured source
      // either updates that kind (markUpdated) or reports the version the bundle already carries
      // (markConfirmed), so the warning stops on its own the first time the source is heard from.
      this._version[FIELDS[KINDS.GAME_DATA].source] = BUNDLED_SOURCE;
      this._version[FIELDS[KINDS.LOCALIZATION].source] = BUNDLED_SOURCE;
      await this.writeFile('dataVersion', this._version);

      for (const [relativePath, zipEntry] of Object.entries(zip.files)) {
        if (skipFiles.includes(relativePath)) continue;
        let zipContent = JSON.parse(await zipEntry.async('text'));
        // strip off the json file extension
        let fileName = relativePath.replace(/\.[^/.]+$/, "");
        await this.writeFile(fileName, zipContent);
      }
    } catch(error) {
      // if no game data on hand and can't build the game data, fail out
      throw error;
    }
  }

  async _zipGameData() {
    // only create the zip if enabled (not relevant in production)
    if (this.zipGameData) {
      const zip = new JSZip();

      const addFile = (fileName) => {
        zip.file(`${fileName}.json`, fs.createReadStream(path.join(this.dataPath, `${fileName}.json`)));
      };

      try {
        addFile('gameData');
        addFile('dataVersion');
        addFile('statEnum');

        for (const language of this._version.languages) {
          addFile(language);
        }

        console.log(`Writing zip file...`);
        await pipeline(
          zip.generateNodeStream({
            type:'nodebuffer',
            streamFiles:true,
            compression: "DEFLATE",
            compressionOptions: {
                level: 9
            }
          }),
          fs.createWriteStream(ZIP_FILE)
        );
        console.log(`Zip complete!`);
      } catch(error) {
        throw error;
      }
    }
  }

  // Everything an operator should be told about their configuration before it costs them
  // anything, asked of each distinct source and told which kinds of data that source supplies. A
  // setting that only affects data this deployment does not fetch from that source is not
  // mentioned, because a warning on a correct configuration is how operators learn to ignore all
  // of them.
  _warnAboutConfiguration() {
    for (const warning of this.languages.warnings()) console.warn(warning);

    for (const [source, kinds] of this._sourcesWithKinds()) {
      for (const warning of source.warnings(kinds)) console.warn(warning);
    }
  }

  // Whatever a source needs in order to work at all, checked before anything is read or served.
  // Only a source with input of its own has anything to say here, and what it says is fatal --
  // see the reasoning on `validate` in ./sources/dataSource. A source over the network has nothing
  // to check, so for every deployment that existed before this release this is a no-op.
  async _validateSources() {
    for (const [source, kinds] of this._sourcesWithKinds()) {
      await source.validate(kinds);
    }
  }

  // Said whenever /api is about to answer from the zip baked into the image, whether this boot
  // unpacked it or an earlier one did. The bundled data sat two game versions behind the game
  // without anyone noticing, because nothing in the log distinguished serving it from serving data
  // that had actually been fetched. `fallbackReason` is the read error that sent this boot to the
  // zip, when there was one; on a restart there is none, and the reason is simply that no update
  // has replaced it since.
  _warnAboutBundledData(fallbackReason) {
    const bundled = [
      [KINDS.GAME_DATA, 'game data'],
      [KINDS.LOCALIZATION, 'localization']
    ]
      .filter(([kind]) => this._version[FIELDS[kind].source] === BUNDLED_SOURCE)
      .map(([kind, label]) => [label, this._version[FIELDS[kind].version]]);

    if (bundled.length === 0) return;

    console.warn(bundledDataWarning({
      bundled: bundled,
      languages: this.getLanguages(),
      source: this.gameDataSource === this.localizationSource
        ? this.gameDataSource.describe()
        : `${this.gameDataSource.describe()} (game data) and ${this.localizationSource.describe()} (localization)`,
      reason: fallbackReason
        ? `There was no usable data in ${this.dataPath} (${fallbackReason})`
        : `The data in ${this.dataPath} is still the copy unpacked from the image, because no ` +
          `update has replaced it since`
    }));
  }

  async init() {
    // Before anything is read or fetched, so that a configuration heading for an out-of-memory
    // kill has said so even if this startup goes on to fail for some other reason.
    this._warnAboutConfiguration();

    // And before the data directory is even created, so that input this service cannot serve stops
    // it here rather than being discovered as an update failure against a service that has already
    // fallen back to the bundle and started answering /api from it.
    await this._validateSources();

    try {
      // create the data directory if it doesn't exist
      await mkdirp(this.dataPath);
    } catch(error) {
      // if the data directory doesn't exist or can't be created, we have bigger issues
      throw(error);
    }

    let fallbackReason;

    try {
      await this._readGameData();
    } catch(error) {
      console.log(`Encountered an error reading the game data: ${error.message}`);
      fallbackReason = error.message;

      try {
        // attempt to read base zipped data included with the calculator
        await this._unzipGameData();
      } catch(e) {
        // if the zipped data fails, let it proceed to try to update to new data anyways
        console.log(`Unable to extract the game data from the included zip file: ${e.message}`);
        throw(error);
      }
    }

    this._warnAboutBundledData(fallbackReason);

    return this.gameData;
  }

  async _updateHook(callback) {
    let version;

    try {
      version = await this._availableVersions();
      this._enablePolling(callback, version);
    } catch(error) {
      throw(error);
    }

    return {
      latestGamedataVersion: version.latestGamedataVersion,
      latestLocalizationBundleVersion: version.latestLocalizationBundleVersion
    };
  }

  // Whether what the sources are now reporting differs from what they last reported. Each kind is
  // compared on its own, so a game data bump and a localization bump are two separate pieces of
  // news even when they arrive in the same response.
  //
  // A kind the source declined to report is treated as no news rather than as a change. Otherwise a
  // source having a bad minute looks exactly like a new version and sends the whole update path
  // off to find out that nothing happened.
  _versionCheck(oldVersion, newVersion) {
    let updated = false;

    for (const key of ['latestGamedataVersion', 'latestLocalizationBundleVersion']) {
      if (!newVersion[key]) continue;
      if (isSameVersion(oldVersion[key], newVersion[key])) continue;

      updated = true;
      oldVersion[key] = newVersion[key];
    }

    return updated;
  };

  _handleVersionNotification(version, newVersion, callback) {
    const updated = this._versionCheck(version, newVersion);
    const versionString = `Game: ${version.latestGamedataVersion}, Localization: ${version.latestLocalizationBundleVersion}`;
    if (updated) {
      console.log(`Received new version from update service: ${versionString}`);
      callback(version);
    } else {
      console.debug(`Received existing version from update service: ${versionString}`);
    }
  }

  _enablePolling(callback, { latestGamedataVersion, latestLocalizationBundleVersion }) {
    const self = this;
    let version = { latestGamedataVersion, latestLocalizationBundleVersion };
    this._updaterInterval = setInterval(async () => {
      try {
        const newVersion = await self._availableVersions();

        self._handleVersionNotification(version, newVersion, callback);
      } catch(error) {
        console.error(`Unable to fetch metadata: ${error.message}`);
      }
    }, self.updateInterval * 60 * 1000);
    //                 min  sec   msec
  }

  // Stops the update poller started by `listenForUpdates`. The service itself never calls this --
  // it polls until the process ends -- but a poller with no way to stop is one that nothing outside
  // a running container can start, which includes the test suite that now boots the real service
  // over a directory of files.
  stopListening() {
    if (!this._updaterInterval) return;

    clearInterval(this._updaterInterval);
    this._updaterInterval = undefined;
  }

  async listenForUpdates(callback) {
    let updated = false;

    try {
      let version = await this._updateHook(async (receivedVersion) => {
        try {
          updated = await this.updateCheck(receivedVersion.latestGamedataVersion, receivedVersion.latestLocalizationBundleVersion);
        } catch(error) {
          console.error(`Received an updated game data version, but failed to update game data: ${error.message}`);
          callback(error);
          return;
        }

        if (updated) {
          callback(null, this.gameData);
        } else {
          console.log(`Received a version update, but didn't need to updated game data: ${receivedVersion}`);
        }
      });

      await this.updateCheck(version.latestGamedataVersion, version.latestLocalizationBundleVersion);
    } catch(error) {
      throw error;
    }

    return this.gameData;
  }

  // Whether each kind of data is out of date, decided independently of the other. The rules and
  // the reasoning behind them live in ./dataVersion; these two exist so that the decision is
  // reachable from outside without going through a whole update.
  gameDataNeedsUpdate(versionString, force = false) {
    return this._gameDataDecision(versionString, force).update;
  }

  localizationNeedsUpdate(versionString, force = false) {
    return this._localizationDecision(versionString, force).update;
  }

  _gameDataDecision(versionString, force = false) {
    return needsUpdate(this._version, KINDS.GAME_DATA, {
      version: versionString,
      source: this.gameDataSource.name,
      force: force
    });
  }

  _localizationDecision(versionString, force = false) {
    return needsUpdate(this._version, KINDS.LOCALIZATION, {
      version: versionString,
      source: this.localizationSource.name,
      // An operator who adds a language has asked for data no version bump will ever announce, so
      // the configured set is part of this decision and not only of what the update then fetches.
      languages: this.languages.requested,
      force: force
    });
  }

  async updateGameData(versionString) {
    try {
      console.log(`Updating game data to version ${versionString}...`);

      const gameData = await this.gameDataSource.getGameData(versionString);

      markUpdated(this._version, KINDS.GAME_DATA, {
        version: versionString,
        source: this.gameDataSource.name
      });

      this.gameData = gameData;
      await this.writeFile('gameData', this.gameData);
    } catch(error) {
      throw(error);
    }
  }

  async updateLocalizationBundle(versionString) {
    try {
      console.log(`Updating localization to version ${versionString}...`);

      // write out name keys for enums. Written from the canonical nameKey rather than from every
      // accepted one, so that a stat carrying a compatibility alias is still named the same way it
      // has always been for callers passing `flags=enums`.
      let statEnums = {};
      for (const [statID, nameKey] of Object.entries(primaryNameKeys)) {
        statEnums[statID] = nameKey;
      }
      await this.writeFile('statEnum', statEnums);

      // One language at a time: each is written out before the next is asked for, so at most one
      // language's worth of decoded localization is live at any moment. Adding languages costs
      // time rather than memory.
      const produced = [];
      const namedStatIDs = new Set();
      for await (const { language, entries } of this.localizationSource.getLocalization(versionString)) {
        // A source narrows the fetch itself where it can -- that is where the saving is -- but this
        // is what decides what ends up on disk, so a source that hands back more than was asked for
        // costs a decode rather than a file.
        if (!this.languages.includes(language)) continue;

        if (Object.keys(entries).length > 0) {
          await this.writeFile(language, entries);
          produced.push(language);
          for (const statID of Object.keys(entries)) namedStatIDs.add(statID);
        }
      }

      // A pass that produced nothing is a failed pass, whatever it did or did not throw. The
      // default language is always in the requested set, so an empty result is never a narrow
      // configuration -- it is every language failing, or every language decoding to no stat name
      // at all, which is the upstream-rename case at its extreme. Recording the version anyway
      // would be the quietest possible failure: nothing else compares as changed, so the version
      // this never fetched would never be fetched again, and both warnings below early-return on
      // exactly this input so nothing would say so. The gamedata and local sources already throw
      // here; this is the one path that did not.
      if (produced.length === 0) {
        throw new Error(
          `${this.localizationSource.describe()} produced no localization at version ` +
          `${versionString}: nothing was written, so the data already on disk is being kept and ` +
          `this will be retried. Either no language could be fetched, or none of them contained ` +
          `any of the stat name keys in src/statEnumMap.json.`
        );
      }

      // Recorded once the pass has finished, and not before. A pass that throws part way -- a source
      // caught mid-upload, a host asking to be left alone -- leaves the record naming the version
      // that is still on disk. Marking it up front instead would remember a version this never
      // fetched, and since nothing else compares as changed, that version would then never be
      // fetched at all.
      markUpdated(this._version, KINDS.LOCALIZATION, {
        version: versionString,
        source: this.localizationSource.name
      });
      // What was asked for, as opposed to what came back. Recorded even when a language fails, so
      // that a source having a bad minute over one language does not turn every poll from here on
      // into a full localization fetch; the next version bump retries it.
      markLanguages(this._version, this.languages.requested);
      // Rebuilt from what this update actually produced, so the record always names the languages
      // that are really on disk rather than the ones the last update happened to fetch.
      this._version.languages = produced;

      this._warnUnnamedStats(namedStatIDs);
      this._warnMissingLanguages();
    } catch(error) {
      throw(error);
    }
  }

  // Once per update, not once per language: a key missing from one language is a translation gap,
  // a key missing from all fourteen is an upstream rename and wants an operator's attention.
  _warnUnnamedStats(namedStatIDs) {
    // An update that produced no localization at all failed for some other reason, which its own
    // error already reports. Naming all sixty stats here would bury it.
    if (namedStatIDs.size === 0) return;

    const unnamed = unnamedStats(namedStatIDs);
    if (unnamed.length === 0) return;

    // The expected case is one or two renamed keys. If a source ever hands back a language that
    // matches almost nothing, the count is the useful part and sixty key names would only bury it.
    const listed = unnamed.slice(0, UNNAMED_STATS_LOGGED);
    const remainder = unnamed.length - listed.length;

    console.warn(
      `No localization matched ${unnamed.length} stat name key(s): ${listed.join(', ')}` +
      `${remainder > 0 ? `, and ${remainder} more` : ''}. Those stats will be returned by their ` +
      `numeric id until src/statEnumMap.json names them as the game data does.`
    );
  }

  // A configured language that the update did not produce. This is the only validation there is:
  // the set of languages a source serves is not reliably discoverable -- swgoh-comlink's own error
  // message advertises seventeen locales, omitting four that work and adding seven this service has
  // never seen -- so a name is only knowably wrong once the fetch has been attempted. An operator
  // who typed one wrong hears about it here rather than discovering it as a missing translation.
  _warnMissingLanguages() {
    if (this.languages.all) return;

    const produced = this._version.languages;

    // Nothing at all came back: whatever went wrong is bigger than a language name, and the update
    // that failed reports it itself.
    if (produced.length === 0) return;

    const missing = this.languages.requested.filter(language => !produced.includes(language));
    if (missing.length === 0) return;

    console.warn(
      `Configured language(s) ${missing.join(', ')} produced no localization and cannot be served. ` +
      `The set of languages a source offers is not published anywhere reliable, so check the ` +
      `spelling against the ones that did arrive: ${produced.join(', ')}. They are retried the ` +
      `next time the localization version changes.`
    );
  }

  async updateCheck(gameVersion, localizationVersion, force = false) {
    try {
      let updated = false;
      let versionsFetched = false;
      if (!gameVersion || !localizationVersion) {
        const versions = await this._availableVersions();
        gameVersion = versions.latestGamedataVersion;
        localizationVersion = versions.latestLocalizationBundleVersion;
        versionsFetched = true;
      }
      // The two decisions are taken separately, because the two versions move separately upstream.
      // Most game updates change the game data and leave localization exactly where it was, and
      // fetching fourteen unchanged localization files is the single most expensive thing this
      // service can be talked into doing for no reason at all.
      const gameDataDecision = this._gameDataDecision(gameVersion, force);
      const localizationDecision = this._localizationDecision(localizationVersion, force);

      if (!versionsFetched && (gameDataDecision.update || localizationDecision.update)) {
        for (const source of this._sources()) {
          await source.prepareUpdate();
        }
      }

      // Say so either way. A pass that is skipped silently is indistinguishable from one that
      // quietly repeated itself, and an operator watching an update go by is the only person in a
      // position to notice that it did the wrong amount of work.
      if (gameDataDecision.update) {
        await this.updateGameData(gameVersion);
        updated = true;
      } else {
        console.log(`No game data update needed: ${gameDataDecision.reason}.`);
      }

      if (localizationDecision.update) {
        await this.updateLocalizationBundle(localizationVersion);
        updated = true;
      } else {
        console.log(`No localization update needed: ${localizationDecision.reason}.`);
      }

      // A kind that did not update because the source reports the very version already on disk has
      // been vouched for, and if that data came out of the image the record should stop calling it
      // bundled. Nothing else can retire that stamp: no update runs, so `markUpdated` is never
      // reached, and a deployment whose bundle is current would otherwise warn about stale bundled
      // data on every restart until the game version moved. Rezipping is deliberately not part of
      // this -- nothing about the data changed, only what the record says produced it.
      const confirmed = [
        [KINDS.GAME_DATA, gameDataDecision],
        [KINDS.LOCALIZATION, localizationDecision]
      ].filter(([kind, decision]) => markConfirmed(this._version, kind, decision));

      for (const [kind, decision] of confirmed) {
        console.log(
          `${FIELDS[kind].label} unpacked from the image is the version ${decision.confirms} reports ` +
          `as current, so the record now names ${decision.confirms} as its source.`
        );
      }

      if (updated || confirmed.length > 0) {
        await this.writeFile('dataVersion', this._version);
      }

      if (updated) {
        await this._zipGameData();
      }

      console.log(`Data updates complete! Using ${JSON.stringify(this._version)}`);

      return updated;
    } catch(error) {
      throw(error);
    }
  }

  async writeFile(fileName, jsonContents) {
    try {
      return await fs.promises.writeFile(path.join(this.dataPath, `${fileName}.json`), JSON.stringify(jsonContents), {encoding: "utf8"});
    } catch(error) {
      throw(error);
    }
  }

  async readFile(fileName) {
    try {
      return JSON.parse(await fs.promises.readFile(path.join(this.dataPath, `${fileName}.json`), {encoding: "utf8"}));
    } catch(error) {
      throw(error);
    }
  }
}
