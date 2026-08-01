// The indexes derived from statEnumMap.json.
//
// They used to be built at the top of dataBuilder.js. They live here because they are needed on
// both sides of the source abstraction: `statEnum` by the game data build, `localizationMap` by
// every localization decoder and by the statEnum.json the service writes out.

const statEnumMap = require('./statEnumMap.json');

// tableKey (the id used in the game's mastery tables) -> stat id
const statEnum = {};
// every accepted nameKey (the localization key naming a stat) -> stat id
const localizationMap = {};
// stat id -> the one nameKey this service considers canonical for it. This is what statEnum.json
// is written from, so the `enums` flag keeps naming a stat the same way across a rename upstream.
const primaryNameKeys = {};
// nameKeys accepted only for compatibility. Upstream renames a stat's key from time to time, and a
// local snapshot (or a comlink that has not caught up) may still be publishing the old one, so both
// are accepted -- but the alias must never displace the canonical key when a file carries both.
const aliasNameKeys = new Set();
// stat ids whose nameKey is not expected to appear in localization data at all. They exist in the
// map for completeness and never reach unit output, so an update must not warn about them.
const optionalStatIDs = new Set();

for (const [key, value] of Object.entries(statEnumMap)) {
  if (value.tableKey) {
    statEnum[value.tableKey] = key;
  }
  if (value.nameKey) {
    localizationMap[value.nameKey] = key;
    primaryNameKeys[key] = value.nameKey;
  }
  for (const altNameKey of value.altNameKeys || []) {
    localizationMap[altNameKey] = key;
    aliasNameKeys.add(altNameKey);
  }
  if (value.nameKeyOptional) {
    optionalStatIDs.add(key);
  }
}

module.exports = { statEnum, localizationMap, primaryNameKeys, aliasNameKeys, optionalStatIDs };
