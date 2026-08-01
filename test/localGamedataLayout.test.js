// Pins what `LOCAL_DATA_PATH` does with a directory obtained by cloning swgoh-utils/gamedata.
//
// The promise being kept here is a narrow one and the whole feature rests on it: **clone, point at
// it, restart.** No conversion step, no preparation script, nothing for an operator to get wrong at
// the moment they are least able to afford it -- which is what pinning to a known-good snapshot and
// running with no egress both are. So the fixture these tests read is a clone's layout exactly:
// `{version, data}`-wrapped game data, brotli localization keyed by name key, `allVersions.json`, and
// the two files a naive reader trips over (`Loc_Key_Mapping`, and `units_gas.json`, whose name is a
// locale token by shape).
//
// Four things here matter more than the rest:
//
//   - **The layout is read out of the directory.** No new variable, no operator declaration that can
//     disagree with the files.
//   - **Both layouts produce the same output from the same data.** The two fixtures are the same
//     slice of game data published two ways, so anything the service writes from one it must write
//     byte-for-byte from the other -- otherwise /api answers differently depending on which directory
//     an operator happened to copy.
//   - **A language is streamed, never held.** The files in a real clone are 12-30 MB of brotli each.
//     `readFile` is one line and would pass every other test in this file.
//   - **A directory that is neither layout, or half of one, says so.** "Unrecognised data directory"
//     sends an operator hunting through a mount they cannot see; naming what was found and what was
//     expected does not.

const { after, before, describe, it } = require('node:test');
const assert = require('node:assert/strict');

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

const DataBuilder = require('../src/dataBuilder');
const LocalSource = require('../src/sources/localSource');
const { startFixtureServer } = require('./helpers/app');

const NATIVE_FIXTURE = path.join(__dirname, 'fixtures', 'statCalcData');
const CLONE_FIXTURE = path.join(__dirname, 'fixtures', 'gamedataClone');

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

// A writable copy of a fixture and a working directory to run against it, for the tests that change
// the input under a running service. The committed fixtures are never written to -- that is one of
// the things being asserted.
const scratch = (fixture = CLONE_FIXTURE) => {
  const input = fs.mkdtempSync(path.join(os.tmpdir(), 'swgoh-stats-clone-'));
  const working = fs.mkdtempSync(path.join(os.tmpdir(), 'swgoh-stats-working-'));

  fs.cpSync(fixture, input, { recursive: true });

  return {
    input: input,
    working: working,
    remove: () => {
      fs.rmSync(input, { recursive: true, force: true });
      fs.rmSync(working, { recursive: true, force: true });
    }
  };
};

const builderFor = ({ input, working }, options = {}) => new DataBuilder({
  dataPath: working,
  localDataPath: input,
  dataSource: 'local',
  ...options
});

// Startup plus one update: the whole of what a local deployment does before it is serving the
// operator's own files.
const run = async (directories, options = {}) => quietly(async () => {
  const builder = builderFor(directories, options);

  await builder.init();
  const updated = await builder.updateCheck();

  return { builder: builder, updated: updated };
});

const read = (directory, name) => JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'));

const writeClone = (directory, name, contents) => {
  const body = Buffer.from(JSON.stringify(contents), 'utf8');
  fs.writeFileSync(path.join(directory, name), name.endsWith('.br') ? zlib.brotliCompressSync(body) : body);
};

const snapshotDirectory = (directory) => {
  const snapshot = {};
  for (const entry of fs.readdirSync(directory).sort()) {
    const { size, mtimeMs } = fs.statSync(path.join(directory, entry));
    snapshot[entry] = { size: size, mtimeMs: mtimeMs };
  }
  return snapshot;
};

describe('running from a clone of the gamedata repository', () => {
  it('serves it with no modification at all', async () => {
    const directories = scratch();

    try {
      const { result } = await run(directories);

      assert.equal(result.updated, true);
      // The units are the fixture's, so they can only have come out of the clone.
      assert.deepEqual(Object.keys(result.builder.gameData.unitData).sort(), [
        'CAPITALFINALIZER', 'FINN', 'GENERALHUX', 'JEDIKNIGHTLUKE', 'MILLENNIUMFALCONEP7', 'REY'
      ]);
      assert.deepEqual(result.builder.getLanguages(), ['eng_us', 'ger_de']);
      assert.equal(read(directories.working, 'eng_us.json')['1'], 'Health');
    } finally {
      directories.remove();
    }
  });

  it('says at startup which layout the directory turned out to be in', async () => {
    const directories = scratch();

    try {
      const { said } = await run(directories);

      assert.ok(
        said.some(line => /are a clone of the swgoh-utils\/gamedata repository/.test(line)),
        said.join('\n')
      );
    } finally {
      directories.remove();
    }
  });

  // The promise the whole feature rests on, and the one that cannot be recovered from once broken.
  it('never writes to the input directory', async () => {
    const directories = scratch();

    try {
      const before = snapshotDirectory(directories.input);

      const { result } = await run(directories);
      await quietly(() => result.builder.updateCheck(undefined, undefined, true));

      assert.deepEqual(snapshotDirectory(directories.input), before);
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

  // The repository publishes it alongside the languages and it matches the same name pattern, but it
  // is a client-UI alias table with no stat name key in it. Reading it could only ever produce a
  // language called `key_mapping` with nothing in it.
  it('skips the key mapping file rather than reading it as a language', async () => {
    const directories = scratch();

    try {
      const { result } = await run(directories);

      assert.deepEqual(result.builder.getLanguages(), ['eng_us', 'ger_de']);
      assert.equal(fs.existsSync(path.join(directories.working, 'key_mapping.json')), false);
    } finally {
      directories.remove();
    }
  });

  // Language subsetting is the same rule everywhere, and on this layout it is also the difference
  // between decoding two files and decoding fourteen.
  it('reads only the languages this deployment asked for', async () => {
    const directories = scratch();

    try {
      const { result } = await run(directories, { languages: 'eng_us' });

      assert.deepEqual(result.builder.getLanguages(), ['eng_us']);
      // What the update actually produced, as opposed to what the bundled zip left in the working
      // directory on the way past.
      assert.deepEqual(read(directories.working, 'dataVersion.json').languages, ['eng_us']);
    } finally {
      directories.remove();
    }
  });
});

// The two fixtures are the same slice of game data published two ways -- test/fixtures/generate.js
// derives the clone from this service's own output -- so anything written from one must be written
// byte-for-byte from the other. If they ever diverge, an operator's /api answers differ depending on
// which directory they happened to copy, which is exactly what accepting two layouts must not cost.
describe('the two layouts, from equivalent data', () => {
  it('produce byte-identical game data, stat names and stat enums', async () => {
    const native = scratch(NATIVE_FIXTURE);
    const clone = scratch(CLONE_FIXTURE);

    try {
      await run(native);
      await run(clone);

      const produced = ['gameData.json', 'statEnum.json', 'eng_us.json', 'ger_de.json'];

      for (const name of produced) {
        assert.equal(
          fs.readFileSync(path.join(clone.working, name), 'utf8'),
          fs.readFileSync(path.join(native.working, name), 'utf8'),
          `${name} differs between the two layouts`
        );
      }

      // And the record names the same languages in the same order, which is what /api offers.
      assert.deepEqual(
        read(clone.working, 'dataVersion.json').languages,
        read(native.working, 'dataVersion.json').languages
      );
    } finally {
      native.remove();
      clone.remove();
    }
  });
});

// The same fixture reaching /api the way an operator's directory does. The builder-level assertions
// above prove the two layouts write the same files; this proves those files are what gets served.
describe('/api over a cloned repository', () => {
  let service;

  before(async () => {
    service = await startFixtureServer('gamedataClone');
  });

  after(async () => {
    if (service) await service.close();
  });

  it('answers with the units the clone holds', async () => {
    const response = await service.get('/api/characters');

    assert.equal(response.status, 200);
    assert.deepEqual(
      response.json().map(unit => unit.defId).sort(),
      ['FINN', 'GENERALHUX', 'JEDIKNIGHTLUKE', 'REY']
    );
  });

  // The same value api.test.js pins from this service's own layout, reached through a clone instead.
  it("computes the same stats from the clone as from this service's own layout", async () => {
    const response = await service.get('/api/characters/JEDIKNIGHTLUKE');

    assert.equal(response.status, 200);
    assert.equal(response.json().stats.base.Health, 82172);
  });

  it('names stats in the language the clone was read for', async () => {
    const response = await service.get('/api/characters/JEDIKNIGHTLUKE?language=ger_de');

    assert.equal(response.status, 200);
    assert.ok(
      'Gesundheit' in response.json().stats.base,
      JSON.stringify(Object.keys(response.json().stats.base))
    );
  });
});

// A version is always reported, both kinds, however little the directory carries. A source that
// reports none compares as unchanged forever, which is data that is never refreshed again.
describe('identifying a cloned snapshot', () => {
  const versionsOf = (input) => new LocalSource({ localDataPath: input }).getVersions();

  it('uses the manifest version, so a clone advanced upstream is noticed', async () => {
    const directories = scratch();

    try {
      const before = await versionsOf(directories.input);

      const manifest = read(directories.input, 'allVersions.json');
      const moved = '0.40.2:A0y4VNgeTKaWaXgEbWR2Lg';
      writeClone(directories.input, 'allVersions.json', {
        ...manifest,
        gameVersion: moved,
        'gameData.json': moved,
        'units_gas.json': moved
      });

      const after = await versionsOf(directories.input);

      assert.notEqual(after.latestGamedataVersion, before.latestGamedataVersion);
    } finally {
      directories.remove();
    }
  });

  // A clone carries no version this service wrote, and a partial one may carry no manifest at all.
  // Both still have to identify themselves, or the snapshot is adopted once and never looked at
  // again.
  it('falls back to a content hash when the clone carries no manifest', async () => {
    const directories = scratch();

    try {
      fs.rmSync(path.join(directories.input, 'allVersions.json'));

      const before = await versionsOf(directories.input);
      assert.deepEqual(await versionsOf(directories.input), before);

      writeClone(directories.input, 'Loc_GER_DE.txt.json.br', {
        version: 'x',
        data: { UnitStat_Health: 'Lebenskraft' }
      });

      const after = await versionsOf(directories.input);

      assert.notEqual(after.latestLocalizationBundleVersion, before.latestLocalizationBundleVersion);
      assert.equal(after.latestGamedataVersion, before.latestGamedataVersion);
    } finally {
      directories.remove();
    }
  });

  it('keeps the two kinds apart, so new game data does not re-read the languages', async () => {
    const directories = scratch();

    try {
      const before = await versionsOf(directories.input);

      const gameData = read(directories.input, 'gameData.json');
      delete gameData.data.unitData.FINN;
      writeClone(directories.input, 'gameData.json', gameData);

      const after = await versionsOf(directories.input);

      assert.notEqual(after.latestGamedataVersion, before.latestGamedataVersion);
      assert.equal(after.latestLocalizationBundleVersion, before.latestLocalizationBundleVersion);
    } finally {
      directories.remove();
    }
  });
});

// Which layout a directory is in is decided from what is in it. The interesting half of that is what
// must *not* fool it: a real clone publishes `units_gas.json`, whose name is a locale token by shape
// and would otherwise read as a language this service has never heard of.
describe('telling the two layouts apart', () => {
  it('is not fooled by a repository file whose name looks like a locale', async () => {
    const directories = scratch();

    try {
      const { result } = await run(directories);

      assert.deepEqual(result.builder.getLanguages(), ['eng_us', 'ger_de']);
      assert.equal(fs.existsSync(path.join(directories.working, 'units_gas.json')), false);
    } finally {
      directories.remove();
    }
  });

  it("still reads this service's own layout when that is what is there", async () => {
    const directories = scratch(NATIVE_FIXTURE);

    try {
      const { result, said } = await run(directories);

      assert.deepEqual(result.builder.getLanguages(), ['eng_us', 'ger_de']);
      assert.ok(said.some(line => /are this service's own layout/.test(line)), said.join('\n'));
    } finally {
      directories.remove();
    }
  });
});

// A directory that is neither layout, or is one of them with something required missing. The message
// is the whole of what an operator gets, and it has to name what was found as well as what was
// wanted -- they cannot see the mount from here and this service can.
describe('a directory this service cannot read', () => {
  const empty = () => {
    const input = fs.mkdtempSync(path.join(os.tmpdir(), 'swgoh-stats-strange-'));
    const working = fs.mkdtempSync(path.join(os.tmpdir(), 'swgoh-stats-working-'));

    return {
      input: input,
      working: working,
      remove: () => {
        fs.rmSync(input, { recursive: true, force: true });
        fs.rmSync(working, { recursive: true, force: true });
      }
    };
  };

  it('names what it found and both layouts it accepts when nothing identifies either', async () => {
    const directories = empty();

    try {
      fs.writeFileSync(path.join(directories.input, 'README.md'), '# my data', 'utf8');
      fs.writeFileSync(path.join(directories.input, 'notes.txt'), 'later', 'utf8');

      await quietly(async () => {
        await assert.rejects(() => builderFor(directories).init(), (error) => {
          assert.match(error.message, /README\.md/);
          assert.match(error.message, /notes\.txt/);
          assert.match(error.message, /<language>\.json/);
          assert.match(error.message, /Loc_<LOCALE>\.txt\.json\.br/);

          return true;
        });
      });
    } finally {
      directories.remove();
    }
  });

  it('names the layout it did recognise when the game data is missing from it', async () => {
    const directories = scratch();

    try {
      fs.rmSync(path.join(directories.input, 'gameData.json'));

      await quietly(async () => {
        await assert.rejects(() => builderFor(directories).init(), (error) => {
          assert.match(error.message, /clone of the swgoh-utils\/gamedata repository/);
          assert.match(error.message, /no game data file/);
          assert.match(error.message, /Loc_ENG_US\.txt\.json\.br|allVersions\.json/);

          return true;
        });
      });
    } finally {
      directories.remove();
    }
  });

  it('names the layout it did recognise when the localization is missing from it', async () => {
    const directories = scratch();

    try {
      for (const name of fs.readdirSync(directories.input).filter(name => name.startsWith('Loc_'))) {
        fs.rmSync(path.join(directories.input, name));
      }

      await quietly(async () => {
        await assert.rejects(() => builderFor(directories).init(), (error) => {
          assert.match(error.message, /clone of the swgoh-utils\/gamedata repository/);
          assert.match(error.message, /no localization files/);
          assert.match(error.message, /allVersions\.json/);

          return true;
        });
      });
    } finally {
      directories.remove();
    }
  });

  // Half a clone: the game data arrived and none of the files that identify the layout did, so the
  // directory reads as this service's own and the envelope is the first thing that says otherwise.
  it('says which repository an envelope came from rather than listing six missing sections', async () => {
    const directories = empty();

    try {
      fs.cpSync(path.join(CLONE_FIXTURE, 'gameData.json'), path.join(directories.input, 'gameData.json'));
      fs.cpSync(path.join(NATIVE_FIXTURE, 'eng_us.json'), path.join(directories.input, 'eng_us.json'));

      await quietly(async () => {
        await assert.rejects(() => builderFor(directories).init(), (error) => {
          assert.match(error.message, /\{version, data\} envelope/);
          assert.match(error.message, /swgoh-utils\/gamedata/);
          assert.doesNotMatch(error.message, /has no modSetData/);

          return true;
        });
      });
    } finally {
      directories.remove();
    }
  });

  it('mentions the stray files when a directory holds a bit of both layouts', async () => {
    const directories = scratch();

    try {
      for (const name of fs.readdirSync(directories.input).filter(name => name.startsWith('Loc_'))) {
        fs.rmSync(path.join(directories.input, name));
      }
      fs.cpSync(path.join(NATIVE_FIXTURE, 'eng_us.json'), path.join(directories.input, 'eng_us.json'));

      await quietly(async () => {
        await assert.rejects(() => builderFor(directories).init(), /eng_us\.json.*this service's own layout/s);
      });
    } finally {
      directories.remove();
    }
  });
});

// A sidecar caught mid-copy is the case this whole feature invites, and it is the same case whichever
// layout the directory is in: nothing at all is adopted, what is in use keeps being served, and the
// next check tries again.
describe('a cloned file caught half written', () => {
  const halfWrite = (directory, name) => {
    const body = fs.readFileSync(path.join(directory, name));
    fs.writeFileSync(path.join(directory, name), body.subarray(0, Math.floor(body.length / 2)));
  };

  it('refuses a brotli file that stops part way, and adopts nothing', async () => {
    const directories = scratch();

    try {
      const { result } = await run(directories);
      const before = snapshotDirectory(directories.working);

      const gameData = read(directories.input, 'gameData.json');
      delete gameData.data.unitData.FINN;
      writeClone(directories.input, 'gameData.json', gameData);
      halfWrite(directories.input, 'Loc_GER_DE.txt.json.br');

      await quietly(async () => {
        await assert.rejects(() => result.builder.updateCheck(), /Loc_GER_DE\.txt\.json\.br/);
      });

      // Not the game data either, even though its own file was complete and it is adopted first.
      assert.deepEqual(snapshotDirectory(directories.working), before);
      assert.ok('FINN' in result.builder.gameData.unitData);
    } finally {
      directories.remove();
    }
  });

  // The uncompressed variant decodes happily right up to wherever it was cut off, so nothing about
  // the bytes says it is incomplete. The scanner counting what it opened against what it closed is
  // the only thing that does.
  it('refuses an uncompressed localization file that stops part way', async () => {
    const directories = scratch();

    try {
      const { result } = await run(directories);

      fs.rmSync(path.join(directories.input, 'Loc_GER_DE.txt.json.br'));
      const whole = JSON.stringify({
        version: read(directories.input, 'allVersions.json').localeVersion,
        data: { UnitStat_Health: 'Lebenskraft', UnitStat_Speed: 'Geschwindigkeit' }
      });
      fs.writeFileSync(
        path.join(directories.input, 'Loc_GER_DE.txt.json'),
        whole.slice(0, whole.length - 10),
        'utf8'
      );

      await quietly(async () => {
        await assert.rejects(() => result.builder.updateCheck(), /Loc_GER_DE\.txt\.json.*stops part way through/s);
      });
    } finally {
      directories.remove();
    }
  });

  it('adopts the snapshot on the next check, once the write has finished', async () => {
    const directories = scratch();

    try {
      const { result } = await run(directories);

      halfWrite(directories.input, 'Loc_GER_DE.txt.json.br');
      await quietly(async () => {
        await assert.rejects(() => result.builder.updateCheck());
      });

      writeClone(directories.input, 'Loc_GER_DE.txt.json.br', {
        version: read(directories.input, 'allVersions.json').localeVersion,
        data: { UnitStat_Health: 'Lebenskraft' }
      });
      await quietly(() => result.builder.updateCheck());

      assert.equal(read(directories.working, 'ger_de.json')['1'], 'Lebenskraft');
    } finally {
      directories.remove();
    }
  });

  it('refuses game data that is not the envelope this layout publishes', async () => {
    const directories = scratch();

    try {
      const { result } = await run(directories);

      writeClone(directories.input, 'gameData.json', read(directories.input, 'gameData.json').data);

      await quietly(async () => {
        await assert.rejects(() => result.builder.updateCheck(), /gameData\.json.*\{version, data\} envelope/s);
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
      delete gameData.data.crTables;
      writeClone(directories.input, 'gameData.json', gameData);

      await quietly(async () => {
        await assert.rejects(() => result.builder.updateCheck(), /crTables/);
      });
    } finally {
      directories.remove();
    }
  });

  // A clone taken while the repository was mid-upload carries the same inconsistency the repository
  // had at that moment: files sitting at three different versions at once was observed live. The
  // manifest exists to expose exactly that, and reading it costs nothing.
  it('refuses a clone whose manifest disagrees with itself about a file', async () => {
    const directories = scratch();

    try {
      const { result } = await run(directories);

      writeClone(directories.input, 'allVersions.json', {
        ...read(directories.input, 'allVersions.json'),
        'Loc_GER_DE.txt.json.br': 'an-older-locale-version'
      });

      // Forced, because a manifest that disagrees with itself about one file has not moved either
      // headline version -- which is the whole point of the cross-check: nothing else would notice.
      await quietly(async () => {
        await assert.rejects(() => result.builder.updateCheck(undefined, undefined, true), /mid-upload/);
      });
    } finally {
      directories.remove();
    }
  });
});

// Streaming is a requirement of this layout rather than a tuning choice, and it is the kind of
// requirement a later refactor can satisfy on paper while quietly breaking -- `readFile` is right
// there, it is one line, and every other test in this file would still pass. So one of them does not.
describe('reading a cloned language without holding it', () => {
  it('reads a file larger than any memory it uses', () => {
    const helper = path.join(__dirname, 'helpers', 'hugeLocalFile.js');
    const run = execFileSync(process.execPath, [helper], { encoding: 'utf8', maxBuffer: 1024 * 1024 });

    const line = run.split('\n').find(text => text.startsWith('RESULT '));
    assert.ok(line, `the measurement did not report a result:\n${run}`);

    const { decodedBytes, peakBytes, produced } = JSON.parse(line.slice('RESULT '.length));

    // The whole document was walked: these three are written at the very end of it.
    assert.deepEqual(produced.map(({ language }) => language), ['eng_us']);
    assert.deepEqual(produced[0].entries, { 1: 'Health', 2: 'Güç', 5: 'Speed' });

    assert.ok(peakBytes < decodedBytes,
      `reading a ${decodedBytes} byte file peaked at ${peakBytes} bytes, which is a file being held`);
  });
});
