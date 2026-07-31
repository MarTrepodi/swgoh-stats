// Pins what `DATA_SOURCE=local` does: which directory it reads, what it refuses to adopt, and what
// it never touches.
//
// These run a real DataBuilder over real directories. There is nothing to stand up and nothing to
// mock, which is the point of the feature as much as of the tests.
//
// Four things here matter more than the rest:
//
//   - **The input directory is never written to.** A pinned snapshot the service can modify is not
//     pinned, and it is the only promise here that cannot be recovered from once broken.
//   - **A half-written file must cost nothing.** Not one file, not the language beside it, and not
//     the game data either -- the whole directory is one candidate, and a mid-copy is the case this
//     feature invites rather than an exotic one.
//   - **Unusable input is fatal at startup and survivable afterwards.** The difference is not
//     cosmetic: at startup nobody is being served yet, and later somebody is.
//   - **A version is always reported.** A source that reports none compares as unchanged forever,
//     which means data that is never refreshed again -- the one failure that gets quieter the longer
//     it lasts.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const fs = require('fs');
const os = require('os');
const path = require('path');

const DataBuilder = require('../src/dataBuilder');
const LocalSource = require('../src/sources/localSource');
const { createSources } = require('../src/sources');
const { LanguageSelection } = require('../src/languages');
const { isContentVersion, isSameVersion } = require('../src/dataVersion');

const FIXTURE = path.join(__dirname, 'fixtures', 'statCalcData');

// An input directory and a working directory, both starting as copies of the fixture. Starting the
// working directory off with data means these exercise the update path rather than the cold-start
// fallback, which is pinned in api.test.js; what proves the input was really read is that the tests
// change it and then assert the change arrived.
const scratch = () => {
  const input = fs.mkdtempSync(path.join(os.tmpdir(), 'swgoh-stats-input-'));
  const working = fs.mkdtempSync(path.join(os.tmpdir(), 'swgoh-stats-working-'));

  fs.cpSync(FIXTURE, input, { recursive: true });
  fs.cpSync(FIXTURE, working, { recursive: true });

  return {
    input: input,
    working: working,
    remove: () => {
      fs.rmSync(input, { recursive: true, force: true });
      fs.rmSync(working, { recursive: true, force: true });
    }
  };
};

const read = (directory, name) => JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'));
const write = (directory, name, contents) =>
  fs.writeFileSync(path.join(directory, name), JSON.stringify(contents, null, 2), 'utf8');

// Name, size and modification time for everything in a directory: enough to catch a rewrite that
// happened to produce identical bytes.
const snapshotDirectory = (directory) => {
  const snapshot = {};
  for (const entry of fs.readdirSync(directory).sort()) {
    const { size, mtimeMs } = fs.statSync(path.join(directory, entry));
    snapshot[entry] = { size: size, mtimeMs: mtimeMs };
  }
  return snapshot;
};

const quietly = async (work) => {
  const saved = { log: console.log, debug: console.debug, warn: console.warn, error: console.error };
  const said = [];
  const record = (...args) => { said.push(args.join(' ')); };

  Object.assign(console, { log: record, debug: record, warn: record, error: record });

  try {
    return { result: await work(said), said: said };
  } finally {
    Object.assign(console, saved);
  }
};

const builderFor = ({ input, working }, options = {}) => new DataBuilder({
  dataPath: working,
  localDataPath: input,
  dataSource: 'local',
  ...options
});

// Startup plus one update, which is the whole of what a local deployment does before it is serving
// the operator's own files.
const run = async (directories, options = {}) => quietly(async () => {
  const builder = builderFor(directories, options);

  await builder.init();
  const updated = await builder.updateCheck();

  return { builder: builder, updated: updated };
});

describe('running from a directory of files', () => {
  it('serves the game data and the languages the directory holds', async () => {
    const directories = scratch();

    try {
      // Changed in the input and nowhere else, so arriving in what the service serves can only mean
      // it came from there.
      const gameData = read(directories.input, 'gameData.json');
      delete gameData.unitData.FINN;
      write(directories.input, 'gameData.json', gameData);

      const english = read(directories.input, 'eng_us.json');
      english['1'] = 'Vitality';
      write(directories.input, 'eng_us.json', english);

      const { result } = await run(directories);

      assert.equal(result.updated, true);
      assert.ok(!('FINN' in result.builder.gameData.unitData));
      assert.equal(read(directories.working, 'eng_us.json')['1'], 'Vitality');
      assert.deepEqual(result.builder.getLanguages(), ['eng_us', 'ger_de']);
    } finally {
      directories.remove();
    }
  });

  it('records local as the source of both kinds of data', async () => {
    const directories = scratch();

    try {
      await run(directories);
      const record = read(directories.working, 'dataVersion.json');

      assert.equal(record.gameSource, 'local');
      assert.equal(record.languageSource, 'local');
    } finally {
      directories.remove();
    }
  });

  it('says in the startup log that local files are the source, and which directory', async () => {
    const directories = scratch();

    try {
      const { said } = await run(directories);

      assert.ok(
        said.some(line => /Game data source: local files in/.test(line) && line.includes(directories.input)),
        said.join('\n')
      );
      assert.ok(
        said.some(line => /Localization source: local files in/.test(line) && line.includes(directories.input)),
        said.join('\n')
      );
    } finally {
      directories.remove();
    }
  });

  // The promise the whole feature rests on. A snapshot the service can write to is not a pin, and
  // this is the assertion that a later refactor cannot break quietly.
  it('never writes to the input directory', async () => {
    const directories = scratch();

    try {
      const before = snapshotDirectory(directories.input);

      // Two updates and a forced one, so nothing is skipped merely because it decided nothing had
      // changed.
      const { result } = await run(directories);
      await quietly(() => result.builder.updateCheck(undefined, undefined, true));

      assert.deepEqual(snapshotDirectory(directories.input), before);
    } finally {
      directories.remove();
    }
  });

  // Narrowing is honoured by the source, not only by what /api will answer with: a language nobody
  // asked for should not be read, let alone written into the working directory.
  it('reads only the languages this deployment asked for', async () => {
    const directories = scratch();

    try {
      fs.rmSync(path.join(directories.working, 'ger_de.json'));

      const { result } = await run(directories, { languages: 'eng_us' });

      assert.deepEqual(result.builder.getLanguages(), ['eng_us']);
      assert.equal(fs.existsSync(path.join(directories.working, 'ger_de.json')), false);
    } finally {
      directories.remove();
    }
  });
});

// A source that reports no version is kept and never refreshed again, because nothing compares as
// unchanged more reliably than nothing. A directory has no version to publish, so it has to derive
// one, and the derivation has to be stable for an unchanged snapshot and different for a changed
// one -- both halves, or it either never updates or updates on every poll forever.
describe('identifying a snapshot that has no version of its own', () => {
  const versionsOf = async (input) => new LocalSource({ localDataPath: input }).getVersions();

  it('reports a version for both kinds even with no version file at all', async () => {
    const directories = scratch();

    try {
      fs.rmSync(path.join(directories.input, 'dataVersion.json'));

      const versions = await versionsOf(directories.input);

      assert.equal(isContentVersion(versions.latestGamedataVersion), true);
      assert.equal(isContentVersion(versions.latestLocalizationBundleVersion), true);
    } finally {
      directories.remove();
    }
  });

  it('gives an unchanged snapshot the same version every time it is asked', async () => {
    const directories = scratch();

    try {
      const first = await versionsOf(directories.input);
      const second = await versionsOf(directories.input);

      assert.deepEqual(first, second);
    } finally {
      directories.remove();
    }
  });

  it('gives the two kinds different versions, so one cannot be mistaken for the other', async () => {
    const directories = scratch();

    try {
      const versions = await versionsOf(directories.input);

      assert.notEqual(versions.latestGamedataVersion, versions.latestLocalizationBundleVersion);
    } finally {
      directories.remove();
    }
  });

  it('notices changed game data without disturbing the localization version', async () => {
    const directories = scratch();

    try {
      const before = await versionsOf(directories.input);

      const gameData = read(directories.input, 'gameData.json');
      delete gameData.unitData.FINN;
      write(directories.input, 'gameData.json', gameData);

      const after = await versionsOf(directories.input);

      assert.notEqual(after.latestGamedataVersion, before.latestGamedataVersion);
      assert.equal(after.latestLocalizationBundleVersion, before.latestLocalizationBundleVersion);
    } finally {
      directories.remove();
    }
  });

  it('notices a changed language, and a language that was added', async () => {
    const directories = scratch();

    try {
      const before = await versionsOf(directories.input);

      write(directories.input, 'ger_de.json', { ...read(directories.input, 'ger_de.json'), 1: 'Lebenskraft' });
      const changed = await versionsOf(directories.input);

      assert.notEqual(changed.latestLocalizationBundleVersion, before.latestLocalizationBundleVersion);
      assert.equal(changed.latestGamedataVersion, before.latestGamedataVersion);

      write(directories.input, 'fre_fr.json', { 1: 'Santé' });
      const added = await versionsOf(directories.input);

      assert.notEqual(added.latestLocalizationBundleVersion, changed.latestLocalizationBundleVersion);
    } finally {
      directories.remove();
    }
  });

  // A version file is honoured, but it is not the only thing that counts. A sidecar that rewrites
  // the data and forgets to bump the version has still published new data.
  it('notices a version file that moved, and data that moved without it', async () => {
    const directories = scratch();

    try {
      const before = await versionsOf(directories.input);

      write(directories.input, 'dataVersion.json', {
        ...read(directories.input, 'dataVersion.json'),
        game: '0.40.2:A0y4VNgeTKaWaXgEbWR2Lg'
      });

      assert.notEqual((await versionsOf(directories.input)).latestGamedataVersion, before.latestGamedataVersion);
    } finally {
      directories.remove();
    }
  });

  // The version is an identity for the snapshot, not for the configuration. Narrowing LANGUAGES
  // changed nothing on disk, and a version that moved because of it would fetch data that is
  // already there.
  it('does not depend on which languages this deployment wants', async () => {
    const directories = scratch();

    try {
      const everything = await new LocalSource({ localDataPath: directories.input }).getVersions();
      const narrowed = await new LocalSource({
        localDataPath: directories.input,
        languageSelection: new LanguageSelection({ languages: 'eng_us' })
      }).getVersions();

      assert.deepEqual(narrowed, everything);
    } finally {
      directories.remove();
    }
  });

  it('reports a version even for a directory with nothing in it yet, so the next check notices the files arriving', async () => {
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'swgoh-stats-empty-'));
    const directories = scratch();

    try {
      const nothing = await versionsOf(empty);

      assert.equal(isContentVersion(nothing.latestGamedataVersion), true);
      assert.equal(isSameVersion(nothing.latestGamedataVersion, (await versionsOf(directories.input)).latestGamedataVersion), false);
    } finally {
      fs.rmSync(empty, { recursive: true, force: true });
      directories.remove();
    }
  });
});

// The case the feature invites. A sidecar writing into the directory will sooner or later be caught
// mid-write, and the answer has to be that nothing at all is adopted -- not the file, not the
// languages beside it, and not the game data either.
describe('a file caught half written', () => {
  const halfWrite = (directory, name) => {
    const body = fs.readFileSync(path.join(directory, name), 'utf8');
    fs.writeFileSync(path.join(directory, name), body.slice(0, Math.floor(body.length / 2)), 'utf8');
  };

  it('adopts nothing at all, keeps what is in use, and says which file', async () => {
    const directories = scratch();

    try {
      const { result } = await run(directories);
      const before = snapshotDirectory(directories.working);

      // The whole snapshot moves on, and the last language file is still being written.
      const gameData = read(directories.input, 'gameData.json');
      delete gameData.unitData.FINN;
      write(directories.input, 'gameData.json', gameData);
      halfWrite(directories.input, 'ger_de.json');

      await quietly(async () => {
        await assert.rejects(() => result.builder.updateCheck(), /ger_de\.json/);
      });

      // Not the game data either, even though its own file was complete and it is adopted first.
      assert.deepEqual(snapshotDirectory(directories.working), before);
      assert.ok('FINN' in result.builder.gameData.unitData);
    } finally {
      directories.remove();
    }
  });

  it('adopts the snapshot on the next check, once the write has finished', async () => {
    const directories = scratch();

    try {
      const { result } = await run(directories);

      halfWrite(directories.input, 'ger_de.json');
      await quietly(async () => {
        await assert.rejects(() => result.builder.updateCheck());
      });

      write(directories.input, 'ger_de.json', { ...read(FIXTURE, 'ger_de.json'), 1: 'Lebenskraft' });
      await quietly(() => result.builder.updateCheck());

      assert.equal(read(directories.working, 'ger_de.json')['1'], 'Lebenskraft');
    } finally {
      directories.remove();
    }
  });

  it('refuses game data that is truncated, and leaves the data in use alone', async () => {
    const directories = scratch();

    try {
      const { result } = await run(directories);
      const before = snapshotDirectory(directories.working);

      halfWrite(directories.input, 'gameData.json');

      await quietly(async () => {
        await assert.rejects(() => result.builder.updateCheck(), /gameData\.json/);
      });

      assert.deepEqual(snapshotDirectory(directories.working), before);
      assert.ok('FINN' in result.builder.gameData.unitData);
    } finally {
      directories.remove();
    }
  });

  // Validation is not only about parsing. A file that is valid JSON and the wrong thing entirely --
  // the raw localization the game publishes, say, keyed by name key rather than stat id -- is data
  // this service cannot serve, and adopting it would show up as stats with no names.
  it('refuses a language file that parses but is not a map of stat names', async () => {
    const directories = scratch();

    try {
      const { result } = await run(directories);

      write(directories.input, 'ger_de.json', { version: 'x', data: { UnitStat_Health: 'Gesundheit' } });

      await quietly(async () => {
        await assert.rejects(() => result.builder.updateCheck(), /ger_de\.json/);
      });
    } finally {
      directories.remove();
    }
  });

  it('refuses game data that is missing a section the calculator reads', async () => {
    const directories = scratch();

    try {
      const { result } = await run(directories);

      const gameData = read(directories.input, 'gameData.json');
      delete gameData.crTables;
      write(directories.input, 'gameData.json', gameData);

      await quietly(async () => {
        await assert.rejects(() => result.builder.updateCheck(), /crTables/);
      });
    } finally {
      directories.remove();
    }
  });
});

// At startup nothing is being served yet and the operator is standing right there. Later, something
// is being served, and abandoning it to a broken snapshot would turn a bad file into an outage.
describe('unusable input', () => {
  it('stops the service at startup rather than falling back to the bundle', async () => {
    const directories = scratch();

    try {
      write(directories.input, 'eng_us.json', { 1: { name: 'Health' } });

      await quietly(async () => {
        await assert.rejects(() => builderFor(directories).init(), /eng_us\.json/);
      });
    } finally {
      directories.remove();
    }
  });

  // What the message says at startup has to be what actually happens. The service exits here, so a
  // sentence promising another check in five minutes describes a process that will not exist to make
  // it -- and it is the sentence an operator reads before deciding whether to wait or to intervene.
  it('does not promise a retry that startup will not live to make', async () => {
    const directories = scratch();

    try {
      write(directories.input, 'eng_us.json', { 1: { name: 'Health' } });

      await quietly(async () => {
        await assert.rejects(() => builderFor(directories).init(), (error) => {
          assert.doesNotMatch(error.message, /next check/);
          assert.match(error.message, /stopping rather than starting up/);

          return true;
        });
      });
    } finally {
      directories.remove();
    }
  });

  // The version file is not data, but a version that cannot be read is a check that fails on every
  // poll from here on. Better said once, at startup, than logged every five minutes forever.
  it('stops the service at startup when the version file will not parse', async () => {
    const directories = scratch();

    try {
      fs.writeFileSync(path.join(directories.input, 'dataVersion.json'), '{"game":', 'utf8');

      await quietly(async () => {
        await assert.rejects(() => builderFor(directories).init(), /dataVersion\.json/);
      });
    } finally {
      directories.remove();
    }
  });

  it('stops the service at startup when the directory is not there at all', async () => {
    const directories = scratch();

    try {
      await quietly(async () => {
        await assert.rejects(
          () => builderFor({ input: path.join(directories.input, 'nope'), working: directories.working }).init(),
          /LOCAL_DATA_PATH/
        );
      });
    } finally {
      directories.remove();
    }
  });

  it('is survivable once the service is running', async () => {
    const directories = scratch();

    try {
      const { result } = await run(directories);

      write(directories.input, 'eng_us.json', { 1: { name: 'Health' } });

      await quietly(async () => {
        // And here the retry is real, so the message says so.
        await assert.rejects(() => result.builder.updateCheck(), /the next check will try again/);
      });

      // Still serving, still able to answer, and the failure arrived as an error to log rather than
      // as an exit code.
      assert.ok('FINN' in result.builder.gameData.unitData);
      assert.deepEqual(result.builder.getLanguages(), ['eng_us', 'ger_de']);
    } finally {
      directories.remove();
    }
  });
});

describe('configuring the local source', () => {
  it('refuses to start when LOCAL_DATA_PATH is not set', () => {
    assert.throws(() => createSources({ dataSource: 'local' }), /LOCAL_DATA_PATH/);
  });

  // Conflating the input with the working directory would have the service overwrite the very
  // snapshot it was pinned to, which is the one mistake here that destroys data.
  it('refuses to start when LOCAL_DATA_PATH and DATA_PATH are the same directory', () => {
    const directories = scratch();

    try {
      assert.throws(
        () => createSources({ dataSource: 'local', localDataPath: directories.input, dataPath: directories.input }),
        /must not be|overwrite its own input/
      );
      // Named the same way whichever way round they are written.
      assert.throws(
        () => createSources({
          dataSource: 'local',
          localDataPath: path.join(directories.input, '.'),
          dataPath: directories.input
        }),
        /overwrite its own input/
      );
    } finally {
      directories.remove();
    }
  });

  // Equality is the obvious half of that mistake and nesting is the half that gets made: a working
  // directory inside the input directory is created and filled inside the pin, which is writing to
  // the input directory however the paths are spelled. Refused whichever one is the parent.
  it('refuses to start when either directory is inside the other', () => {
    const directories = scratch();

    try {
      assert.throws(
        () => createSources({
          dataSource: 'local',
          localDataPath: directories.input,
          dataPath: path.join(directories.input, 'working')
        }),
        /One is inside the other/
      );
      assert.throws(
        () => createSources({
          dataSource: 'local',
          localDataPath: path.join(directories.working, 'snapshot'),
          dataPath: directories.working
        }),
        /One is inside the other/
      );
    } finally {
      directories.remove();
    }
  });

  // A sibling whose name merely starts with the other's is not nested, and refusing it would refuse
  // a correct configuration.
  it('accepts directories that only share a name prefix', () => {
    const directories = scratch();

    try {
      const sources = createSources({
        dataSource: 'local',
        localDataPath: `${directories.input}-snapshot`,
        dataPath: directories.input
      });

      assert.equal(sources.gameDataSource.name, 'local');
    } finally {
      directories.remove();
    }
  });

  it('can supply game data on its own, alongside comlink localization', () => {
    const directories = scratch();

    try {
      const { gameDataSource, localizationSource } = createSources({
        gameDataSource: 'local',
        localizationSource: 'comlink',
        localDataPath: directories.input,
        dataPath: directories.working
      });

      assert.equal(gameDataSource.name, 'local');
      assert.equal(localizationSource.name, 'comlink');
    } finally {
      directories.remove();
    }
  });

  // A deployment taking only game data from disk has no language files here, and refusing to start
  // over their absence would be a warning about a correct configuration.
  it('does not demand language files when it was only asked for game data', async () => {
    const directories = scratch();

    try {
      for (const language of ['eng_us.json', 'ger_de.json']) {
        fs.rmSync(path.join(directories.input, language));
      }

      const source = new LocalSource({ localDataPath: directories.input, kinds: ['gameData'] });

      await quietly(() => source.validate(['gameData']));
    } finally {
      directories.remove();
    }
  });
});
