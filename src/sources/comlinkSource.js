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

// Fetching per locale means naming the locales, which the single bundle used to do implicitly.
// Nothing publishes a list worth reading -- comlink's own error message advertises seventeen,
// omitting four of these that demonstrably work and inventing seven it does not serve -- so the
// set that was verified live against a running instance is carried here instead.
//
// This list being wrong costs only the languages it is wrong about: a locale comlink rejects is
// logged and skipped, so a game that adds or renames one degrades to a warning rather than a
// failed update. It is only consulted when LANGUAGES is unset; an operator who names languages
// gets exactly those asked for, including ones this list has never heard of.
const KNOWN_LOCALES = [
  'eng_us', 'chs_cn', 'cht_cn', 'fre_fr', 'ger_de', 'ind_id', 'ita_it',
  'jpn_jp', 'kor_kr', 'por_br', 'rus_ru', 'spa_xm', 'tha_th', 'tur_tr'
];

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
    // Set the first time this comlink refuses a locale-suffixed bundle id for every locale asked
    // for, which is what an instance older than the suffix looks like. From then on localization
    // is fetched as one bundle, the way it always was, without re-attempting fourteen requests
    // that are already known to fail.
    this.perLocaleUnsupported = false;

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

    // USE_ITEMS is what the startup warning tells a memory-constrained operator to set, and it is
    // the only setting that brings a comlink update inside 512 MB. But `items` is a newer parameter
    // than this service's oldest supported swgoh-comlink, and an instance that predates it refuses
    // the request outright. Taking the advice must not be the thing that breaks the update, so a
    // refusal falls back to the request this service has always made -- the same detect, warn once,
    // and stop asking shape the locale suffix uses -- rather than propagating.
    if (this.useItems && !this.itemsUnsupported) {
      try {
        console.log(`Fetching game data using items parameter`);
        gameData = await this.clientStub.getGameDataWithItems(versionString, GAME_DATA_ITEMS, INCLUDE_PVE_UNITS);
      } catch (error) {
        this.itemsUnsupported = true;
        console.warn(
          `${this.describe()} would not serve game data by items (${error.message}), so the ` +
          `${this.useSegments ? 'segmented' : 'whole'} request is being made instead. That works, ` +
          `but it is what USE_ITEMS was set to avoid: it peaked at ${this.useSegments ? '~719MB' : 'over 512MB'} ` +
          `where items peaks at ~315MB, so an update may be killed on a memory constrained host. ` +
          `A newer swgoh-comlink accepts the items parameter.`
        );
      }
    }

    if (gameData !== undefined) {
      return buildData(gameData);
    }

    if (this.useSegments) {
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

  // One request per language, always -- narrowed or not.
  //
  // comlink cannot stream, so a response is fully resident before anything is decoded out of it.
  // Asking for the whole bundle therefore means holding all fourteen languages' compressed bytes
  // at once no matter how carefully they are decoded afterwards. So this asks for one locale at a
  // time whatever LANGUAGES says, and the whole-bundle peak is gone from the default deployment
  // rather than only from a narrowed one: through scripts/memory-test.sh, all fourteen languages
  // either way in a 512MB container, the localization phase peaked at 288-336 MB fetching the
  // bundle against 145-147 MB fetching per locale. It costs the requests -- 12-13s of localization
  // became 10-20s -- which is nothing against the service's documented rate limits.
  //
  // What narrowing then saves is the calls themselves: thirteen requests and their payloads that
  // were never wanted, rather than a filter over bytes already downloaded.
  async *getLocalization(versionString) {
    // An swgoh-comlink too old to accept a locale suffix has already been discovered by a previous
    // update, and asks nothing more of it.
    if (this.perLocaleUnsupported) {
      yield* this._localizationBundle(versionString);
      return;
    }

    // LANGUAGES unset means every language, which per-locale fetching has to enumerate; the
    // configured set says so directly.
    const languages = this.languages.all ? KNOWN_LOCALES : this.languages.requested;
    const failures = [];
    let fetched = 0;

    for (const language of languages) {
      try {
        yield* this._localizationBundle(localizationBundleId(versionString, language));
        fetched++;
      } catch (error) {
        // Languages are deliberately not checked against any list comlink publishes -- its own
        // error message both omits locales that work and invents ones that do not -- so attempting
        // the fetch is the check, and one language that does not exist must not cost the thirteen
        // that do. Warned about below rather than here, because a failure only means "no such
        // language" once some other language has succeeded.
        failures.push({ language, error });
      }
    }

    // Not one locale accepted. That is not fourteen bad language names, it is a comlink that does
    // not accept the suffix at all -- older instances predate it -- and an existing deployment must
    // not be broken by this service having got cleverer. Fall back to the one request it has always
    // made, say so once, and stop asking per locale from here on.
    if (fetched === 0) {
      this.perLocaleUnsupported = true;
      console.warn(
        `${this.describe()} would not serve localization one locale at a time ` +
        `(${failures[0].error.message}), so the whole bundle is being fetched in one request ` +
        `instead. That is what this service has always done and it works, but it holds every ` +
        `language in memory at once; a newer swgoh-comlink accepts the locale suffix and does not.`
      );

      yield* this._localizationBundle(versionString);
      return;
    }

    for (const { language, error } of failures) {
      console.warn(`Unable to fetch ${language} localization from ${this.describe()}: ${error.message}`);
    }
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
      // Nothing that was not asked for is decoded, whether it arrived in a single-locale response
      // or in the whole bundle the fallback path fetches. Every response also carries
      // Loc_Key_Mapping.txt, which a narrowed deployment skips here; a deployment that wants
      // everything decodes it once per response, as 4 KB of no stat names at all.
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
