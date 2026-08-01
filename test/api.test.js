// Pins the /api surface against a committed fixture.
//
// Everything asserted here is external behaviour: HTTP status, response body shape, and computed
// stat values. Nothing reaches into DataBuilder, and nothing asserts which methods were called --
// these tests should survive a rewrite of the data layer untouched. If one of them goes red, the
// contract that /api consumers depend on has changed.
//
// The numbers below were computed by this service from test/fixtures/statCalcData, which is a slice
// of the bundled game data (version 0.40.2). They are genuine stat calculations, not invented, so
// refreshing the bundled data can legitimately move them -- see "Bundled data" in the README, which
// says how to re-check them rather than adjust them until this goes green.
//
// The fixture reaches the service the way an operator's own directory of files does, through
// LOCAL_DATA_PATH -- see helpers/app. So these assertions also pin that the local-file source
// serves the data it was pointed at: the fixture holds six units and the bundled zip the service
// cold-starts from holds hundreds, so a unit list of six is only reachable one way.

const { after, before, describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { startFixtureServer, snapshotDirectory } = require('./helpers/app');

let service;
let inputBefore;
let workingBefore;

before(async () => {
  service = await startFixtureServer('statCalcData');
  inputBefore = snapshotDirectory(service.localDataPath);
  // Taken after startup rather than before it, because startup is when the working directory is
  // legitimately written: the bundle is unpacked into it and the fixture is then adopted over the
  // top. From here on nothing should touch it, which is what the assertion below is for.
  workingBefore = snapshotDirectory(service.dataPath);
});

after(async () => {
  if (service) await service.close();
});

// The fixture holds three characters plus one crew-carrying ship and one capital ship.
const ALL_UNITS = ['CAPITALFINALIZER', 'FINN', 'GENERALHUX', 'JEDIKNIGHTLUKE', 'MILLENNIUMFALCONEP7', 'REY'];
const CHARACTERS = ['FINN', 'GENERALHUX', 'JEDIKNIGHTLUKE', 'REY'];
const SHIPS = ['CAPITALFINALIZER', 'MILLENNIUMFALCONEP7'];

// GET with no useValues implies max values, so this is the whole response for a maxed Luke.
const LUKE_AT_MAX = {
  defId: 'JEDIKNIGHTLUKE',
  stats: {
    base: {
      'Health': 82172,
      'Strength': 3569,
      'Agility': 2199,
      'Tactics': 1978,
      'Speed': 112,
      'Physical Damage': 9063,
      'Special Damage': 6747,
      'Armor': 886,
      'Resistance': 284,
      'Armor Penetration': 350,
      'Resistance Penetration': 150,
      'Dodge Chance': 24,
      'Deflection Chance': 24,
      'Physical Critical Chance': 1431,
      'Special Critical Chance': 300,
      'Critical Damage': 1.5,
      'Potency': 0.56,
      'Tenacity': 0.56,
      'Health Steal': 0.4,
      'Protection': 86159,
      'Physical Accuracy': 390,
      'Special Accuracy': 390,
      'Physical Critical Avoidance': 240,
      'Special Critical Avoidance': 240,
      'Mastery': 75
    },
    growthModifiers: {
      'Strength': 25.900000000000002,
      'Agility': 21.7,
      'Tactics': 20.1
    },
    gear: {},
    mods: {}
  }
};

const FALCON_AT_MAX = {
  defId: 'MILLENNIUMFALCONEP7',
  stats: {
    base: {
      'Health': 14544,
      'Strength': 808,
      'Agility': 1625,
      'Tactics': 808,
      'Speed': 100,
      'Physical Damage': 2275,
      'Special Damage': 1939,
      'Armor': 226,
      'Resistance': 80,
      'Dodge Chance': 24,
      'Deflection Chance': 24,
      'Physical Critical Chance': 650,
      'Special Critical Chance': 0,
      'Critical Damage': 1.5,
      'Tenacity': 0.15
    },
    crew: {
      'Health': 97239,
      'Speed': 76,
      'Physical Damage': 11692,
      'Special Damage': 0,
      'Armor': 0,
      'Resistance': 0,
      'Armor Penetration': 0,
      'Resistance Penetration': 0,
      'Dodge Chance': 0,
      'Deflection Chance': 0,
      'Physical Critical Chance': 67,
      'Special Critical Chance': 0,
      'Critical Damage': 0,
      'Potency': 0.56445825,
      'Tenacity': 0.56445825,
      'Health Steal': 0,
      'Protection': 32413,
      'Protection Ignore': 0,
      'Physical Accuracy': 0,
      'Special Accuracy': 0,
      'Physical Critical Avoidance': 0,
      'Special Critical Avoidance': 0
    },
    growthModifiers: {
      'Strength': 6.2,
      'Agility': 12.5,
      'Tactics': 6.2
    }
  }
};

const defIDs = (units) => units.map(unit => unit.defId).sort();

describe('GET /api', () => {
  it('returns every unit in the game data, characters and ships alike', async () => {
    const response = await service.get('/api');

    assert.equal(response.status, 200);
    const units = response.json();
    assert.deepEqual(defIDs(units), ALL_UNITS);
    assert.deepEqual(units.find(unit => unit.defId === 'JEDIKNIGHTLUKE'), LUKE_AT_MAX);
    assert.deepEqual(units.find(unit => unit.defId === 'MILLENNIUMFALCONEP7'), FALCON_AT_MAX);
  });
});

describe('GET /api/characters', () => {
  it('returns only characters, with the same stats as the single-unit endpoint', async () => {
    const response = await service.get('/api/characters');

    assert.equal(response.status, 200);
    const units = response.json();
    assert.deepEqual(defIDs(units), CHARACTERS);
    assert.deepEqual(units.find(unit => unit.defId === 'JEDIKNIGHTLUKE'), LUKE_AT_MAX);
  });
});

describe('GET /api/characters/:baseID', () => {
  it('computes stats for a known character', async () => {
    const response = await service.get('/api/characters/JEDIKNIGHTLUKE');

    assert.equal(response.status, 200);
    assert.deepEqual(response.json(), LUKE_AT_MAX);
  });

  it('rejects a ship as not a valid character', async () => {
    const response = await service.get('/api/characters/MILLENNIUMFALCONEP7');

    assert.equal(response.status, 403);
    assert.match(response.body, /not a valid\/known character ID/);
  });
});

describe('GET /api/ships', () => {
  it('returns only ships, with the same stats as the single-unit endpoint', async () => {
    const response = await service.get('/api/ships');

    assert.equal(response.status, 200);
    const units = response.json();
    assert.deepEqual(defIDs(units), SHIPS);
    assert.deepEqual(units.find(unit => unit.defId === 'MILLENNIUMFALCONEP7'), FALCON_AT_MAX);
  });
});

describe('GET /api/ships/:baseID', () => {
  it('computes stats for a known ship, including its crew contribution', async () => {
    const response = await service.get('/api/ships/MILLENNIUMFALCONEP7');

    assert.equal(response.status, 200);
    assert.deepEqual(response.json(), FALCON_AT_MAX);
  });

  it('rejects a character as not a valid ship', async () => {
    const response = await service.get('/api/ships/JEDIKNIGHTLUKE');

    assert.equal(response.status, 403);
    assert.match(response.body, /not a valid\/known ship ID/);
  });
});

describe('language selection', () => {
  const statNames = (unit) => Object.keys(unit.stats.base);

  it('names stats in the requested language when it was fetched', async () => {
    const response = await service.get('/api/characters/JEDIKNIGHTLUKE?language=ger_de');

    assert.equal(response.status, 200);
    const unit = response.json();
    assert.equal(unit.stats.base['Gesundheit'], 82172);
    assert.equal(unit.stats.base['Meisterschaft'], 75);
    assert.ok(!statNames(unit).includes('Health'));
  });

  it('matches the language case-insensitively', async () => {
    const upper = await service.get('/api/characters/JEDIKNIGHTLUKE?language=GER_DE');
    const lower = await service.get('/api/characters/JEDIKNIGHTLUKE?language=ger_de');

    assert.equal(upper.status, 200);
    assert.deepEqual(upper.json(), lower.json());
  });

  it('falls back to English for a language this deployment did not fetch', async () => {
    // fre_fr exists upstream but is not in the fixture's dataVersion.json
    const response = await service.get('/api/characters/JEDIKNIGHTLUKE?language=fre_fr');

    assert.equal(response.status, 200);
    assert.deepEqual(response.json(), LUKE_AT_MAX);
  });

  it('falls back to English when no language is named', async () => {
    const response = await service.get('/api/characters/JEDIKNIGHTLUKE');

    assert.equal(response.status, 200);
    assert.deepEqual(response.json(), LUKE_AT_MAX);
  });

  it('does not let a language parameter reach an arbitrary file', async () => {
    const response = await service.get('/api/characters/JEDIKNIGHTLUKE?language=..%2F..%2Fpackage');

    assert.equal(response.status, 200);
    assert.deepEqual(response.json(), LUKE_AT_MAX);
  });

  it('names stats by enum when the enums flag is set', async () => {
    const response = await service.get('/api/characters/JEDIKNIGHTLUKE?flags=enums');

    assert.equal(response.status, 200);
    const unit = response.json();
    assert.equal(unit.stats.base['UnitStat_Health'], 82172);
    assert.equal(unit.stats.base['UnitStat_Speed'], 112);
  });

  it('names stats by numeric id when the statIDs flag is set', async () => {
    const response = await service.get('/api/characters/JEDIKNIGHTLUKE?flags=statIDs');

    assert.equal(response.status, 200);
    const unit = response.json();
    assert.equal(unit.stats.base['1'], 82172);
    assert.equal(unit.stats.base['5'], 112);
    assert.equal(unit.stats.base['4'], 1978);
  });

  // The failure this guards against: a stat whose localization key stops matching upstream loses
  // its name entirely and comes back keyed by its bare id. Stat 4 did exactly that in production
  // once its key was renamed, and nothing noticed. The name a stat gets is allowed to change; a
  // stat arriving with no name at all is a defect.
  it('names every stat, in every language, unless statIDs was asked for', async () => {
    for (const query of ['', '?language=ger_de', '?flags=enums']) {
      const response = await service.get(`/api/characters/JEDIKNIGHTLUKE${query}`);

      assert.equal(response.status, 200);
      const unit = response.json();
      const unnamed = Object.keys(unit.stats.base).filter(statName => /^\d+$/.test(statName));
      assert.deepEqual(unnamed, [], `stats came back unnamed for '${query}'`);
    }
  });

  // The five languages whose stat names carried leftover display markup are not in the fixture --
  // it is a two-language slice -- so the markup rules are pinned in localization.test.js, against
  // the raw upstream values that only an update ever sees.
  it('names stats without leftover display markup', async () => {
    for (const query of ['', '?language=ger_de']) {
      const response = await service.get(`/api/characters/JEDIKNIGHTLUKE${query}`);

      const decorated = Object.keys(response.json().stats.base).filter(statName => /[\[\]]/.test(statName));
      assert.deepEqual(decorated, [], `stat names carried display markup for '${query}'`);
    }
  });
});

describe('useMax and useValues', () => {
  it('treats a GET with no useValues as useMax', async () => {
    const implied = await service.get('/api/characters/JEDIKNIGHTLUKE');
    const explicit = await service.get('/api/characters/JEDIKNIGHTLUKE?flags=useMax');

    assert.equal(explicit.status, 200);
    assert.deepEqual(explicit.json(), implied.json());
  });

  it('applies a partial useValues object and defaults the rest to max', async () => {
    const response = await service.get('/api/characters/JEDIKNIGHTLUKE?useValues={char:{rarity:6}}');

    assert.equal(response.status, 200);
    const unit = response.json();
    assert.equal(unit.stats.base['Health'], 80336);
    assert.equal(unit.stats.base['Strength'], 3467);
    assert.deepEqual(unit.stats.growthModifiers, {
      'Strength': 24.7,
      'Agility': 20.900000000000002,
      'Tactics': 19.400000000000002
    });
  });

  it('applies useValues to a ship and its crew separately', async () => {
    const response = await service.get('/api/ships/MILLENNIUMFALCONEP7?useValues={ship:{rarity:6},crew:{gear:11,equipped:none,skills:maxNoZeta}}');

    assert.equal(response.status, 200);
    const unit = response.json();
    assert.equal(unit.stats.crew['Health'], 78213);
    assert.equal(unit.stats.crew['Physical Damage'], 9404);
    // ship rarity 6 does not change the ship's own base stats, only its crew rating contribution
    assert.deepEqual(unit.stats.base, FALCON_AT_MAX.stats.base);
  });

  it('lets useMax override an explicit useValues object', async () => {
    const response = await service.get('/api/characters/JEDIKNIGHTLUKE?flags=useMax&useValues={char:{rarity:6}}');

    assert.equal(response.status, 200);
    assert.deepEqual(response.json(), LUKE_AT_MAX);
  });
});

describe('POST /api', () => {
  const roster = [{
    defId: 'JEDIKNIGHTLUKE',
    rarity: 7,
    level: 85,
    gear: 13,
    equipped: [],
    skills: [],
    mods: [],
    relic: { currentTier: 9 }
  }];

  it('calculates stats for a roster and returns the roster with stats attached', async () => {
    const response = await service.post('/api', roster);

    assert.equal(response.status, 200);
    const units = response.json();
    assert.equal(units.length, 1);
    assert.equal(units[0].defId, 'JEDIKNIGHTLUKE');
    assert.equal(units[0].stats.base['Health'], 71826);
    assert.equal(units[0].stats.base['Speed'], 112);
  });

  it('rejects a body that is not a recognised roster format', async () => {
    const response = await service.post('/api', { notARoster: true });

    assert.equal(response.status, 400);
    assert.match(response.body, /Unsupported object type/);
  });
});

describe('POST /api/characters', () => {
  it('rejects a body that is not a recognised roster format', async () => {
    const response = await service.post('/api/characters', { notARoster: true });

    assert.equal(response.status, 400);
    assert.match(response.body, /Unsupported object type/);
  });
});

describe('POST /api/ships', () => {
  it('rejects a body that is not a recognised roster format', async () => {
    const response = await service.post('/api/ships', { notARoster: true });

    assert.equal(response.status, 400);
    assert.match(response.body, /Unsupported object format/);
  });
});

describe('unknown unit IDs', () => {
  for (const endpoint of ['/api/characters', '/api/ships']) {
    it(`GET ${endpoint}/:baseID returns 403 for an ID that is not in the game data`, async () => {
      const response = await service.get(`${endpoint}/NOT_A_REAL_UNIT`);

      assert.equal(response.status, 403);
      assert.match(response.body, /NOT_A_REAL_UNIT is not a valid\/known unit ID/);
    });
  }
});

describe('the data directory', () => {
  it('is served as static files so callers can read the data version', async () => {
    const response = await service.get('/dataVersion.json');

    assert.equal(response.status, 200);
    assert.deepEqual(response.json().languages, ['eng_us', 'ger_de']);
  });

  it('records that the data came from local files', async () => {
    const record = (await service.get('/dataVersion.json')).json();

    assert.equal(record.gameSource, 'local');
    assert.equal(record.languageSource, 'local');
  });

  // Serving is a read. /api answers from data already in memory, and the working directory is
  // written only by startup and by an update that found something new -- so a request that changes
  // anything on disk is a request doing work it has no business doing.
  it('is not modified by serving requests', () => {
    assert.deepEqual(snapshotDirectory(service.dataPath), workingBefore);
  });
});

// The promise LOCAL_DATA_PATH makes, and the reason it is a variable of its own rather than DATA_PATH
// doing double duty: a pinned snapshot that the service can write to is not pinned. Nothing this
// service does -- starting up, updating, or answering requests -- may touch the input directory.
describe('the input directory', () => {
  it('is not modified by starting up, updating, or serving requests', () => {
    assert.deepEqual(snapshotDirectory(service.localDataPath), inputBefore);
  });
});
