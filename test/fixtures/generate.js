// Regenerates test/fixtures/statCalcData from the bundled statCalcData.zip.
//
// The fixture is a genuine slice of the data this service ships with -- same shape, same numbers,
// just fewer units and fewer languages so it stays reviewable. It is committed, so this script only
// needs running when the bundled zip is refreshed (and the pinned expectations in the tests are
// re-checked against the new data).
//
//   node test/fixtures/generate.js

const fs = require('fs');
const path = require('path');
const JSZip = require('jszip');

const ZIP_FILE = path.join(__dirname, '..', '..', 'src', 'statCalcData.zip');
const OUT_DIR = path.join(__dirname, 'statCalcData');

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

  writeJSON('gameData', {
    modSetData: gameData.modSetData,
    crTables: gameData.crTables,
    gpTables: gameData.gpTables,
    gearData: subset(gameData.gearData, gearIDs),
    relicData: subset(gameData.relicData, relicIDs),
    unitData: unitData
  });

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
};

build().catch(error => {
  console.error(error);
  process.exit(1);
});
