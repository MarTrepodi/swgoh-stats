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
// word about where any of it came from.
const LEGACY_RECORD = {
  game: '0.38.1:KXhT2Xh5TDyolkfWbMedww',
  language: 'mpomIBgkS_CFcTWMxKn5ZA',
  languages: ['eng_us', 'ger_de']
};

const NEW_GAME_VERSION = '0.40.2:A0y4VNgeTKaWaXgEbWR2Lg';
const NEW_LOCALIZATION_VERSION = 'aBcDeFgHiJkLmNoPqRsTuV';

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
    const saved = { log: console.log, debug: console.debug };
    console.log = (...args) => { logged.push(args.join(' ')); };
    console.debug = () => {};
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
    assert.ok(logged.some(line => /No game data update needed.*0\.38\.1/.test(line)), logged.join('\n'));
    assert.ok(logged.some(line => /No localization update needed.*mpomIBgkS/.test(line)), logged.join('\n'));
  });
});
