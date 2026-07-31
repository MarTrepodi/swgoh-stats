// The swgoh-comlink game data fetch, and what happens when a localization pass produces nothing.
//
// Both of these are the paths every existing deployment runs, and both had holes an integration
// review found rather than a test: `USE_ITEMS` had no fallback although the startup warning tells
// operators to set it, and a localization pass that produced nothing recorded its version anyway.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ComlinkSource = require('../src/sources/comlinkSource');
const DataBuilder = require('../src/dataBuilder');

const GAME_VERSION = '0.40.2:A0y4VNgeTKaWaXgEbWR2Lg';
// Deliberately not the version in the fixture. If it matched, no localization update would be
// needed, updateLocalizationBundle would never run, and every assertion below would pass without
// exercising a single line of what it claims to test.
const LOCALIZATION_VERSION = 'l8TgQ2nKRb6yWvFmA0xPdw';

// Warnings are the expected output of most of these, so they are captured rather than printed.
const capturingWarnings = async (run) => {
  const warned = [];
  const saved = { warn: console.warn, log: console.log };
  console.warn = (...args) => { warned.push(args.join(' ')); };
  console.log = () => {};

  try {
    return { result: await run(), warned: warned };
  } finally {
    Object.assign(console, saved);
  }
};

// Enough raw collections for buildData to produce something, without being a fixture in its own
// right: one obtainable character at rarity 1, and the tables buildData reads unconditionally.
const RAW_COLLECTIONS = {
  equipment: [],
  relicTierDefinition: [],
  statModSet: [],
  statProgression: [{ id: 'stattable_1', stat: { stat: [{ unitStatId: 1, unscaledDecimalValue: '1' }] } }],
  table: [],
  xpTable: [],
  skill: [],
  units: [{
    baseId: 'TESTCHAR',
    obtainable: true,
    obtainableTime: '0',
    rarity: 1,
    combatType: 1,
    primaryUnitStat: 2,
    categoryId: ['role_attacker'],
    statProgressionId: 'stattable_1',
    unitTier: [],
    relicDefinition: { relicTierDefinitionId: [] },
    skillReference: []
  }]
};

// `items: false` is an swgoh-comlink old enough to predate the items parameter: it refuses the
// request outright while the ordinary one still works.
const comlink = ({ useItems, useSegments, items = true } = {}) => {
  const source = new ComlinkSource({ useItems: useItems, useSegments: useSegments });
  const calls = { withItems: 0, plain: 0, enums: 0 };

  source.clientStub = {
    getGameDataWithItems: async () => {
      calls.withItems++;
      if (!items) throw new Error('unknown parameter "items"');
      return RAW_COLLECTIONS;
    },
    getGameData: async () => {
      calls.plain++;
      return RAW_COLLECTIONS;
    },
    getEnums: async () => {
      calls.enums++;
      return { GameDataSegment: { SEGMENT_ONE: 1, LAST: 2 } };
    }
  };

  return { source, calls };
};

describe('fetching game data from swgoh-comlink', () => {
  it('uses the items parameter when asked to', async () => {
    const { source, calls } = comlink({ useItems: 'true' });

    const { result } = await capturingWarnings(() => source.getGameData(GAME_VERSION));

    assert.equal(calls.withItems, 1);
    assert.equal(calls.plain, 0);
    assert.ok(result.unitData.TESTCHAR, 'the fetched collections were not built');
  });

  // The startup warning tells every memory-constrained operator to set USE_ITEMS. Taking that
  // advice against an older comlink must not be the thing that breaks their update.
  it('falls back to the ordinary request when comlink will not serve items', async () => {
    const { source, calls } = comlink({ useItems: 'true', items: false });

    const { result, warned } = await capturingWarnings(() => source.getGameData(GAME_VERSION));

    assert.equal(calls.withItems, 1, 'items was not attempted');
    assert.equal(calls.plain, 1, 'the update failed instead of falling back');
    assert.ok(result.unitData.TESTCHAR, 'the fallback produced no game data');

    const warning = warned.find(message => /would not serve game data by items/.test(message));
    assert.ok(warning, `no warning named the cause:\n${warned.join('\n')}`);
    // The operator has to be able to act on this: what happened, and what it costs them.
    assert.match(warning, /unknown parameter "items"/);
    assert.match(warning, /memory constrained/);
  });

  // Fourteen refusals per update, every update, for a deployment that will never support it.
  it('stops asking for items once refused, and says so only once', async () => {
    const { source, calls } = comlink({ useItems: 'true', items: false });

    const { warned } = await capturingWarnings(async () => {
      await source.getGameData(GAME_VERSION);
      await source.getGameData(GAME_VERSION);
      await source.getGameData(GAME_VERSION);
    });

    assert.equal(calls.withItems, 1, 'items was attempted again after being refused');
    assert.equal(calls.plain, 3);
    assert.equal(
      warned.filter(message => /would not serve game data by items/.test(message)).length, 1,
      'the fallback was announced more than once'
    );
  });

  it('makes the ordinary request when items was never asked for', async () => {
    const { source, calls } = comlink({});

    await capturingWarnings(() => source.getGameData(GAME_VERSION));

    assert.equal(calls.withItems, 0);
    assert.equal(calls.plain, 1);
  });
});

describe('a localization pass that produced nothing', () => {
  const FIXTURE = path.join(__dirname, 'fixtures', 'statCalcData');

  // A source that reports a new localization version and then hands back nothing usable. Every
  // language failing, or every language decoding to no stat name at all -- the upstream-rename
  // case at its extreme.
  const emptySource = (entries) => ({
    name: 'comlink',
    describe: () => 'swgoh-comlink at http://comlink.invalid',
    async prepareUpdate() {},
    warnings: () => [],
    async getVersions() {
      return {
        latestGamedataVersion: GAME_VERSION,
        latestLocalizationBundleVersion: LOCALIZATION_VERSION
      };
    },
    async getGameData() { return { unitData: {} }; },
    async *getLocalization() {
      for (const language of ['eng_us', 'ger_de']) yield { language: language, entries: entries };
    }
  });

  const updateAgainst = async (source) => {
    const workingDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'swgoh-stats-empty-'));
    fs.cpSync(FIXTURE, workingDirectory, { recursive: true });

    const outcome = await capturingWarnings(async () => {
      // Inside the capture: init unpacks the bundled data and prints the stale-bundle banner, which
      // is expected here and is not what any of these assert on.
      const builder = new DataBuilder({ dataPath: workingDirectory });
      await builder.init();
      builder.gameDataSource = builder.localizationSource = source;

      try {
        await builder.updateCheck();
        return { threw: null };
      } catch (error) {
        return { threw: error };
      }
    });

    const record = JSON.parse(fs.readFileSync(path.join(workingDirectory, 'dataVersion.json'), 'utf8'));
    fs.rmSync(workingDirectory, { recursive: true, force: true });

    return { ...outcome.result, record, warned: outcome.warned };
  };

  // The quietest possible failure, and the one this guards: record the version, warn about nothing
  // -- both warnings early-return on exactly this input -- and never fetch it again, because
  // nothing else compares as changed.
  it('refuses to record a version it never actually fetched', async () => {
    const { threw, record } = await updateAgainst(emptySource({}));

    assert.ok(threw, 'an update that produced no localization was treated as a success');
    assert.match(threw.message, /produced no localization/);
    assert.match(threw.message, /statEnumMap\.json/, 'the message did not say what to look at');

    assert.notEqual(record.language, LOCALIZATION_VERSION,
      'the version was recorded, so it will never be fetched again');
  });

  it('keeps the localization already on disk rather than losing it', async () => {
    const before = JSON.parse(fs.readFileSync(path.join(FIXTURE, 'dataVersion.json'), 'utf8'));

    const { record } = await updateAgainst(emptySource({}));

    assert.equal(record.language, before.language);
    assert.deepEqual(record.languages, before.languages);
  });

  // The inverse: a pass that produced something is unaffected by any of the above.
  it('records a pass that did produce localization', async () => {
    const { threw, record } = await updateAgainst(emptySource({ 1: 'Health' }));

    assert.equal(threw, null, threw && threw.message);
    assert.equal(record.language, LOCALIZATION_VERSION);
    assert.deepEqual(record.languages, ['eng_us', 'ger_de']);
  });
});
