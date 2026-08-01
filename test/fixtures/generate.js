// Regenerates the committed fixture directories from the bundled statCalcData.zip.
//
//   test/fixtures/statCalcData   this service's own layout, as it writes it into DATA_PATH
//   test/fixtures/gamedataClone  the same data in the layout a clone of swgoh-utils/gamedata has
//
// The first is a genuine slice of the data this service ships with -- same shape, same numbers, just
// fewer units and fewer languages so it stays reviewable. The second is that same slice re-published
// the way the community repository publishes it: game data inside a `{version, data}` envelope,
// localization as brotli-compressed `Loc_<LOCALE>.txt.json.br` keyed by name key, and an
// `allVersions.json` naming their versions. Deriving the second from the first is what lets a test
// assert that the two layouts produce identical output, since by construction they hold the same
// data.
//
// Both are committed, so this script only needs running when the bundled zip is refreshed (and the
// pinned expectations in the tests are re-checked against the new data).
//
//   node test/fixtures/generate.js

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const JSZip = require('jszip');

const { primaryNameKeys } = require('../../src/statEnums');

const ZIP_FILE = path.join(__dirname, '..', '..', 'src', 'statCalcData.zip');
const OUT_DIR = path.join(__dirname, 'statCalcData');
const CLONE_DIR = path.join(__dirname, 'gamedataClone');

// A character, two ships with crew (one capital), and the crew they need. Enough to exercise
// calcCharStats and calcShipStats without carrying 385 units.
const UNITS = [
  'JEDIKNIGHTLUKE',
  'MILLENNIUMFALCONEP7', // crew: REY, FINN
  'CAPITALFINALIZER',    // crew: GENERALHUX
];

// Two languages: one the default, one to select. Everything else is dropped so that a request for
// an unfetched language exercises the fallback.
const LANGUAGES = ['eng_us', 'ger_de'];

const writeJSON = (fileName, contents) => {
  fs.writeFileSync(path.join(OUT_DIR, `${fileName}.json`), `${JSON.stringify(contents, null, 2)}\n`, {encoding: 'utf8'});
};

// Localization keys this service has never heard of, which is what ~70,000 of the entries in a real
// file are. They exist so the scanner is reading a document rather than a handful of pairs, and so
// that the compressed fixture is not so small that streaming it is trivially the same as not.
const noise = (count) => {
  const entries = {};
  for (let i = 0; i < count; i++) entries[`SomeUiKey_${i}`] = `Some interface string number ${i}`;
  return entries;
};

const writeClone = (fileName, contents) => {
  const body = Buffer.from(`${JSON.stringify(contents, null, 2)}\n`, 'utf8');

  fs.writeFileSync(
    path.join(CLONE_DIR, fileName),
    fileName.endsWith('.br') ? zlib.brotliCompressSync(body) : body
  );
};

// The same slice of data, published the way swgoh-utils/gamedata publishes it.
const buildClone = (gameData, version, languages) => {
  fs.rmSync(CLONE_DIR, {recursive: true, force: true});
  fs.mkdirSync(CLONE_DIR, {recursive: true});

  // `{version, data}` around the same built game data. No buildData either side of this: the
  // repository publishes game data already built, which is what makes it a drop-in.
  writeClone('gameData.json', {version: version.game, data: gameData});

  const localizationNames = {};

  for (const language of languages) {
    const statNames = JSON.parse(fs.readFileSync(path.join(OUT_DIR, `${language}.json`), 'utf8'));
    // Back out of stat id to the name key the game publishes it under, which is what the repository's
    // files are keyed by. Round-tripped rather than invented, so whatever the two layouts produce is
    // provably the same data arriving two ways.
    const data = {...noise(200)};
    for (const [statID, name] of Object.entries(statNames)) data[primaryNameKeys[statID]] = name;

    const name = `Loc_${language.toUpperCase()}.txt.json.br`;
    localizationNames[name] = version.language;
    writeClone(name, {version: version.language, data: data});
  }

  // Published alongside the languages, matching the same name pattern, and deliberately never read:
  // it is a client-UI alias table with no stat name key in it. It is in the fixture so that skipping
  // it is a thing a test can observe rather than a thing the code claims.
  const keyMapping = 'Loc_Key_Mapping.txt.json.br';
  localizationNames[keyMapping] = version.language;
  writeClone(keyMapping, {
    version: version.language,
    data: {SquadManagementView_SquadUnitTitleLeader: '__UnitStat_Health', Format_Percent: '{0:N2}%'}
  });

  // A real clone holds ninety-nine files, and this one is the reason the layout is detected in the
  // order it is: `units_gas` is a locale token by shape, so a directory holding it would otherwise
  // look like this service's own layout with a language nobody has heard of.
  writeClone('units_gas.json', {version: version.game, data: {}});

  writeClone('allVersions.json', {
    gameVersion: version.game,
    localeVersion: version.language,
    assetVersion: '100043',
    'gameData.json': version.game,
    'units_gas.json': version.game,
    ...localizationNames
  });
};

const build = async () => {
  const zip = await JSZip.loadAsync(fs.readFileSync(ZIP_FILE));
  const gameData = JSON.parse(await zip.files['gameData.json'].async('text'));
  const version = JSON.parse(await zip.files['dataVersion.json'].async('text'));

  // pull in the crew of every requested ship
  const wanted = new Set(UNITS);
  for (const baseID of UNITS) {
    const unit = gameData.unitData[baseID];
    if (!unit) throw new Error(`${baseID} is not in the bundled game data`);
    (unit.crew || []).forEach(crewID => wanted.add(crewID));
  }

  const unitData = {};
  // preserve the bundled ordering so the fixture diffs cleanly against a refreshed zip
  for (const baseID of Object.keys(gameData.unitData)) {
    if (wanted.has(baseID)) unitData[baseID] = gameData.unitData[baseID];
  }

  // keep only the gear and relic definitions the retained units actually reference
  const gearIDs = new Set();
  const relicIDs = new Set();
  for (const unit of Object.values(unitData)) {
    for (const tier of Object.values(unit.gearLvl || {})) {
      (tier.gear || []).forEach(gearID => gearIDs.add(gearID));
    }
    Object.values(unit.relic || {}).forEach(relicID => relicIDs.add(relicID));
  }

  const subset = (source, keep) => Object.fromEntries(Object.entries(source).filter(([key]) => keep.has(key)));

  fs.mkdirSync(OUT_DIR, {recursive: true});

  const built = {
    modSetData: gameData.modSetData,
    crTables: gameData.crTables,
    gpTables: gameData.gpTables,
    gearData: subset(gameData.gearData, gearIDs),
    relicData: subset(gameData.relicData, relicIDs),
    unitData: unitData
  };

  writeJSON('gameData', built);

  writeJSON('dataVersion', {
    game: version.game,
    language: version.language,
    languages: LANGUAGES
  });

  writeJSON('statEnum', JSON.parse(await zip.files['statEnum.json'].async('text')));

  for (const language of LANGUAGES) {
    writeJSON(language, JSON.parse(await zip.files[`${language}.json`].async('text')));
  }

  console.log(`Wrote ${Object.keys(unitData).length} units, ${gearIDs.size} gear and ${relicIDs.size} relic definitions to ${OUT_DIR}`);

  buildClone(built, version, LANGUAGES);

  console.log(`Wrote the same data in the swgoh-utils/gamedata layout to ${CLONE_DIR}`);
};

build().catch(error => {
  console.error(error);
  process.exit(1);
});
