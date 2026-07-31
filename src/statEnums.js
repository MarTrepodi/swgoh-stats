// The two indexes derived from statEnumMap.json.
//
// Both used to be built at the top of dataBuilder.js. They live here because they are needed on
// both sides of the source abstraction: `statEnum` by the game data build, `localizationMap` by
// every localization decoder and by the statEnum.json the service writes out.

const statEnumMap = require('./statEnumMap.json');

// tableKey (the id used in the game's mastery tables) -> stat id
const statEnum = {};
// nameKey (the localization key naming a stat) -> stat id
const localizationMap = {};

for (const [key, value] of Object.entries(statEnumMap)) {
  if (value.tableKey) {
    statEnum[value.tableKey] = key;
  }
  if (value.nameKey) {
    localizationMap[value.nameKey] = key;
  }
}

module.exports = { statEnum, localizationMap };
