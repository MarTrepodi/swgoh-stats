// Pins the three warnings an operator gets at startup.
//
// A warning is the one piece of behaviour that fails silently: it stops firing and nothing goes
// red, nobody notices, and the next person to find out is an operator whose container is being
// OOM-killed in a loop. So each of the three is asserted twice over -- once that it fires, with the
// specific text that makes it actionable, and once that it does *not* fire on a configuration that
// does not deserve it. The second half matters as much as the first: a warning that appears on a
// correct deployment trains operators to ignore every warning, including the one that mattered.
//
// Everything here drives a real DataBuilder through a real `init()` over a real data directory.
// Nothing reaches the network -- `init()` reads from disk or unpacks the bundled zip, and the
// source is never asked for anything.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const fs = require('fs');
const os = require('os');
const path = require('path');

const DataBuilder = require('../src/dataBuilder');
const DataSource = require('../src/sources/dataSource');
const { BUNDLED_SOURCE } = require('../src/dataVersion');

const FIXTURE = path.join(__dirname, 'fixtures', 'statCalcData');

// The version baked into src/statCalcData.zip. Asserted against rather than read back out of the
// zip, so that refreshing the bundle has to come past this test rather than through it -- the point
// of the warning below is that it names a version an operator can compare against the game, and a
// test that reads the version out of the same zip could not tell whether it still did.
// `npm run bundle:refresh` prints the new versions; see "Bundled data" in the README.
const BUNDLED_GAME_VERSION = '0.40.2:q27-gLvqThGeu53SKByhjg';
const BUNDLED_LANGUAGE_COUNT = 14;

const escaped = (version) => version.replace(/\./g, '\\.');

const inTemporaryDirectory = async (body) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'swgoh-stats-guardrails-'));

  try {
    return await body(directory);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
};

// A directory holding data this service already had, so that `init()` reads it rather than falling
// back to the bundle. This is what a running deployment looks like.
const withExistingData = (directory) => fs.cpSync(FIXTURE, directory, { recursive: true });

// Boots a DataBuilder over `directory` exactly as the service does, and collects everything it
// warned about on the way.
const startup = async (directory, { options = {}, configure } = {}) => {
  const warned = [];
  const saved = { log: console.log, debug: console.debug, warn: console.warn };

  try {
    console.log = () => {};
    console.debug = () => {};
    console.warn = (...args) => { warned.push(args.join(' ')); };

    const builder = new DataBuilder(Object.assign({ dataPath: directory }, options));
    if (configure) configure(builder);
    await builder.init();

    return {
      builder: builder,
      warned: warned,
      warnings: warned.join('\n'),
      record: JSON.parse(fs.readFileSync(path.join(directory, 'dataVersion.json'), 'utf8'))
    };
  } finally {
    Object.assign(console, saved);
  }
};

// A source that is not comlink, standing in for the gamedata and local sources. The base class is
// the whole implementation: it describes itself and has nothing to warn about, which is all these
// tests ask of it.
const somewhereElse = () => new DataSource('gamedata');

describe('the memory warning', () => {
  // The default comlink fetch path is the configuration that gets containers killed. It stays the
  // default -- changing it would change what an existing deployment does -- so this warning is the
  // only thing between that default and an outage during the next game update.
  it('fires on a comlink deployment that has set neither USE_ITEMS nor USE_SEGMENTS', async () => {
    await inTemporaryDirectory(async (directory) => {
      withExistingData(directory);
      const { warnings } = await startup(directory);

      assert.match(warnings, /USE_ITEMS/);
    });
  });

  // "You may run out of memory" is ignorable. The measured numbers are what make an operator act,
  // so losing them is as bad as losing the warning.
  it('names what happens, at what limit, and what setting fixes it', async () => {
    await inTemporaryDirectory(async (directory) => {
      withExistingData(directory);
      const { warnings } = await startup(directory);

      assert.match(warnings, /512MB/);
      assert.match(warnings, /313MB/);
      assert.match(warnings, /USE_ITEMS=true/);
      assert.match(warnings, /killed/i);
    });
  });

  it('names the comlink it is talking about', async () => {
    await inTemporaryDirectory(async (directory) => {
      withExistingData(directory);
      const { warnings } = await startup(directory, { options: { url: 'http://comlink.example:3000' } });

      assert.match(warnings, /swgoh-comlink at http:\/\/comlink\.example:3000/);
    });
  });

  it('says nothing once USE_ITEMS is set', async () => {
    await inTemporaryDirectory(async (directory) => {
      withExistingData(directory);
      const { warned } = await startup(directory, { options: { useItems: 'true' } });

      assert.deepEqual(warned, []);
    });
  });

  it('says nothing once USE_SEGMENTS is set', async () => {
    await inTemporaryDirectory(async (directory) => {
      withExistingData(directory);
      const { warned } = await startup(directory, { options: { useSegments: 'true' } });

      assert.deepEqual(warned, []);
    });
  });

  // USE_ITEMS changes how game data is fetched and nothing else. An operator taking game data from
  // somewhere else entirely and only localization from comlink cannot be helped by setting it, so
  // telling them to is noise.
  it('says nothing when comlink is supplying only localization', async () => {
    await inTemporaryDirectory(async (directory) => {
      withExistingData(directory);
      const { warned } = await startup(directory, {
        configure: (builder) => { builder.gameDataSource = somewhereElse(); }
      });

      assert.deepEqual(warned, []);
    });
  });
});

describe('the unzip warning', () => {
  it('fires when USE_UNZIP is set', async () => {
    await inTemporaryDirectory(async (directory) => {
      withExistingData(directory);
      const { warnings } = await startup(directory, { options: { useItems: 'true', useUnzip: 'true' } });

      assert.match(warnings, /USE_UNZIP/);
      assert.match(warnings, /memory/i);
    });
  });

  it('says nothing when it is left at its default', async () => {
    await inTemporaryDirectory(async (directory) => {
      withExistingData(directory);
      const { warned } = await startup(directory, { options: { useItems: 'true' } });

      assert.deepEqual(warned, []);
    });
  });

  // USE_UNZIP only affects the localization fetch, so a comlink that is not being asked for
  // localization is not costing anybody anything by having it set.
  it('says nothing when comlink is supplying only game data', async () => {
    await inTemporaryDirectory(async (directory) => {
      withExistingData(directory);
      const { warned } = await startup(directory, {
        options: { useItems: 'true', useUnzip: 'true' },
        configure: (builder) => { builder.localizationSource = somewhereElse(); }
      });

      assert.deepEqual(warned, []);
    });
  });
});

describe('the bundled data warning', () => {
  // An empty data directory is a cold start: nothing to read, so the zip inside the image is
  // unpacked and served. That is a supported thing to do and a temporary thing to be doing.
  const coldStart = (directory, options = {}) => startup(directory, {
    options: Object.assign({ useItems: 'true' }, options)
  });

  it('fires when the service falls back to the data inside the image', async () => {
    await inTemporaryDirectory(async (directory) => {
      const { warnings } = await coldStart(directory);

      assert.match(warnings, /bundled into this image/);
    });
  });

  it('names the bundled version, so an operator can compare it against the game', async () => {
    await inTemporaryDirectory(async (directory) => {
      const { warnings } = await coldStart(directory);

      assert.match(warnings, new RegExp(escaped(BUNDLED_GAME_VERSION)));
    });
  });

  it('names the languages it can serve from the bundle', async () => {
    await inTemporaryDirectory(async (directory) => {
      const { warnings, record } = await coldStart(directory);

      assert.equal(record.languages.length, BUNDLED_LANGUAGE_COUNT);
      for (const language of record.languages) assert.match(warnings, new RegExp(language));
    });
  });

  it('says why the configured source was not used, and names it', async () => {
    await inTemporaryDirectory(async (directory) => {
      const { warnings } = await coldStart(directory, { url: 'http://comlink.example:3000' });

      assert.match(warnings, new RegExp(directory));
      assert.match(warnings, /ENOENT|no such file/i);
      assert.match(warnings, /swgoh-comlink at http:\/\/comlink\.example:3000/);
    });
  });

  // The warning has to survive a restart. A deployment whose source has never once been reachable
  // restarts into bundled data forever, and that is precisely the deployment that needs telling.
  it('records in dataVersion.json that the data came from the bundle', async () => {
    await inTemporaryDirectory(async (directory) => {
      const { record } = await coldStart(directory);

      assert.equal(record.gameSource, BUNDLED_SOURCE);
      assert.equal(record.languageSource, BUNDLED_SOURCE);
      assert.equal(record.game, BUNDLED_GAME_VERSION);
    });
  });

  it('fires again on the next restart, when nothing has replaced the bundled data', async () => {
    await inTemporaryDirectory(async (directory) => {
      await coldStart(directory);
      const { warnings } = await coldStart(directory);

      assert.match(warnings, /bundled into this image/);
      assert.match(warnings, new RegExp(escaped(BUNDLED_GAME_VERSION)));
      // No read error this time -- the data was there, it is just still the bundle.
      assert.match(warnings, /no update has replaced it since/);
    });
  });

  // The fixture is data this service produced, which is the ordinary case: data on disk that came
  // from a source rather than from the image.
  it('says nothing when the data on disk did not come from the bundle', async () => {
    await inTemporaryDirectory(async (directory) => {
      withExistingData(directory);
      const { warned } = await startup(directory, { options: { useItems: 'true' } });

      assert.deepEqual(warned, []);
    });
  });

  // Drives a real `updateCheck()` against a source reporting whatever versions the test asks for,
  // which is the only thing that can retire the bundled stamp.
  const checkForUpdatesAgainst = async (builder, versions) => {
    const saved = { log: console.log, debug: console.debug, warn: console.warn };

    try {
      console.log = console.debug = console.warn = () => {};

      builder.gameDataSource = builder.localizationSource = Object.assign(new DataSource('comlink'), {
        async getVersions() { return versions; },
        async getGameData() { return { unitData: {} }; }
      });

      return await builder.updateCheck();
    } finally {
      Object.assign(console, saved);
    }
  };

  // The warning has to stop on its own once the thing it warns about is over, or it becomes
  // scenery. An update replaces the bundled record kind by kind, and the warning follows.
  it('stops naming a kind of data once a real update has replaced it', async () => {
    await inTemporaryDirectory(async (directory) => {
      const { builder } = await coldStart(directory);

      // A new game version, and a localization version the source cannot report -- so localization
      // is left exactly as the bundle had it, unreplaced and unvouched for.
      assert.equal(await checkForUpdatesAgainst(builder, {
        latestGamedataVersion: '0.41.0:A0y4VNgeTKaWaXgEbWR2Lg',
        latestLocalizationBundleVersion: undefined
      }), true);

      const { warnings, record } = await coldStart(directory);

      assert.equal(record.gameSource, 'comlink');
      assert.equal(record.languageSource, BUNDLED_SOURCE);
      assert.match(warnings, /localization/);
      assert.doesNotMatch(warnings, new RegExp(`game data +${escaped(BUNDLED_GAME_VERSION)}`));
    });
  });

  // The case that made this warning a liability rather than a guardrail. Ticket 12 refreshes the
  // bundle to the current game version, so every deployment cold-starting before the next version
  // bump finds the bundle already current -- no update runs, nothing calls `markUpdated`, and the
  // banner would assert on every restart that no update has replaced the data and that stats
  // computed from it are wrong, about a deployment that has just been told it is current.
  // Localization makes this worse rather than better: its version moves far less often than the
  // game's, so that half can sit at the bundled version for months.
  it('stops warning once the source reports the bundled data is already current', async () => {
    await inTemporaryDirectory(async (directory) => {
      const { builder, record: cold } = await coldStart(directory);

      assert.equal(cold.gameSource, BUNDLED_SOURCE);

      assert.equal(await checkForUpdatesAgainst(builder, {
        latestGamedataVersion: cold.game,
        latestLocalizationBundleVersion: cold.language
      }), false);

      const { warned, record } = await coldStart(directory);

      // The data is untouched -- it was already the right data. Only the record's account of where
      // it came from has been corrected.
      assert.equal(record.game, BUNDLED_GAME_VERSION);
      assert.equal(record.languages.length, BUNDLED_LANGUAGE_COUNT);
      assert.equal(record.gameSource, 'comlink');
      assert.equal(record.languageSource, 'comlink');
      assert.deepEqual(warned, []);
    });
  });
});

// The whole point of the three above. An operator who has done the right thing hears nothing, so
// that when they do hear something it means something.
describe('a well-configured deployment', () => {
  it('starts up without a single warning', async () => {
    await inTemporaryDirectory(async (directory) => {
      withExistingData(directory);
      const { warned } = await startup(directory, { options: { useItems: 'true' } });

      assert.deepEqual(warned, []);
    });
  });
});
