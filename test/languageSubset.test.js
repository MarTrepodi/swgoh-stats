// Pins what /api does for a deployment that has narrowed its languages.
//
// This deployment serves German and nothing else, over the same fixture the rest of the suite uses.
// The narrowed update writes only ger_de.json, but the cold start unpacked the bundled zip into the
// working directory first, so eng_us.json is sitting there untouched -- which is exactly the case
// worth pinning. Narrowing is not a refetch and does not delete anything, so the file is still
// there, and the only thing stopping /api from serving it is the configuration. If that stops
// working, an operator who narrowed their languages would keep serving one they thought they had
// dropped.
//
// The service reads LANGUAGES and DEFAULT_LANGUAGE when it is required, so a configuration is a
// file. The all-languages case -- everything an existing deployment sees -- is api.test.js.

const { after, before, describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { startFixtureServer } = require('./helpers/app');

let service;

before(async () => {
  service = await startFixtureServer('statCalcData', { LANGUAGES: 'GER_DE', DEFAULT_LANGUAGE: 'ger_de' });
});

after(async () => {
  if (service) await service.close();
});

const statNames = (response) => Object.keys(response.json().stats.base);

describe('a deployment that fetches one language', () => {
  it('serves the language it was configured with', async () => {
    const response = await service.get('/api/characters/JEDIKNIGHTLUKE?language=ger_de');

    assert.equal(response.status, 200);
    assert.equal(response.json().stats.base['Gesundheit'], 82172);
  });

  // The whole point of DEFAULT_LANGUAGE: a request that names nothing has to get something, and
  // eng_us is no longer on the menu.
  it('answers a request that names no language in the default language', async () => {
    const response = await service.get('/api/characters/JEDIKNIGHTLUKE');

    assert.equal(response.status, 200);
    assert.equal(response.json().stats.base['Gesundheit'], 82172);
    assert.ok(!statNames(response).includes('Health'));
  });

  // eng_us.json is still in the fixture directory. Narrowing dropped it from what can be selected,
  // not from disk, and a fallback that reached it anyway would make the configuration a lie.
  it('falls back to the default language for one it no longer serves, even with the file still on disk', async () => {
    const response = await service.get('/api/characters/JEDIKNIGHTLUKE?language=eng_us');

    assert.equal(response.status, 200);
    assert.equal(response.json().stats.base['Gesundheit'], 82172);
    assert.ok(!statNames(response).includes('Health'));
  });

  it('falls back rather than erroring for a language nobody ever fetched', async () => {
    const response = await service.get('/api/characters/JEDIKNIGHTLUKE?language=fre_fr');

    assert.equal(response.status, 200);
    assert.equal(response.json().stats.base['Gesundheit'], 82172);
  });

  // Narrowing is a language decision and nothing more. Stat values, unit lists and every other
  // response shape are unchanged.
  it('computes the same stats it always did', async () => {
    const response = await service.get('/api/characters/JEDIKNIGHTLUKE?flags=statIDs');

    assert.equal(response.status, 200);
    const stats = response.json().stats.base;
    assert.equal(stats['1'], 82172);
    assert.equal(stats['5'], 112);
  });

  it('still names stats by enum when asked, which no language affects', async () => {
    const response = await service.get('/api/characters/JEDIKNIGHTLUKE?flags=enums');

    assert.equal(response.status, 200);
    assert.equal(response.json().stats.base['UnitStat_Health'], 82172);
  });
});
