// Pins language subsetting below the HTTP surface: what LANGUAGES and DEFAULT_LANGUAGE mean, what
// gets *downloaded* as a result, and when a change to either is a reason to fetch anything.
//
// Two of these matter more than the rest.
//
//   - **Restricting languages has to reduce what is downloaded**, not just what is written. A
//     filter applied after a 32 MiB bundle has already arrived would pass every test in
//     languageSubset.test.js and save an operator nothing at all, so what the source asks comlink
//     for is asserted directly.
//   - **Widening has to trigger a fetch at an unchanged version**, and narrowing has to not. An
//     operator who adds a language is asking for data no version bump will ever announce; an
//     operator who removes one is asking for nothing to happen. Getting the second wrong turns
//     every poll into a full localization update, which is the failure this whole effort exists to
//     prevent.
//
// The HTTP end of it -- what /api answers once the configuration has been applied -- is
// languageSubset.test.js.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const fs = require('fs');
const os = require('os');
const path = require('path');
const JSZip = require('jszip');

const { LanguageSelection } = require('../src/languages');
const { KINDS, needsUpdate, markLanguages, widenedLanguages } = require('../src/dataVersion');
const ComlinkSource = require('../src/sources/comlinkSource');
const DataBuilder = require('../src/dataBuilder');

const FIXTURE = path.join(__dirname, 'fixtures', 'statCalcData');
const LOCALIZATION_VERSION = 'mpomIBgkS_CFcTWMxKn5ZA';

describe('what LANGUAGES means', () => {
  it('means every language the source offers when it is not set', () => {
    const selection = new LanguageSelection({});

    assert.equal(selection.all, true);
    assert.equal(selection.requested, null);
    assert.equal(selection.includes('kor_kr'), true);
  });

  // An env file carrying `LANGUAGES=` is not asking for no languages.
  it('reads an empty value as unset rather than as an empty set', () => {
    assert.equal(new LanguageSelection({ languages: '' }).all, true);
    assert.equal(new LanguageSelection({ languages: '  ,  ' }).all, true);
  });

  it('takes a comma separated list, case insensitively and whitespace tolerantly', () => {
    const selection = new LanguageSelection({ languages: ' ENG_US , ger_de ' });

    assert.deepEqual(selection.requested, ['eng_us', 'ger_de']);
    assert.equal(selection.includes('GER_DE'), true);
    assert.equal(selection.includes('kor_kr'), false);
  });

  it('rejects a value that is not a language name, rather than letting it reach the filesystem', () => {
    assert.throws(() => new LanguageSelection({ languages: '../../package' }), /not a language name/);
    assert.throws(() => new LanguageSelection({ defaultLanguage: '../../package' }), /not a language name/);
  });

  // The set of languages a source serves is not reliably discoverable -- comlink's own error
  // message omits four locales that work and invents seven that do not -- so a name this service
  // has never seen is passed through to the source rather than refused here.
  it('accepts a language it has never heard of, because only the source can say', () => {
    assert.deepEqual(new LanguageSelection({ languages: 'zzz_zz' }).requested, ['eng_us', 'zzz_zz']);
  });
});

describe('the default language', () => {
  it('is eng_us, which is what it has always been', () => {
    assert.equal(new LanguageSelection({}).defaultLanguage, 'eng_us');
    assert.equal(new LanguageSelection({ languages: 'ger_de' }).defaultLanguage, 'eng_us');
  });

  it('can be moved, case insensitively', () => {
    assert.equal(new LanguageSelection({ defaultLanguage: 'GER_DE' }).defaultLanguage, 'ger_de');
  });

  // It is what /api falls back to for a request naming no language or an unavailable one, so
  // excluding it would leave that fallback reading a file that does not exist.
  it('is fetched even when LANGUAGES leaves it out', () => {
    const selection = new LanguageSelection({ languages: 'ger_de' });

    assert.deepEqual(selection.requested, ['eng_us', 'ger_de']);
    assert.equal(selection.includes('eng_us'), true);
  });

  it('says so, because an operator who excluded it has misunderstood something', () => {
    const warnings = new LanguageSelection({ languages: 'ger_de' }).warnings();

    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /DEFAULT_LANGUAGE/);
    assert.match(warnings[0], /LANGUAGES/);
    assert.match(warnings[0], /eng_us/);
  });

  it('says nothing when it was listed, or when nothing was narrowed', () => {
    assert.deepEqual(new LanguageSelection({ languages: 'ger_de,eng_us' }).warnings(), []);
    assert.deepEqual(new LanguageSelection({}).warnings(), []);
    assert.deepEqual(new LanguageSelection({ languages: 'ger_de', defaultLanguage: 'ger_de' }).warnings(), []);
  });
});

describe('what a deployment reports it can serve', () => {
  const produced = ['eng_us', 'ger_de', 'kor_kr'];

  it('is everything that was produced, when nothing was narrowed', () => {
    assert.deepEqual(new LanguageSelection({}).available(produced), produced);
  });

  // Narrowing leaves the files where they are -- they are stale rather than sensitive -- but they
  // stop being selectable at once rather than whenever the next update happens not to write them.
  it('drops a language the configuration no longer asks for, file on disk or not', () => {
    assert.deepEqual(new LanguageSelection({ languages: 'ger_de' }).available(produced), ['eng_us', 'ger_de']);
  });

  // Reported, not configured: a language that was asked for and did not arrive cannot be served,
  // and saying otherwise sends /api to a file that is not there.
  it('reports only what was actually produced, never what was merely asked for', () => {
    assert.deepEqual(new LanguageSelection({ languages: 'ger_de,kor_kr' }).available(['eng_us', 'ger_de']), ['eng_us', 'ger_de']);
  });
});

describe('a configuration that changed since the last update', () => {
  const record = (configured) => markLanguages({ language: LOCALIZATION_VERSION }, configured);
  const decide = (recorded, selection) => needsUpdate(record(recorded), KINDS.LOCALIZATION, {
    version: LOCALIZATION_VERSION,
    source: 'comlink',
    languages: selection.requested
  });

  it('fetches when a language was added, even though the version upstream has not moved', () => {
    const decision = decide(['eng_us'], new LanguageSelection({ languages: 'eng_us,ger_de' }));

    assert.equal(decision.update, true);
    assert.match(decision.reason, /ger_de/);
  });

  it('fetches when the configuration widened to every language', () => {
    const decision = decide(['eng_us'], new LanguageSelection({}));

    assert.equal(decision.update, true);
    assert.match(decision.reason, /every language/);
  });

  it('does not fetch when a language was removed, because the rest are already on disk', () => {
    assert.equal(decide(['eng_us', 'ger_de'], new LanguageSelection({ languages: 'eng_us' })).update, false);
  });

  it('does not fetch when the configuration is unchanged, whatever order it is written in', () => {
    assert.equal(decide(['eng_us', 'ger_de'], new LanguageSelection({ languages: 'ger_de,eng_us' })).update, false);
  });

  // Every deployment upgrading into this release has a record with no languagesConfigured field,
  // written when there was no such thing as a subset. Reading that as a narrowing that has now been
  // widened would run a full fourteen-language update on first boot for all of them.
  it('does not fetch for a record written before any of this existed', () => {
    const legacy = { language: LOCALIZATION_VERSION, languages: ['eng_us', 'ger_de'] };

    for (const selection of [new LanguageSelection({}), new LanguageSelection({ languages: 'ger_de' })]) {
      const decision = needsUpdate(legacy, KINDS.LOCALIZATION, {
        version: LOCALIZATION_VERSION,
        source: 'comlink',
        languages: selection.requested
      });

      assert.equal(decision.update, false, decision.reason);
    }
  });

  it('leaves the game data decision alone, which has no languages to widen', () => {
    const decision = needsUpdate({ game: '0.38.1:KXhT2Xh5TDyolkfWbMedww' }, KINDS.GAME_DATA, {
      version: '0.38.1:KXhT2Xh5TDyolkfWbMedww',
      languages: ['eng_us']
    });

    assert.equal(decision.update, false);
  });

  // The record has to be able to say "everything", and the way it says it is by not saying
  // anything -- so a deployment that narrows and then widens back writes the same file it started
  // with rather than an ever-growing list.
  it('records a subset and unrecords it again', () => {
    assert.deepEqual(markLanguages({}, ['eng_us']).languagesConfigured, ['eng_us']);
    assert.equal(markLanguages(markLanguages({}, ['eng_us']), null).languagesConfigured, undefined);
    assert.equal('languagesConfigured' in markLanguages({}, null), false);
  });

  it('reports nothing to widen when nothing was recorded', () => {
    assert.equal(widenedLanguages({}, ['eng_us']), undefined);
  });

  // null means every language, and is a widening. Absent means the caller is not asking about
  // languages at all, and must never be read as one -- the cost of that mistake is a full
  // localization fetch on every poll.
  it('tells a caller asking for every language from one not asking at all', () => {
    const recorded = { language: LOCALIZATION_VERSION, languagesConfigured: ['eng_us'] };

    assert.match(widenedLanguages(recorded, null), /every language/);
    assert.equal(widenedLanguages(recorded, undefined), undefined);
    assert.equal(needsUpdate(recorded, KINDS.LOCALIZATION, { version: LOCALIZATION_VERSION }).update, false);
  });
});

// The saving is only real if it is on the wire. comlink serves one language when the locale is
// appended to the bundle id, and that -- not a filter over an already-downloaded bundle -- is what
// a narrowed deployment has to do. The stub stands in for the comlink client exactly as the stub
// source in dataVersion.test.js stands in for a source: a plain instance field, replaced after
// construction, with nothing in production code aware a test exists.
describe('what a narrowed deployment downloads from swgoh-comlink', () => {
  const LOCALES = ['ENG_US', 'GER_DE', 'KOR_KR'];

  // A response shaped like comlink's own: a base64 zip, carrying Loc_Key_Mapping.txt alongside
  // whichever locales the id asked for -- the mapping file is in a single-locale response too.
  const bundleFor = async (bundleId) => {
    const [, locale] = bundleId.split(':');
    const zip = new JSZip();

    zip.file('Loc_Key_Mapping.txt', 'SOME_KEY|Some Value\n');
    for (const name of locale ? [locale] : LOCALES) {
      zip.file(`Loc_${name}.txt`, `# a comment\nUnitStat_Health|Health in ${name}\n`);
    }

    return { localizationBundle: await zip.generateAsync({ type: 'base64' }) };
  };

  const comlink = ({ languages, failing = [] } = {}) => {
    const source = new ComlinkSource({ languageSelection: new LanguageSelection({ languages: languages }) });
    const requested = [];

    source.clientStub = {
      getLocalizationBundle: async (bundleId) => {
        requested.push(bundleId);
        if (failing.some(locale => bundleId.endsWith(`:${locale}`))) throw new Error(`${bundleId} is not a valid id`);
        return bundleFor(bundleId);
      }
    };

    return { source, requested };
  };

  const collect = async (source) => {
    const produced = [];
    for await (const { language, entries } of source.getLocalization(LOCALIZATION_VERSION)) {
      if (Object.keys(entries).length > 0) produced.push(language);
    }
    return produced;
  };

  it('asks for the whole bundle in one request when every language is wanted', async () => {
    const { source, requested } = comlink();

    assert.deepEqual(await collect(source), ['eng_us', 'ger_de', 'kor_kr']);
    assert.deepEqual(requested, [LOCALIZATION_VERSION]);
  });

  // The fetch is per language and the id carries the locale: 2.08 MiB apiece against 32.13 MiB for
  // the bundle. A filter applied after the fact would look identical from the outside and cost the
  // operator every byte of the difference.
  it('asks for one language at a time, by locale, when the set was narrowed', async () => {
    const { source, requested } = comlink({ languages: 'ger_de' });

    assert.deepEqual(await collect(source), ['eng_us', 'ger_de']);
    assert.deepEqual(requested, [`${LOCALIZATION_VERSION}:ENG_US`, `${LOCALIZATION_VERSION}:GER_DE`]);
    assert.ok(!requested.includes(LOCALIZATION_VERSION), 'the whole bundle was downloaded anyway');
  });

  it('never yields a language that was not asked for', async () => {
    const { source } = comlink({ languages: 'ger_de,eng_us' });

    assert.deepEqual(await collect(source), ['eng_us', 'ger_de']);
  });

  // Configured languages are not checked against any list comlink publishes, because that list is
  // wrong in both directions. Attempting the fetch is the check -- so one bad name costs that
  // language and nothing else.
  it('keeps the languages that worked when one of them does not exist', async () => {
    const { source } = comlink({ languages: 'ger_de,zzz_zz', failing: ['ZZZ_ZZ'] });
    const warned = [];
    const saved = console.warn;
    console.warn = (...args) => { warned.push(args.join(' ')); };

    try {
      assert.deepEqual(await collect(source), ['eng_us', 'ger_de']);
    } finally {
      console.warn = saved;
    }

    assert.equal(warned.length, 1, warned.join('\n'));
    assert.match(warned[0], /zzz_zz/);
  });

  // Every language failing is not a bad language, it is a bad comlink, and an update that quietly
  // produced no localization at all would take every stat name on the service with it.
  it('fails the update when no language could be fetched at all', async () => {
    const { source } = comlink({ languages: 'ger_de', failing: ['ENG_US', 'GER_DE'] });
    const saved = console.warn;
    console.warn = () => {};

    try {
      await assert.rejects(() => collect(source), /not a valid id/);
    } finally {
      console.warn = saved;
    }
  });
});

// The rules above decide; this is what they cause. A real DataBuilder, a real data directory, a
// source that hands back every language there is -- and the question of which files come out the
// other end.
describe('a real localization update over a narrowed configuration', () => {
  const ALL_LANGUAGES = ['eng_us', 'fre_fr', 'ger_de', 'kor_kr'];
  const NEW_LOCALIZATION_VERSION = 'aBcDeFgHiJkLmNoPqRsTuV';

  // Deliberately generous: it yields everything, so what lands on disk is decided by the
  // configuration rather than by the source being well behaved.
  const everyLanguage = (localizationVersion) => ({
    name: 'comlink',
    asked: [],
    describe() { return 'a stub'; },
    async getVersions() {
      return { latestGamedataVersion: '0.38.1:KXhT2Xh5TDyolkfWbMedww', latestLocalizationBundleVersion: localizationVersion };
    },
    async prepareUpdate() {},
    async getGameData() { return { unitData: {} }; },
    async *getLocalization(versionString) {
      this.asked.push(versionString);
      for (const language of ALL_LANGUAGES) yield { language: language, entries: { 1: `Health in ${language}` } };
    }
  });

  const update = async ({ languages, localizationVersion = NEW_LOCALIZATION_VERSION, record }) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'swgoh-stats-languages-'));
    const saved = { log: console.log, debug: console.debug, warn: console.warn };
    const warned = [];

    try {
      fs.cpSync(FIXTURE, directory, { recursive: true });
      if (record) fs.writeFileSync(path.join(directory, 'dataVersion.json'), JSON.stringify(record));

      console.log = () => {};
      console.debug = () => {};
      console.warn = (...args) => { warned.push(args.join(' ')); };

      const builder = new DataBuilder({ dataPath: directory, languages: languages });
      await builder.init();

      const source = everyLanguage(localizationVersion);
      builder.gameDataSource = builder.localizationSource = source;

      const updated = await builder.updateCheck();

      return {
        updated: updated,
        asked: source.asked,
        warned: warned,
        available: builder.getLanguages(),
        files: fs.readdirSync(directory).sort(),
        record: JSON.parse(fs.readFileSync(path.join(directory, 'dataVersion.json'), 'utf8'))
      };
    } finally {
      Object.assign(console, saved);
      fs.rmSync(directory, { recursive: true, force: true });
    }
  };

  it('writes only the configured languages, whatever the source hands back', async () => {
    const { record, files, available } = await update({ languages: 'ger_de,kor_kr' });

    assert.deepEqual(record.languages, ['eng_us', 'ger_de', 'kor_kr']);
    assert.deepEqual(available, ['eng_us', 'ger_de', 'kor_kr']);
    assert.ok(!files.includes('fre_fr.json'), files.join(', '));
  });

  // The one language that has to be there whatever the operator configured, because it is what
  // every request that names nothing falls back to.
  it('writes the default language even though LANGUAGES excludes it', async () => {
    const { files, warned } = await update({ languages: 'ger_de' });

    assert.ok(files.includes('eng_us.json'), files.join(', '));
    assert.ok(warned.some(warning => /DEFAULT_LANGUAGE/.test(warning)), warned.join('\n'));
  });

  it('records what was configured, so the next check can tell it has changed', async () => {
    const { record } = await update({ languages: 'ger_de' });

    assert.deepEqual(record.languagesConfigured, ['eng_us', 'ger_de']);
  });

  it('records nothing about configuration when every language is wanted', async () => {
    const { record } = await update({});

    assert.deepEqual(record.languages, ALL_LANGUAGES);
    assert.equal('languagesConfigured' in record, false);
  });

  it('says which configured language produced nothing, since only the attempt can tell', async () => {
    const { warned, available } = await update({ languages: 'ger_de,zzz_zz' });

    assert.deepEqual(available, ['eng_us', 'ger_de']);
    assert.ok(warned.some(warning => /zzz_zz/.test(warning)), warned.join('\n'));
  });

  // The pair that matters at the update level rather than at the decision level: adding a language
  // fetches, removing one does not.
  it('fetches at an unchanged version when a language was added', async () => {
    const { updated, asked, record } = await update({
      languages: 'ger_de',
      localizationVersion: LOCALIZATION_VERSION,
      record: { game: '0.38.1:KXhT2Xh5TDyolkfWbMedww', language: LOCALIZATION_VERSION, languages: ['eng_us'], languagesConfigured: ['eng_us'] }
    });

    assert.equal(updated, true);
    assert.deepEqual(asked, [LOCALIZATION_VERSION]);
    assert.deepEqual(record.languages, ['eng_us', 'ger_de']);
  });

  it('fetches nothing at an unchanged version when a language was removed', async () => {
    const { updated, asked, available } = await update({
      languages: 'eng_us',
      localizationVersion: LOCALIZATION_VERSION,
      record: {
        game: '0.38.1:KXhT2Xh5TDyolkfWbMedww',
        language: LOCALIZATION_VERSION,
        languages: ['eng_us', 'ger_de'],
        languagesConfigured: ['eng_us', 'ger_de']
      }
    });

    assert.equal(updated, false);
    assert.deepEqual(asked, []);
    assert.deepEqual(available, ['eng_us']);
  });
});
