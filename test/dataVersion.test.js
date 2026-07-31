// Pins the rules that decide whether data on disk is out of date.
//
// The highest-risk behaviour in this file is the one an operator never asks for: an upgrade must
// not decide that everything is stale. Every deployment that upgrades into this release has a
// dataVersion.json written by an older one, carrying only the two version strings and the language
// list. If a missing field were read as a mismatch, the first poll after the upgrade would run a
// full fourteen-language update -- which is the out-of-memory event this whole effort exists to
// prevent. So the legacy record is the first thing asserted here, and it is asserted twice: once
// against the rules directly, and once by driving a real DataBuilder over a real legacy directory.

const { after, before, describe, it } = require('node:test');
const assert = require('node:assert/strict');

const fs = require('fs');
const os = require('os');
const path = require('path');

const { KINDS, needsUpdate, markUpdated, contentVersion, isContentVersion, isSameVersion } = require('../src/dataVersion');
const DataBuilder = require('../src/dataBuilder');

const FIXTURE = path.join(__dirname, 'fixtures', 'statCalcData');

// Exactly the shape every release before this one wrote: two versions, a language list, and no
// word about where any of it came from. It is also, deliberately, what the fixture's own
// dataVersion.json holds -- so refreshing the bundle moves these two version strings, and
// `node test/fixtures/generate.js` prints what to put here. See "Bundled data" in the README.
const LEGACY_RECORD = {
  game: '0.40.2:q27-gLvqThGeu53SKByhjg',
  language: 'MQ6wxT78QUKYYWSf0FMT8w',
  languages: ['eng_us', 'ger_de']
};

// Versions no source has ever published, so that "the version moved" cannot accidentally become
// "the version is the one already on disk" the next time the fixture is regenerated.
const NEW_GAME_VERSION = '0.41.0:A0y4VNgeTKaWaXgEbWR2Lg';
const NEW_LOCALIZATION_VERSION = 'aBcDeFgHiJkLmNoPqRsTuV';

const escaped = (version) => version.replace(/\./g, '\\.');

const legacy = () => JSON.parse(JSON.stringify(LEGACY_RECORD));

describe('a version record written by an older release', () => {
  it('does not need a game data update when the version upstream is unchanged', () => {
    const decision = needsUpdate(legacy(), KINDS.GAME_DATA, {
      version: LEGACY_RECORD.game,
      source: 'comlink'
    });

    assert.equal(decision.update, false);
  });

  it('does not need a localization update when the version upstream is unchanged', () => {
    const decision = needsUpdate(legacy(), KINDS.LOCALIZATION, {
      version: LEGACY_RECORD.language,
      source: 'comlink'
    });

    assert.equal(decision.update, false);
  });

  // The missing field is missing because nothing used to write it, not because the data is from
  // somewhere else. Reading it as a mismatch would update every deployment on the planet at once.
  it('does not need an update merely because it does not say which source produced it', () => {
    for (const [kind, version] of [[KINDS.GAME_DATA, LEGACY_RECORD.game], [KINDS.LOCALIZATION, LEGACY_RECORD.language]]) {
      for (const source of ['comlink', 'gamedata', 'local']) {
        const decision = needsUpdate(legacy(), kind, { version: version, source: source });

        assert.equal(decision.update, false, `${kind} wanted an update against source ${source}`);
      }
    }
  });

  it('still notices a version that really has moved on', () => {
    assert.equal(needsUpdate(legacy(), KINDS.GAME_DATA, { version: NEW_GAME_VERSION }).update, true);
    assert.equal(needsUpdate(legacy(), KINDS.LOCALIZATION, { version: NEW_LOCALIZATION_VERSION }).update, true);
  });
});

describe('game data and localization are decided independently', () => {
  it('updates only the game data when only the game version moved', () => {
    const record = legacy();

    assert.equal(needsUpdate(record, KINDS.GAME_DATA, { version: NEW_GAME_VERSION }).update, true);
    assert.equal(needsUpdate(record, KINDS.LOCALIZATION, { version: LEGACY_RECORD.language }).update, false);
  });

  it('updates only the localization when only the localization version moved', () => {
    const record = legacy();

    assert.equal(needsUpdate(record, KINDS.GAME_DATA, { version: LEGACY_RECORD.game }).update, false);
    assert.equal(needsUpdate(record, KINDS.LOCALIZATION, { version: NEW_LOCALIZATION_VERSION }).update, true);
  });

  it('says why it is skipping, naming the version it is keeping', () => {
    const decision = needsUpdate(legacy(), KINDS.LOCALIZATION, { version: LEGACY_RECORD.language });

    assert.match(decision.reason, /Localization/);
    assert.match(decision.reason, new RegExp(LEGACY_RECORD.language));
  });

  it('records an update against one kind without disturbing the other', () => {
    const record = markUpdated(legacy(), KINDS.GAME_DATA, { version: NEW_GAME_VERSION, source: 'gamedata' });

    assert.equal(record.game, NEW_GAME_VERSION);
    assert.equal(record.gameSource, 'gamedata');
    assert.equal(record.language, LEGACY_RECORD.language);
    assert.equal(record.languageSource, undefined);
  });
});

describe('a record with nothing in it', () => {
  it('needs both kinds of data', () => {
    assert.equal(needsUpdate({}, KINDS.GAME_DATA, { version: NEW_GAME_VERSION }).update, true);
    assert.equal(needsUpdate({}, KINDS.LOCALIZATION, { version: NEW_LOCALIZATION_VERSION }).update, true);
  });
});

describe('a source that cannot say what version is available', () => {
  // A source having a bad minute must cost freshness, not availability -- and above all it must not
  // look like a new version, or every poll turns into a full update.
  it('leaves the data alone rather than refetching it', () => {
    for (const version of [undefined, null, '']) {
      const decision = needsUpdate(legacy(), KINDS.GAME_DATA, { version: version });

      assert.equal(decision.update, false, `an available version of ${JSON.stringify(version)} triggered an update`);
      assert.match(decision.reason, new RegExp(LEGACY_RECORD.game));
    }
  });

  it('still fetches when there is nothing on disk to keep', () => {
    assert.equal(needsUpdate({}, KINDS.GAME_DATA, { version: undefined }).update, true);
  });
});

describe('forcing an update', () => {
  it('overrides an unchanged version', () => {
    assert.equal(needsUpdate(legacy(), KINDS.GAME_DATA, { version: LEGACY_RECORD.game, force: true }).update, true);
    assert.equal(needsUpdate(legacy(), KINDS.LOCALIZATION, { version: LEGACY_RECORD.language, force: true }).update, true);
  });
});

describe('a source that changed since the data was written', () => {
  const fromComlink = () => Object.assign(legacy(), { gameSource: 'comlink', languageSource: 'comlink' });

  // swgoh-comlink and swgoh-utils/gamedata report byte-identical game data versions, so the same
  // version from a different source is the same data. Refetching it would buy nothing and cost the
  // most expensive operation this service performs.
  it('does not update when the version is the same', () => {
    const decision = needsUpdate(fromComlink(), KINDS.GAME_DATA, { version: LEGACY_RECORD.game, source: 'gamedata' });

    assert.equal(decision.update, false);
  });

  it('says so, because otherwise nothing does', () => {
    const decision = needsUpdate(fromComlink(), KINDS.GAME_DATA, { version: LEGACY_RECORD.game, source: 'gamedata' });

    assert.match(decision.reason, /comlink/);
    assert.match(decision.reason, /gamedata/);
  });

  it('updates when the version differs, as it always would have', () => {
    const decision = needsUpdate(fromComlink(), KINDS.GAME_DATA, { version: NEW_GAME_VERSION, source: 'gamedata' });

    assert.equal(decision.update, true);
  });
});

describe('identifying data by its content', () => {
  const snapshot = () => ['eng_us.json', '{"1":"Health"}', 'gameData.json', '{"unitData":{}}'];

  it('gives an unchanged snapshot the same identity every time', () => {
    assert.equal(contentVersion(...snapshot()), contentVersion(...snapshot()));
  });

  it('gives a changed snapshot a different identity', () => {
    const changed = snapshot();
    changed[1] = '{"1":"Health","5":"Speed"}';

    assert.notEqual(contentVersion(...snapshot()), contentVersion(...changed));
  });

  it('notices a file that was added, not only one that was edited', () => {
    assert.notEqual(contentVersion(...snapshot()), contentVersion(...snapshot(), 'ger_de.json', '{"1":"Gesundheit"}'));
  });

  it('produces a version string that compares like any other', () => {
    const version = contentVersion(...snapshot());

    assert.equal(isContentVersion(version), true);
    assert.equal(isSameVersion(version, contentVersion(...snapshot())), true);
    assert.equal(needsUpdate({ game: version }, KINDS.GAME_DATA, { version: version }).update, false);
    assert.equal(needsUpdate({ game: version }, KINDS.GAME_DATA, { version: contentVersion('something else') }).update, true);
  });

  it('is not mistaken for a version the game published', () => {
    assert.equal(isContentVersion(LEGACY_RECORD.game), false);
  });
});

// The rules above are pure functions; this drives the whole thing. A real DataBuilder, a real data
// directory holding a real record written in the old shape, and the versions upstream unchanged --
// which is what the first poll after an upgrade looks like.
describe('a real update check over a directory written by an older release', () => {
  let workingDirectory;
  let builder;
  let logged;
  let restoreConsole;

  before(async () => {
    workingDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'swgoh-stats-legacy-'));
    fs.cpSync(FIXTURE, workingDirectory, { recursive: true });

    // The fixture's own dataVersion.json is in the legacy shape, which is the point of using it --
    // asserted here so that a later change to the fixture cannot quietly retire this test.
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(workingDirectory, 'dataVersion.json'), 'utf8')), LEGACY_RECORD);

    logged = [];
    const saved = { log: console.log, debug: console.debug, warn: console.warn };
    console.log = (...args) => { logged.push(args.join(' ')); };
    console.debug = () => {};
    // This deployment has set neither USE_ITEMS nor USE_SEGMENTS, so startup warns about its
    // memory configuration. That warning is pinned in guardrails.test.js; here it is noise.
    console.warn = () => {};
    restoreConsole = () => Object.assign(console, saved);

    builder = new DataBuilder({ dataPath: workingDirectory });
    await builder.init();
  });

  after(() => {
    if (restoreConsole) restoreConsole();
    if (workingDirectory) fs.rmSync(workingDirectory, { recursive: true, force: true });
  });

  it('reports that nothing was updated', async () => {
    const updated = await builder.updateCheck(LEGACY_RECORD.game, LEGACY_RECORD.language);

    assert.equal(updated, false);
  });

  it('leaves every file on disk exactly as it found it', () => {
    const contents = {};
    for (const entry of fs.readdirSync(workingDirectory).sort()) {
      contents[entry] = fs.readFileSync(path.join(workingDirectory, entry), 'utf8');
    }

    assert.deepEqual(Object.keys(contents).sort(), fs.readdirSync(FIXTURE).sort());
    for (const [entry, body] of Object.entries(contents)) {
      assert.equal(body, fs.readFileSync(path.join(FIXTURE, entry), 'utf8'), `${entry} was rewritten`);
    }
  });

  // An operator watching the log has to be able to tell a pass that was skipped from one that
  // silently repeated itself.
  it('says in the log that each pass was skipped, and why', () => {
    assert.ok(logged.some(line => new RegExp(`No game data update needed.*${escaped(LEGACY_RECORD.game)}`).test(line)), logged.join('\n'));
    assert.ok(logged.some(line => new RegExp(`No localization update needed.*${escaped(LEGACY_RECORD.language)}`).test(line)), logged.join('\n'));
  });
});

// The rules above pin the decision. This pins what the decision actually causes, which is the point
// of taking it: a game version bump that leaves localization where it was must fetch no
// localization at all. That is the single largest memory saving in this effort, and a decision that
// is taken correctly and then ignored costs exactly as much as one taken wrongly -- so it is
// asserted against a real DataBuilder, over a real data directory, by counting what the source was
// actually asked for and which files came out different.
describe('an update where only one of the two versions moved', () => {
  // The sources are plain instance fields on DataBuilder, so a test stands its own in their place
  // after construction. Nothing in production code knows a test exists.
  const stubSource = (gameVersion, localizationVersion) => ({
    name: 'comlink',
    calls: { getVersions: 0, prepareUpdate: 0, getGameData: 0, getLocalization: 0 },
    describe() { return 'a stub'; },
    async getVersions() {
      this.calls.getVersions++;
      return { latestGamedataVersion: gameVersion, latestLocalizationBundleVersion: localizationVersion };
    },
    async prepareUpdate() { this.calls.prepareUpdate++; },
    async getGameData() {
      this.calls.getGameData++;
      return { unitData: { UPDATEDUNIT: {} } };
    },
    async *getLocalization() {
      this.calls.getLocalization++;
      for (const language of LEGACY_RECORD.languages) yield { language: language, entries: { 1: 'Health' } };
    }
  });

  // Runs one update to completion against a throwaway copy of the fixture and reports everything an
  // assertion below might want to know about it.
  const update = async (gameVersion, localizationVersion) => {
    const workingDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'swgoh-stats-partial-'));
    const logged = [];
    const saved = { log: console.log, debug: console.debug, warn: console.warn };

    try {
      fs.cpSync(FIXTURE, workingDirectory, { recursive: true });

      console.log = (...args) => { logged.push(args.join(' ')); };
      console.debug = () => {};
      console.warn = () => {};

      const builder = new DataBuilder({ dataPath: workingDirectory });
      await builder.init();

      const source = stubSource(gameVersion, localizationVersion);
      builder.gameDataSource = source;
      builder.localizationSource = source;

      // No arguments, so the versions come from the source: the whole chain from what upstream says
      // to what work got done.
      const updated = await builder.updateCheck();

      const differs = (entry) => {
        const fixtureFile = path.join(FIXTURE, entry);
        if (!fs.existsSync(fixtureFile)) return true;

        return fs.readFileSync(path.join(workingDirectory, entry), 'utf8') !== fs.readFileSync(fixtureFile, 'utf8');
      };

      return {
        updated: updated,
        calls: source.calls,
        logged: logged,
        rewritten: fs.readdirSync(workingDirectory).sort().filter(differs),
        record: JSON.parse(fs.readFileSync(path.join(workingDirectory, 'dataVersion.json'), 'utf8'))
      };
    } finally {
      Object.assign(console, saved);
      fs.rmSync(workingDirectory, { recursive: true, force: true });
    }
  };

  describe('when it is the game data version', () => {
    it('asks for the game data and never asks for localization at all', async () => {
      const { updated, calls } = await update(NEW_GAME_VERSION, LEGACY_RECORD.language);

      assert.equal(updated, true);
      assert.equal(calls.getGameData, 1);
      assert.equal(calls.getLocalization, 0);
    });

    it('rewrites the game data and the record, and leaves every language file alone', async () => {
      const { rewritten } = await update(NEW_GAME_VERSION, LEGACY_RECORD.language);

      assert.deepEqual(rewritten, ['dataVersion.json', 'gameData.json']);
    });

    it('records the new game version without disturbing what it knows about localization', async () => {
      const { record } = await update(NEW_GAME_VERSION, LEGACY_RECORD.language);

      assert.equal(record.game, NEW_GAME_VERSION);
      assert.equal(record.gameSource, 'comlink');
      assert.equal(record.language, LEGACY_RECORD.language);
      assert.equal(record.languageSource, undefined);
      assert.deepEqual(record.languages, LEGACY_RECORD.languages);
    });

    // Half the work is only visibly half the work if the log says which half was skipped.
    it('says in the log that the localization pass was skipped, and at what version', async () => {
      const { logged } = await update(NEW_GAME_VERSION, LEGACY_RECORD.language);

      assert.ok(logged.some(line => new RegExp(`No localization update needed.*${escaped(LEGACY_RECORD.language)}`).test(line)), logged.join('\n'));
    });
  });

  describe('when it is the localization version', () => {
    it('asks for localization and never asks for the game data', async () => {
      const { updated, calls } = await update(LEGACY_RECORD.game, NEW_LOCALIZATION_VERSION);

      assert.equal(updated, true);
      assert.equal(calls.getGameData, 0);
      assert.equal(calls.getLocalization, 1);
    });

    it('leaves the game data on disk exactly as it was', async () => {
      const { rewritten } = await update(LEGACY_RECORD.game, NEW_LOCALIZATION_VERSION);

      assert.ok(!rewritten.includes('gameData.json'), `rewritten: ${rewritten.join(', ')}`);
    });

    it('records the new localization version and rebuilds the language list', async () => {
      const { record } = await update(LEGACY_RECORD.game, NEW_LOCALIZATION_VERSION);

      assert.equal(record.language, NEW_LOCALIZATION_VERSION);
      assert.equal(record.languageSource, 'comlink');
      assert.equal(record.game, LEGACY_RECORD.game);
      assert.deepEqual(record.languages, LEGACY_RECORD.languages);
    });

    it('says in the log that the game data pass was skipped, and at what version', async () => {
      const { logged } = await update(LEGACY_RECORD.game, NEW_LOCALIZATION_VERSION);

      assert.ok(logged.some(line => new RegExp(`No game data update needed.*${escaped(LEGACY_RECORD.game)}`).test(line)), logged.join('\n'));
    });
  });

  // A source is required to report a version for the kind it supplies, deriving one from its own
  // content if its upstream publishes none. One that reports nothing is kept and never refreshed
  // again, and the poller has no reason to mention it a second time -- so the one mention has to
  // happen.
  describe('when the source reported no version at all', () => {
    it('keeps what is on disk and says out loud that it will never refresh it', async () => {
      const { updated, calls, rewritten } = await update(undefined, LEGACY_RECORD.language);

      assert.equal(updated, false);
      assert.equal(calls.getGameData, 0);
      assert.deepEqual(rewritten, []);
    });

    it('warns once rather than once per poll', async () => {
      const warned = [];
      const saved = { log: console.log, warn: console.warn };
      const workingDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'swgoh-stats-unversioned-'));

      try {
        fs.cpSync(FIXTURE, workingDirectory, { recursive: true });
        console.log = () => {};
        console.warn = (...args) => { warned.push(args.join(' ')); };

        const builder = new DataBuilder({ dataPath: workingDirectory });
        builder.gameDataSource = builder.localizationSource = stubSource(undefined, LEGACY_RECORD.language);

        await builder._availableVersions();
        await builder._availableVersions();
      } finally {
        Object.assign(console, saved);
        fs.rmSync(workingDirectory, { recursive: true, force: true });
      }

      assert.equal(warned.length, 1, warned.join('\n'));
      assert.match(warned[0], /game data source/);
    });
  });
});
