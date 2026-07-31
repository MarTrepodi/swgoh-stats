// Pins localization from the gamedata repository: which files it fetches, how it reads them, and
// what it refuses.
//
// This is the piece that makes `DATA_SOURCE=gamedata` a complete configuration -- game data and
// localization both from the community repository, no swgoh-comlink anywhere -- and it is also the
// piece with a memory budget attached. The repository's fourteen localization files decode to
// roughly 224 MB, the largest single one to 29.6 MB, and this service wants about a hundred keys out
// of the 70,000 in each. Reading one whole and then parsing it costs 305 MB across a full update
// against 113 MB read as a stream, which is the difference between fitting in a small container and
// being killed in one. So the assertions here are not only about what comes out:
//
//   - **What comes out must be byte-identical to the other route to the same data.** The
//     swgoh-comlink source decodes pipe-delimited text and this one decodes keyed JSON, but a stat
//     name is a stat name; if the two disagree, an operator's /api output changes when they switch
//     source, which is exactly what must not happen.
//   - **What is held while it comes out must not scale with the file.** Asserted by measuring it
//     over a file large enough that reading it whole is unmistakable.
//   - **A tokenizer, not a search.** These files are 70,000 human-written strings and one of them
//     will eventually contain something that looks like a key. Finding it must not produce a stat.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

const GamedataSource = require('../src/sources/gamedataSource');
const DataBuilder = require('../src/dataBuilder');
const { LanguageSelection } = require('../src/languages');
const { startRepository } = require('./helpers/gamedataRepository');

const FIXTURE = path.join(__dirname, 'fixtures', 'statCalcData');
const BUILT_GAME_DATA = JSON.parse(fs.readFileSync(path.join(FIXTURE, 'gameData.json'), 'utf8'));

// What the repository under test publishes. Deliberately versions no real source has ever
// published, and deliberately neither of the ones in the fixture's own dataVersion.json: several
// tests here start from the fixture and expect the update to actually fetch, which it will not do
// against a version it already has. Refreshing the bundled data moves the fixture's versions, so
// these have to stay clear of whatever the game publishes.
const GAME_VERSION = '0.41.0:A0y4VNgeTKaWaXgEbWR2Lg';
const LOCALE_VERSION = 'Zt4KpQ81SDaLmYvRc7WEXg';

// Real name keys from src/statEnumMap.json, and one real decorated value per shape the game
// actually publishes. `UnitStat_Intelligence_TU7` is the renamed key for stat 4; `Güç (GÜÇ)` is the
// Turkish value verbatim, abbreviation in Ü/Ç; `力量(STR)` is the Chinese one, with no space before
// the parenthetical. Both are decoration the service is expected to strip.
const NAMES = {
  UnitStat_Health: 'Health',
  UnitStat_Strength: '[00FF4B]Güç (GÜÇ)[-]',
  UnitStat_Agility: '[00FF4B]力量(STR)[-]',
  UnitStat_Intelligence_TU7: 'Tactics',
  UnitStat_Speed: 'Speed'
};

const NAMED = { 1: 'Health', 2: 'Güç', 3: '力量', 4: 'Tactics', 5: 'Speed' };

// Localization keys this service has never heard of, which is what 70,000 of the entries in a real
// file are. They exist here so that a test is reading a document rather than a handful of pairs.
const noise = (count, filler = 'x') => {
  const entries = {};
  for (let i = 0; i < count; i++) entries[`SomeUiKey_${i}`] = `${filler}${i}`;
  return entries;
};

// Compressed at the lowest quality the format has: what is under test is the decode, and the
// published files take as long to compress as they do because they were compressed once, upstream.
const localizationFile = ({ version = LOCALE_VERSION, data = NAMES, compressed = true } = {}) => {
  const body = Buffer.from(JSON.stringify({ version: version, data: data }), 'utf8');

  return compressed
    ? zlib.brotliCompressSync(body, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 1 } })
    : body;
};

const manifestFor = ({
  gameVersion = GAME_VERSION,
  localeVersion = LOCALE_VERSION,
  languages = ['ENG_US', 'GER_DE'],
  files = {}
} = {}) => ({
  gameVersion: gameVersion,
  localeVersion: localeVersion,
  assetVersion: '100043',
  'gameData.json': gameVersion,
  ...Object.fromEntries(languages.map(language => [`Loc_${language}.txt.json.br`, localeVersion])),
  'Loc_Key_Mapping.txt.json.br': localeVersion,
  ...files
});

// A repository publishing the manifest, the game data and one localization file per language.
const startPublishing = async ({ languages = ['ENG_US', 'GER_DE'], manifest, files = {} } = {}) => {
  const published = {
    'allVersions.json': manifest || manifestFor({ languages: languages }),
    'gameData.json': { version: GAME_VERSION, data: BUILT_GAME_DATA },
    'Loc_Key_Mapping.txt.json.br': localizationFile({ data: { SomeUiAlias: '__UnitStat_Health' } }),
    ...Object.fromEntries(languages.map(language => [`Loc_${language}.txt.json.br`, localizationFile()])),
    ...files
  };

  return startRepository(published);
};

const sourceFor = (repository, options = {}) => new GamedataSource({
  gamedataUrl: repository.url,
  ...options
});

const collect = async (source, version = LOCALE_VERSION) => {
  const produced = [];
  for await (const language of source.getLocalization(version)) produced.push(language);
  return produced;
};

describe('localization from the gamedata repository', () => {
  it('yields every language the manifest publishes, named and stripped of display markup', async () => {
    const repository = await startPublishing();

    try {
      const produced = await collect(sourceFor(repository));

      assert.deepEqual(produced.map(({ language }) => language), ['eng_us', 'ger_de']);
      assert.deepEqual(produced[0].entries, NAMED);
      assert.deepEqual(produced[1].entries, NAMED);
    } finally {
      await repository.close();
    }
  });

  // The language list comes out of the manifest, so a language added upstream arrives without this
  // service being changed -- unlike the comlink source, which has to carry a list of locale tokens
  // because nothing comlink publishes is worth reading.
  it('fetches a language nothing in this service has ever heard of', async () => {
    const repository = await startPublishing({ languages: ['ENG_US', 'ZZZ_QQ'] });

    try {
      const produced = await collect(sourceFor(repository));

      assert.deepEqual(produced.map(({ language }) => language), ['eng_us', 'zzz_qq']);
    } finally {
      await repository.close();
    }
  });

  // 313 entries of client-UI aliases and format strings, not one of which is a stat name key.
  // Fetching it costs a request and a decode to arrive at nothing.
  it('never fetches the key mapping file', async () => {
    const repository = await startPublishing();

    try {
      await collect(sourceFor(repository));

      assert.ok(!repository.requests.some(({ path }) => /Key_Mapping/.test(path)),
        'the key mapping file was fetched, which can only ever produce an empty result');
    } finally {
      await repository.close();
    }
  });

  it('reads file names out of the manifest, including a language published uncompressed', async () => {
    const repository = await startRepository({
      'allVersions.json': manifestFor({
        files: { 'Loc_GER_DE.txt.json.br': undefined, 'Loc_GER_DE.txt.json': LOCALE_VERSION }
      }),
      'Loc_ENG_US.txt.json.br': localizationFile(),
      'Loc_GER_DE.txt.json': localizationFile({ compressed: false })
    });

    try {
      const produced = await collect(sourceFor(repository));

      assert.deepEqual(produced.map(({ language }) => language), ['eng_us', 'ger_de']);
      assert.deepEqual(produced[1].entries, NAMED);
      // Already compressed on the server, so asking for it gzipped as well would buy nothing; the
      // plain one is worth gzipping.
      const asked = Object.fromEntries(repository.requests.map(({ path, acceptEncoding }) => [path, acceptEncoding]));
      assert.equal(asked['/Loc_ENG_US.txt.json.br'], 'identity');
      assert.equal(asked['/Loc_GER_DE.txt.json'], 'gzip');
    } finally {
      await repository.close();
    }
  });

  // The repository published both names side by side for three months during the brotli changeover,
  // and the compressed one is the one that survived.
  it('prefers the compressed name while both are published', async () => {
    const repository = await startRepository({
      'allVersions.json': manifestFor({
        languages: ['ENG_US'],
        files: { 'Loc_ENG_US.txt.json': LOCALE_VERSION }
      }),
      'Loc_ENG_US.txt.json.br': localizationFile(),
      'Loc_ENG_US.txt.json': localizationFile({ compressed: false })
    });

    try {
      const produced = await collect(sourceFor(repository));

      assert.deepEqual(produced.map(({ language }) => language), ['eng_us']);
      assert.ok(repository.requests.some(({ path }) => path === '/Loc_ENG_US.txt.json.br'));
      assert.ok(!repository.requests.some(({ path }) => path === '/Loc_ENG_US.txt.json'));
    } finally {
      await repository.close();
    }
  });
});

// Narrowing has to save the download, not filter one that already happened. That is the whole
// saving: on this source a language costs a request and 1.5 MB on the wire.
describe('language subsetting on the gamedata repository', () => {
  it('requests only the languages this deployment asked for', async () => {
    const repository = await startPublishing({ languages: ['ENG_US', 'GER_DE', 'RUS_RU', 'THA_TH'] });

    try {
      const source = sourceFor(repository, {
        languageSelection: new LanguageSelection({ languages: 'ger_de' })
      });

      const produced = await collect(source);

      // eng_us is the default language, which is fetched whether or not LANGUAGES lists it.
      assert.deepEqual(produced.map(({ language }) => language).sort(), ['eng_us', 'ger_de']);
      assert.deepEqual(
        repository.requests.map(({ path }) => path).filter(path => /^\/Loc_/.test(path)).sort(),
        ['/Loc_ENG_US.txt.json.br', '/Loc_GER_DE.txt.json.br']
      );
    } finally {
      await repository.close();
    }
  });

  // A configured language the repository does not publish is simply absent. Nothing here validates
  // a language name -- the manifest is what exists, and DataBuilder warns about the difference.
  it('asks for nothing at all on behalf of a language the manifest does not publish', async () => {
    const repository = await startPublishing({ languages: ['ENG_US'] });

    try {
      const source = sourceFor(repository, {
        languageSelection: new LanguageSelection({ languages: 'eng_us,klingon_qo' })
      });

      const produced = await collect(source);

      assert.deepEqual(produced.map(({ language }) => language), ['eng_us']);
      assert.ok(!repository.requests.some(({ path }) => /klingon/i.test(path)));
    } finally {
      await repository.close();
    }
  });

  // Wanting only languages this repository does not publish leaves nothing to fetch, and an update
  // that quietly fetches nothing is worse than one that fails: the version would be recorded as
  // done, so it would never be retried, and /api would have no language to answer with.
  it('refuses a pass that would fetch nothing, rather than recording an empty update', async () => {
    const repository = await startPublishing({ languages: ['ENG_US', 'GER_DE'] });

    try {
      const source = sourceFor(repository, {
        languageSelection: new LanguageSelection({ languages: 'klingon_qo', defaultLanguage: 'klingon_qo' })
      });

      await assert.rejects(
        () => collect(source),
        /publishes none of the languages this deployment asked for/
      );

      // And it worked that out from the manifest, without asking for a file that cannot exist.
      assert.ok(!repository.requests.some(({ path }) => /^\/Loc_/.test(path)));
    } finally {
      await repository.close();
    }
  });

  // ../src/languages puts the default language first so the language every request falls back to is
  // on disk before any other is attempted. The manifest lists files alphabetically, so honouring
  // that rule here is a reordering rather than something that falls out for free.
  it('fetches the default language before any other, whatever order the manifest lists', async () => {
    const repository = await startPublishing({ languages: ['CHS_CN', 'ENG_US', 'GER_DE', 'THA_TH'] });

    try {
      const source = sourceFor(repository, {
        languageSelection: new LanguageSelection({ defaultLanguage: 'tha_th' })
      });

      const produced = await collect(source);

      // tha_th sorts last in the manifest and is fetched first regardless.
      assert.equal(produced[0].language, 'tha_th');
      assert.equal(
        repository.requests.map(({ path }) => path).filter(path => /^\/Loc_/.test(path))[0],
        '/Loc_THA_TH.txt.json.br'
      );

      // The rest still arrive -- ordering is all that changed.
      assert.deepEqual(
        produced.map(({ language }) => language).sort(),
        ['chs_cn', 'eng_us', 'ger_de', 'tha_th']
      );
    } finally {
      await repository.close();
    }
  });
});

// The memory invariant, measured rather than asserted. Streaming is a requirement of this source
// rather than a tuning choice, and it is the kind of requirement a later refactor can satisfy on
// paper while quietly breaking -- `JSON.parse` is right there, it is one line, and the tests would
// all still pass. So one of them does not.
describe('reading a language without holding it', () => {
  // Measured in a child process, for reasons that are in the helper: a peak inside one synchronous
  // statement cannot be sampled, and resident memory in a process that has already run twenty tests
  // says nothing about the twenty-first.
  it('reads a document larger than any memory it uses', () => {
    const helper = path.join(__dirname, 'helpers', 'hugeLocalization.js');
    const run = execFileSync(process.execPath, [helper], { encoding: 'utf8', maxBuffer: 1024 * 1024 });

    const line = run.split('\n').find(text => text.startsWith('RESULT '));
    assert.ok(line, `the measurement did not report a result:\n${run}`);

    const { decodedBytes, peakBytes, produced } = JSON.parse(line.slice('RESULT '.length));

    // The whole document was walked: these three are written at the very end of it.
    assert.deepEqual(produced.map(({ language }) => language), ['eng_us']);
    assert.deepEqual(produced[0].entries, { 1: 'Health', 2: 'Güç', 5: 'Speed' });

    // A document cannot be held in less memory than the document. Measured both ways while this was
    // written: reading it as a stream peaked at 0.4x its size, and buffering it at 4.6x -- so there
    // is nothing marginal about which side of this line an implementation falls.
    assert.ok(peakBytes < decodedBytes,
      `reading a ${decodedBytes} byte document peaked at ${peakBytes} bytes, which is a document being held`);
  });

  // A real localization file is 70,000 human-written strings. One of them containing something that
  // looks like a key, or a brace, or a quote, is a question of when rather than whether -- and a
  // scanner that searched the text rather than reading it would invent a stat from it.
  it('reads the document rather than searching it', async () => {
    const repository = await startRepository({
      'allVersions.json': manifestFor({ languages: ['ENG_US'] }),
      'Loc_ENG_US.txt.json.br': localizationFile({
        data: {
          // A value that contains a key/value pair, quotes, braces and an escaped quote.
          SomeAbilityDescription: 'Grants {"UnitStat_Health": "NOT A STAT NAME"} and says \\"hi\\": {0}',
          // A key that merely starts with a wanted one.
          UnitStat_HealthPotion: 'NOT A STAT NAME',
          ...NAMES,
          // Nesting under a wanted key's neighbour, which must not be read as pairs.
          SomeNestedThing: { UnitStat_Speed: 'NOT A STAT NAME EITHER' }
        }
      })
    });

    try {
      const produced = await collect(sourceFor(repository));

      assert.deepEqual(produced[0].entries, NAMED);
    } finally {
      await repository.close();
    }
  });

  // A multi-byte character split across a chunk boundary is decoded by whole codepoints or not at
  // all. There is no way to aim a chunk boundary at a particular byte from out here, so this covers
  // it by weight of numbers: tens of thousands of multi-byte values across a body many chunks long.
  it('decodes multi-byte text that straddles the chunks it arrives in', async () => {
    const repository = await startRepository({
      'allVersions.json': manifestFor({ languages: ['THA_TH'] }),
      'Loc_THA_TH.txt.json.br': localizationFile({
        data: {
          ...noise(40000, 'ความแข็งแกร่ง-พลังชีวิต-'),
          UnitStat_Health: 'พลังชีวิต',
          UnitStat_Strength: '[00FF4B]ความแข็งแกร่ง(STR)[-]'
        }
      })
    });

    try {
      const produced = await collect(sourceFor(repository));

      assert.deepEqual(produced[0].entries, { 1: 'พลังชีวิต', 2: 'ความแข็งแกร่ง' });
    } finally {
      await repository.close();
    }
  });
});

// Whatever route the data took, /api must return the same stat names. An operator moving
// localization from swgoh-comlink to the repository is changing where bytes come from, not what
// their callers see.
describe('the same stat names by either route', () => {
  // What comlink serves for the same content: `key|value` text, one entry per line, with comments.
  // Decoded by the comlink source's own reader, so this compares the two decoders rather than
  // comparing one of them with a restatement of itself.
  const asComlinkText = (data) => [
    '# comment lines are ignored',
    ...Object.entries(data).map(([key, value]) => `${key}|${value}`)
  ].join('\n');

  it('produces byte-identical output from keyed JSON and from pipe-delimited text', async () => {
    const data = { ...noise(500), ...NAMES };

    const repository = await startRepository({
      'allVersions.json': manifestFor({ languages: ['ENG_US'] }),
      'Loc_ENG_US.txt.json.br': localizationFile({ data: data })
    });

    try {
      const [{ entries: fromRepository }] = await collect(sourceFor(repository));

      // The comlink source's decoder, reached the way its own localization fetch reaches it.
      const ComlinkSource = require('../src/sources/comlinkSource');
      const comlink = new ComlinkSource({ url: 'http://comlink.invalid', useUnzip: 'true' });
      comlink.clientStub = {
        getLocalizationBundle: async () => ({ 'Loc_ENG_US.txt': asComlinkText(data) })
      };

      const fromComlink = [];
      for await (const language of comlink.getLocalization(LOCALE_VERSION)) fromComlink.push(language);

      assert.equal(JSON.stringify(fromRepository), JSON.stringify(fromComlink[0].entries));
      assert.deepEqual(fromRepository, NAMED);
    } finally {
      await repository.close();
    }
  });
});

// A localization pass that fetched something it should not record must cost freshness, never
// availability -- and must never leave data on disk under a version it is not, because that data is
// then never refetched.
describe('a localization pass that should not be adopted', () => {
  it('refuses without downloading when the manifest says the files have not caught up', async () => {
    const repository = await startPublishing({
      manifest: manifestFor({
        files: {
          'Loc_ENG_US.txt.json.br': 'AnOlderLocaleVersion',
          'Loc_GER_DE.txt.json.br': 'AnOlderLocaleVersion'
        }
      })
    });

    try {
      await assert.rejects(() => collect(sourceFor(repository)), /upload still in progress/);

      assert.ok(!repository.requests.some(({ path }) => /^\/Loc_/.test(path)),
        '24 MB was downloaded to find out what the 5 KB manifest already said');
    } finally {
      await repository.close();
    }
  });

  // An error page served with a 200 decodes perfectly well and contains no stat names, which would
  // otherwise be recorded as a language successfully fetched and found to be empty.
  it('refuses a body that is not the envelope this repository publishes', async () => {
    const repository = await startPublishing({
      languages: ['ENG_US'],
      files: { 'Loc_ENG_US.txt.json.br': zlib.brotliCompressSync(Buffer.from('{"oops":"not localization"}', 'utf8')) }
    });

    try {
      await assert.rejects(() => collect(sourceFor(repository)), /\{version, data\} envelope/);
    } finally {
      await repository.close();
    }
  });

  it('says so when the repository publishes no localization under any name it knows', async () => {
    const repository = await startRepository({
      'allVersions.json': manifestFor({ languages: [], files: { 'Localization_ENG_US.v2.json.br': LOCALE_VERSION } })
    });

    try {
      await assert.rejects(() => collect(sourceFor(repository)), /publishes no localization files/);
    } finally {
      await repository.close();
    }
  });

  it('refuses a file whose own version is not the one it was asked for', async () => {
    const repository = await startPublishing({
      languages: ['ENG_US'],
      files: { 'Loc_ENG_US.txt.json.br': localizationFile({ version: 'SomethingElseEntirely' }) }
    });

    try {
      await assert.rejects(() => collect(sourceFor(repository)), /SomethingElseEntirely/);
    } finally {
      await repository.close();
    }
  });

  // One language that would not come back is one language. Thirteen that did must not be thrown
  // away with it, and the one that did not is retried at the next version bump.
  it('keeps the languages that arrived when one of them does not', async () => {
    const repository = await startPublishing({
      languages: ['ENG_US', 'GER_DE', 'RUS_RU'],
      files: { 'Loc_GER_DE.txt.json.br': undefined }
    });

    const warnings = [];
    const warn = console.warn;
    console.warn = (message) => warnings.push(message);

    try {
      const produced = await collect(sourceFor(repository));

      assert.deepEqual(produced.map(({ language }) => language), ['eng_us', 'rus_ru']);
      assert.ok(warnings.some(message => /ger_de/.test(message)), 'nothing said which language was missing');
    } finally {
      console.warn = warn;
      await repository.close();
    }
  });

  // Being told to go away is not a fact about one language. Every remaining file would fail the
  // same way without reaching the network, and recording that as a successful update would leave a
  // deployment serving one language until the next version bump.
  it('abandons the pass rather than skipping thirteen languages when the host asks to be left alone', async () => {
    const repository = await startPublishing({
      languages: ['ENG_US', 'GER_DE', 'RUS_RU'],
      files: { 'Loc_GER_DE.txt.json.br': { status: 429 } }
    });

    try {
      const source = sourceFor(repository);

      await assert.rejects(() => collect(source), /answered 429/);
      assert.ok(!repository.requests.some(({ path }) => path === '/Loc_RUS_RU.txt.json.br'),
        'a request was made after the host had asked to be left alone');
    } finally {
      await repository.close();
    }
  });

  // `pipe` does not forward errors between streams, so a body that stops arriving part way through
  // surfaces as an error event on a stream nobody is listening to -- which ends the process rather
  // than the language.
  it('fails the language rather than the process when a connection dies mid-body', async () => {
    const repository = await startPublishing({
      languages: ['ENG_US', 'GER_DE'],
      files: { 'Loc_GER_DE.txt.json.br': { drop: { version: LOCALE_VERSION, data: NAMES } } }
    });

    const warnings = [];
    const warn = console.warn;
    console.warn = (message) => warnings.push(message);

    try {
      const produced = await collect(sourceFor(repository));

      assert.deepEqual(produced.map(({ language }) => language), ['eng_us']);
      assert.ok(warnings.some(message => /ger_de/.test(message) && /could not be read/.test(message)));
    } finally {
      console.warn = warn;
      await repository.close();
    }
  });

  // Every language failing is not fourteen bad language names, it is a repository having a bad
  // minute -- and finishing quietly would record this version as fetched with nothing to show for
  // it, leaving /api with no language to serve until the version moved again.
  it('ends the pass rather than recording a version it fetched nothing for', async () => {
    const repository = await startPublishing({
      languages: ['ENG_US', 'GER_DE'],
      files: { 'Loc_ENG_US.txt.json.br': undefined, 'Loc_GER_DE.txt.json.br': undefined }
    });

    try {
      await assert.rejects(() => collect(sourceFor(repository)), /No localization at all/);
    } finally {
      await repository.close();
    }
  });
});

// The record on disk must never name a version this service did not actually fetch: nothing else
// compares as changed, so a version remembered but not fetched is one that is never fetched.
describe('a localization record that survives a failed pass', () => {
  it('leaves the version and the languages on disk alone when the pass throws', async () => {
    const repository = await startPublishing({
      languages: ['ENG_US', 'GER_DE'],
      manifest: manifestFor({
        files: {
          'Loc_ENG_US.txt.json.br': 'AnOlderLocaleVersion',
          'Loc_GER_DE.txt.json.br': 'AnOlderLocaleVersion'
        }
      })
    });
    const workingDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'swgoh-stats-gamedata-loc-'));
    const saved = { log: console.log, debug: console.debug, warn: console.warn };

    try {
      fs.cpSync(FIXTURE, workingDirectory, { recursive: true });
      console.log = console.debug = console.warn = () => {};

      const builder = new DataBuilder({
        dataPath: workingDirectory,
        localizationSource: 'gamedata',
        gamedataUrl: repository.url
      });
      await builder.init();

      const before = fs.readFileSync(path.join(workingDirectory, 'dataVersion.json'), 'utf8');

      await assert.rejects(() => builder.updateLocalizationBundle(LOCALE_VERSION), /upload still in progress/);

      assert.equal(fs.readFileSync(path.join(workingDirectory, 'dataVersion.json'), 'utf8'), before,
        'a version that was never fetched was written to the record');
      // And the decision is retaken from scratch on the next check, rather than answered from a
      // record that already believes it has this version.
      assert.equal(builder.localizationNeedsUpdate(LOCALE_VERSION), true,
        'the failed version was remembered as fetched, so it will never be fetched');
      assert.deepEqual(builder.getLanguages(), ['eng_us', 'ger_de']);
    } finally {
      Object.assign(console, saved);
      fs.rmSync(workingDirectory, { recursive: true, force: true });
      await repository.close();
    }
  });
});

// The milestone this ticket exists for: the whole service, both kinds of data, one source, and no
// swgoh-comlink configured anywhere.
describe('running end to end with no swgoh-comlink at all', () => {
  const update = async (options = {}) => {
    const repository = await startPublishing({ languages: ['ENG_US', 'GER_DE'] });
    const workingDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'swgoh-stats-gamedata-loc-'));
    const saved = { log: console.log, debug: console.debug, warn: console.warn };

    try {
      fs.cpSync(FIXTURE, workingDirectory, { recursive: true });
      console.log = console.debug = console.warn = () => {};

      const builder = new DataBuilder({
        dataPath: workingDirectory,
        dataSource: 'gamedata',
        gamedataUrl: repository.url,
        ...options
      });

      await builder.init();
      const updated = await builder.updateCheck();

      // Read here rather than handed back as a reader: the working directory is gone by the time
      // the caller looks at any of this.
      const written = Object.fromEntries(fs.readdirSync(workingDirectory).map(entry => [
        entry.replace(/\.json$/, ''),
        JSON.parse(fs.readFileSync(path.join(workingDirectory, entry), 'utf8'))
      ]));

      return {
        updated: updated,
        languages: builder.getLanguages(),
        record: written.dataVersion,
        written: written,
        requests: repository.requests
      };
    } finally {
      Object.assign(console, saved);
      fs.rmSync(workingDirectory, { recursive: true, force: true });
      await repository.close();
    }
  };

  it('updates both kinds of data from the repository and records where they came from', async () => {
    const result = await update();

    assert.equal(result.updated, true);
    assert.deepEqual(result.record.game, GAME_VERSION);
    assert.deepEqual(result.record.language, LOCALE_VERSION);
    assert.equal(result.record.gameSource, 'gamedata');
    assert.equal(result.record.languageSource, 'gamedata');
    assert.deepEqual(result.record.languages, ['eng_us', 'ger_de']);
    assert.deepEqual(result.languages, ['eng_us', 'ger_de']);

    assert.deepEqual(result.written.eng_us, NAMED);
    assert.deepEqual(result.written.ger_de, NAMED);
    assert.deepEqual(Object.keys(result.written.gameData).sort(),
      ['crTables', 'gearData', 'gpTables', 'modSetData', 'relicData', 'unitData']);
  });

  it('talks to nothing but the repository, and asks it for four files', async () => {
    const result = await update();

    assert.deepEqual([...new Set(result.requests.map(({ path }) => path))].sort(), [
      '/Loc_ENG_US.txt.json.br',
      '/Loc_GER_DE.txt.json.br',
      '/allVersions.json',
      '/gameData.json'
    ]);
  });

  it('narrows to the configured languages end to end', async () => {
    const result = await update({ languages: 'ger_de' });

    assert.deepEqual(result.record.languages.sort(), ['eng_us', 'ger_de']);
    assert.deepEqual(result.record.languagesConfigured.sort(), ['eng_us', 'ger_de']);
  });
});
