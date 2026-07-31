// swgoh-comlink as a data source.
//
// This is the original -- and until this refactor, only -- way this service got its data. Every
// flag it has ever honoured is honoured here unchanged: USE_ITEMS, USE_SEGMENTS, USE_UNZIP, and
// the HMAC signing keys. Nothing in this file is new behaviour; it is the code that used to sit
// inside DataBuilder's update methods, moved behind the source interface.

const ComlinkStub = require('@swgoh-utils/comlink');
const JSZip = require('jszip');
const { createInterface } = require('readline');
const { once } = require('events');

const DataSource = require('./dataSource');
const buildData = require('../buildData');
const { collectStatName } = require('../localization');
const { LanguageSelection } = require('../languages');
const { comlinkMemoryWarning, unzipWarning } = require('../guardrails');
const { KINDS } = require('../dataVersion');

const INCLUDE_PVE_UNITS = false;
const GAME_DATA_ITEMS = String(4n | 8n | 32n | 4194304n | 33554432n | 68719476736n | 137438953472n);

// integer values *MUST* be designated as BigInts (using the 'n' notation) to be properly handled by JavaScript
// and not treated as floats or overflowing the 2^32 standard max.
//public enum GameDataItemsEnum
// {
// 	public const GameDataItemsEnum SkillDefinitions = 4;
// 	public const GameDataItemsEnum EquipmentDefinitions = 8;
// 	public const GameDataItemsEnum AllTables = 32;
// 	public const GameDataItemsEnum StatProgression = 4194304;
// 	public const GameDataItemsEnum StatMod = 33554432;
// 	public const GameDataItemsEnum RelicTierDefinitions = 68719476736;
// 	public const GameDataItemsEnum UnitDefinitions = 137438953472;
// }

// comlink's localization files are `key|value` text, one entry per line, with `#` comments. What
// happens to a key/value pair once it has been split out -- whether it names a stat, and what the
// name actually is once display decoration is off it -- belongs to ../localization.
const processLocalizationLine = (langMap, line) => {
  if (line.startsWith('#')) return;
  const [ key, val ] = line.split(/\|/g).map(s => s.trim());
  if (!key || !val) return;

  collectStatName(langMap, key, val);
}

const processStreamByLine = async (fileStream) => {
  const langMap = {};

  try {
    const rl = createInterface({ input: fileStream });

    rl.on('line', (line) => processLocalizationLine(langMap, line));

    await once(rl, 'close');
  } catch (err) {
    console.error(err);
  }

  return langMap;
};

const processFileContentsByLine = (content) => {
  const langMap = {};

  let lines = content.split(/\n/g);
  //Iterate each line and build language index
  for (let i = 0; i < lines.length; i++) {
    processLocalizationLine(langMap, lines[i]);
  }

  return langMap;
}

// 'Loc_ENG_US.txt' -> 'eng_us'
const toLanguageName = (fileName) => `${fileName.replace(/(Loc_)|(.txt)/gi,'').toLocaleLowerCase()}`;

// comlink serves a single language when the locale is appended to the bundle id -- 'eng_us' becomes
// ':ENG_US' on the end of the version string. Confirmed live: the response envelope is identical,
// the zip is 15.5x smaller (2.08 MiB against 32.13 MiB), all fourteen locale tokens are accepted,
// and an unknown one raises rather than quietly returning all fourteen.
const localizationBundleId = (versionString, language) => `${versionString}:${language.toUpperCase()}`;

module.exports = class ComlinkSource extends DataSource {
  constructor(options = {}) {
    super('comlink');

    this.url = options.url || 'http://localhost:3000';
    this.useSegments = !!(options.useSegments && options.useSegments === "true");
    this.useItems = !!(options.useItems && options.useItems === "true");
    this.useUnzip = !!(options.useUnzip && options.useUnzip === "true");
    // Defaults to every language, so a source constructed on its own fetches what this service has
    // always fetched.
    this.languages = options.languageSelection || new LanguageSelection();

    this.clientStub = new ComlinkStub({
      url: this.url,
      accessKey: options.accessKey || '',
      secretKey: options.secretKey || ''
    });
  }

  describe() {
    return `swgoh-comlink at ${this.url}`;
  }

  // Both of this source's warnings are memory warnings, and each is scoped to the kind of data the
  // setting behind it actually changes: USE_ITEMS and USE_SEGMENTS decide how game data is
  // fetched, USE_UNZIP decides how localization is fetched. A comlink asked for only one of the two
  // kinds is therefore never warned about the other, because the setting could not cost it
  // anything. The wording, and the measured figures in it, live in ../guardrails.
  warnings(kinds = []) {
    const warnings = [];

    if (kinds.includes(KINDS.GAME_DATA) && !this.useItems && !this.useSegments) {
      warnings.push(comlinkMemoryWarning(this.describe()));
    }

    if (kinds.includes(KINDS.LOCALIZATION) && this.useUnzip) {
      warnings.push(unzipWarning(this.describe()));
    }

    return warnings;
  }

  async getVersions() {
    const metaData = await this.clientStub.getMetaData();

    return {
      latestGamedataVersion: metaData.latestGamedataVersion,
      latestLocalizationBundleVersion: metaData.latestLocalizationBundleVersion
    };
  }

  async prepareUpdate() {
    // Preserved verbatim from the pre-refactor updateCheck, which fetched metadata and enums
    // ahead of an update and discarded both. Removing it is explicitly out of scope, and it is
    // not quite a no-op -- buildMetaData throws on a metadata response with no config -- so it
    // stays rather than quietly changing what an existing deployment asks of its comlink.
    const metaData = await this.clientStub.getMetaData();
    await this.clientStub.getEnums();
    buildMetaData(metaData);
  }

  async getGameData(versionString) {
    let gameData;

    if (this.useItems) {
      console.log(`Fetching game data using items parameter`);
      gameData = await this.clientStub.getGameDataWithItems(versionString, GAME_DATA_ITEMS, INCLUDE_PVE_UNITS);
    } else if (this.useSegments) {
      const { GameDataSegment } = await this.clientStub.getEnums();

      const collections = [
        'equipment',
        'relicTierDefinition',
        'skill',
        'statModSet',
        'statProgression',
        'table',
        'units',
        'xpTable'
      ];

      gameData = {};

      const segments = Object.entries(GameDataSegment);
      let found = 0;
      for (let i = 0; i < segments.length - 1; i++) {
        const [key, val] = segments[i];

        if (!val) continue;
        const data = await this.clientStub.getGameData(versionString, INCLUDE_PVE_UNITS, val);

        for (const collection of collections) {
          if (!gameData[collection] && data[collection] && data[collection].length > 0) {
            console.log(`Found ${collection} in segment ${val}`);
            gameData[collection] = data[collection];
            found++;
          }
        }

        if (found === collections.length) {
          console.log(`Found all data collections by segment ${val}, no need to continue`);
        }
      }
    } else {
      console.log(`Fetching game data without using segments parameter`);
      gameData = await this.clientStub.getGameData(versionString, INCLUDE_PVE_UNITS);
    }

    return buildData(gameData);
  }

  // comlink serves the whole localization bundle in one response and cannot stream it, so the
  // bundle is resident while its languages are decoded. Only one decoded language is live at a
  // time, which is what the interface guarantees.
  //
  // Where the bundle can be made smaller is on the wire. A deployment that wants every language
  // asks for the bundle exactly as this service always has, in one request. A deployment that has
  // narrowed its languages asks for one at a time by locale id, so the saving is in what gets
  // downloaded rather than in what gets thrown away afterwards -- fourteen single-locale calls take
  // about as long in total as one bare call, and each one is a fifteenth of the size.
  async *getLocalization(versionString) {
    if (this.languages.all) {
      yield* this._localizationBundle(versionString);
      return;
    }

    const failures = [];

    for (const language of this.languages.requested) {
      try {
        yield* this._localizationBundle(localizationBundleId(versionString, language));
      } catch (error) {
        // Configured languages are deliberately not checked against any list comlink publishes --
        // its own error message advertises a set that both omits locales that work and invents
        // ones that do not -- so attempting the fetch is the check, and one language that does not
        // exist must not cost the thirteen that do.
        console.warn(`Unable to fetch ${language} localization from ${this.describe()}: ${error.message}`);
        failures.push(error);
      }
    }

    // Every single language failing is not a language problem, it is a comlink problem, and an
    // update that quietly produced no localization at all would take every stat name with it.
    if (failures.length === this.languages.requested.length) throw failures[0];
  }

  // One request, and whatever languages come back in it.
  async *_localizationBundle(bundleId) {
    const unzip = this.useUnzip;
    let localizationBundle = await this.clientStub.getLocalizationBundle(bundleId, unzip);

    if (!unzip) {
      const zipped = await (new JSZip())
        .loadAsync(Buffer.from(localizationBundle.localizationBundle, 'base64'), { base64:true });
      localizationBundle = Object.entries(zipped.files);
    } else {
      localizationBundle = Object.entries(localizationBundle);
    }

    // iterate languages
    for (const [fileName, content] of localizationBundle) {
      const language = toLanguageName(fileName);
      // Nothing that was not asked for is decoded. Every single-locale response also carries
      // Loc_Key_Mapping.txt, which holds no stat names at all, so a narrowed deployment would
      // otherwise decode it once per language for nothing.
      if (!this.languages.includes(language)) continue;

      let entries;

      if (!unzip) {
        const fileStream = content.nodeStream();
        entries = await processStreamByLine(fileStream);
      } else {
        entries = processFileContentsByLine(content);
      }

      yield { language, entries };
    }
  }
}

function buildMetaData(metaData) {
  let i = metaData.config.length;
  const configMap = {};
  while (i--) {
    const config = metaData.config[i];
    configMap[config.key] = config.value;
  }
}
