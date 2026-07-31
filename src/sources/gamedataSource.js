// The swgoh-utils/gamedata repository as a data source.
//
// The community publishes, on a public repository, the same game data this service otherwise builds
// out of swgoh-comlink. An operator who does not want to run and maintain a comlink can point at it
// instead: `GAME_DATA_SOURCE=gamedata`, and nothing else.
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
// Localization also lives in that repository, as one brotli file per language, and is not fetched
// here yet: it needs a streaming decode to stay inside the memory budget, which is its own piece of
// work. Until then this source supplies game data only, and ../sources/index says so at startup
// rather than letting an operator find out during an update.

const DataSource = require('./dataSource');
const { GamedataRepository } = require('./gamedataRepository');
const { assertBuiltGameData } = require('../gameDataShape');
const { isSameVersion } = require('../dataVersion');

// Derived from the manifest, never hard-coded: the repository renamed `Loc_ENG_US.txt.json` to
// `Loc_ENG_US.txt.json.br` within the last quarter and deleted the old name, and `units.json` and
// `effect.json` went the same way. `gameData.json` is plain today and the `.br` alternative costs
// one character to accept.
const GAME_DATA_FILE = /^gameData\.json(\.br)?$/;

module.exports = class GamedataSource extends DataSource {
  constructor(options = {}) {
    super('gamedata');

    this.repository = new GamedataRepository({ url: options.gamedataUrl });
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
};
