// Pins how a localized stat name is read out of upstream data.
//
// This sits below the HTTP seam that api.test.js uses, deliberately: the rules tested here run only
// while an update is fetching data, and an update cannot be reached from /api. Everything asserted
// is still external behaviour of a module -- strings in, strings out, no internals touched.
//
// Every decorated sample below is a verbatim value from real game localization. The Chinese,
// Japanese, Russian, Thai and Turkish ones are the exact strings that this service has been
// emitting unstripped, and that are sitting in the statCalcData directory of every deployment
// right now.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { stripDecoration, collectStatName, unnamedStats } = require('../src/localization');
const { primaryNameKeys, optionalStatIDs } = require('../src/statEnums');

describe('stripDecoration', () => {
  // language, what the game publishes, the name it actually is
  const DECORATED = [
    ['chs_cn', '[00FF4B]力量(STR)[-]', '力量'],
    ['chs_cn', '[00FF4B]敏捷(AGI)[-]', '敏捷'],
    ['chs_cn', '[00FF4B]战术(TAC)[-]', '战术'],
    ['jpn_jp', '[00FF4B]力(STR)[-]', '力'],
    ['jpn_jp', '[00FF4B]俊敏性(AGI)[-]', '俊敏性'],
    ['tha_th', '[00FF4B]ความแข็งแกร่ง(STR)[-]', 'ความแข็งแกร่ง'],
    ['rus_ru', '[00FF4B]Сила (СИЛ)[-]', 'Сила'],
    ['rus_ru', '[00FF4B]Ловкость (ЛОВ)[-]', 'Ловкость'],
    ['tur_tr', '[00FF4B]Güç (GÜÇ)[-]', 'Güç'],
    ['tur_tr', '[00FF4B]Çeviklik (ÇEV)[-]', 'Çeviklik'],
    ['eng_us', '[00FF4B]Health (HP)[-]', 'Health']
  ];

  for (const [language, decorated, name] of DECORATED) {
    it(`removes the colour code and abbreviation from a ${language} name`, () => {
      assert.equal(stripDecoration(decorated), name);
    });
  }

  it('leaves an undecorated name exactly as published', () => {
    for (const name of ['Health', 'Tactics', 'Meisterschaft', '戰術', 'Скорость']) {
      assert.equal(stripDecoration(name), name);
    }
  });

  it('keeps a parenthetical that is part of the name', () => {
    // the abbreviation slot is upper-case only, so a real parenthetical does not look like one
    assert.equal(stripDecoration('Critical Chance (Special)'), 'Critical Chance (Special)');
    assert.equal(stripDecoration('[00FF4B]Protection Up (Stacking)[-]'), '[00FF4B]Protection Up (Stacking)[-]');
  });

  it('only strips a trailing abbreviation, never one in the middle of a name', () => {
    assert.equal(stripDecoration('[FFFFFF]Foo (BAR) (BAZ)[-]'), 'Foo (BAR)');
  });
});

describe('collectStatName', () => {
  it('records a stat name under its numeric id, decoration removed', () => {
    const langMap = {};

    assert.equal(collectStatName(langMap, 'UnitStat_Strength', '[00FF4B]Güç (GÜÇ)[-]'), '2');
    assert.deepEqual(langMap, { '2': 'Güç' });
  });

  it('ignores a key that does not name a stat', () => {
    const langMap = {};

    assert.equal(collectStatName(langMap, 'SquadManagementView_SquadUnitTitleLeader', 'Leader'), undefined);
    assert.deepEqual(langMap, {});
  });

  // Stat 4 was renamed Intelligence -> Tactics upstream and re-keyed with a _TU7 suffix. Both
  // comlink and the gamedata repository publish only the new key; a pinned local snapshot may
  // still carry the old one. Either has to resolve, or the stat comes back as the string "4".
  describe('a stat whose key was renamed upstream', () => {
    it('resolves the current key', () => {
      const langMap = {};

      collectStatName(langMap, 'UnitStat_Intelligence_TU7', 'Tactics');

      assert.deepEqual(langMap, { '4': 'Tactics' });
    });

    it('still resolves the old key, so a pinned snapshot keeps working', () => {
      const langMap = {};

      collectStatName(langMap, 'UnitStat_Intelligence', 'Intelligence');

      assert.deepEqual(langMap, { '4': 'Intelligence' });
    });

    it('prefers the canonical key over the alias whichever order they arrive in', () => {
      const aliasFirst = {};
      collectStatName(aliasFirst, 'UnitStat_Intelligence_TU7', 'Tactics');
      collectStatName(aliasFirst, 'UnitStat_Intelligence', 'Intelligence');

      const canonicalFirst = {};
      collectStatName(canonicalFirst, 'UnitStat_Intelligence', 'Intelligence');
      collectStatName(canonicalFirst, 'UnitStat_Intelligence_TU7', 'Tactics');

      assert.deepEqual(aliasFirst, { '4': 'Intelligence' });
      assert.deepEqual(canonicalFirst, { '4': 'Intelligence' });
    });
  });
});

describe('unnamedStats', () => {
  const allStatIDs = new Set(Object.keys(primaryNameKeys));

  it('reports nothing when every stat was named', () => {
    assert.deepEqual(unnamedStats(allStatIDs), []);
  });

  it('reports a stat that no language named, by key and id', () => {
    const named = new Set(allStatIDs);
    named.delete('4');

    assert.deepEqual(unnamedStats(named), ['UnitStat_Intelligence (stat 4)']);
  });

  it('says nothing about the stats that are expected to be absent', () => {
    // ids 0 and 59 have never appeared in localization and never reach unit output
    assert.deepEqual([...optionalStatIDs].sort(), ['0', '59']);

    const named = new Set(allStatIDs);
    optionalStatIDs.forEach(statID => named.delete(statID));

    assert.deepEqual(unnamedStats(named), []);
  });
});
