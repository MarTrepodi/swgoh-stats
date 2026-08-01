// What a localized stat name looks like, and how one is recorded.
//
// Every source decodes localization in its own way -- comlink serves pipe-delimited text, the
// gamedata repository serves keyed JSON -- but what they do with a key/value pair once they have
// it is identical, and getting it wrong is invisible until someone reads a stat name in a language
// nobody on the team speaks. So the rules live here, once, and the decoders call in.

const { localizationMap, aliasNameKeys, primaryNameKeys, optionalStatIDs } = require('./statEnums');

// Display decoration the game wraps some stat names in: a colour code, the name, an abbreviation
// in parentheses, and a reset. `[00FF4B]Сила (СИЛ)[-]` is the name "Сила".
//
// The pattern this replaced assumed whitespace before the parenthetical and a Latin-uppercase
// abbreviation inside it. Chinese, Japanese and Thai write no space there; Russian and Turkish
// abbreviate in Cyrillic and in Ü/Ç. So the decoration survived in five of the fourteen languages
// and went out through /api. `\s*` and `\p{Lu}` cover all of them.
//
// It stays deliberately narrow: both ends are anchored, and the abbreviation must be entirely
// upper-case letters. A stat named "Critical Chance (Special)" keeps its parenthetical, because
// over-stripping a real name is a worse failure than leaving markup on one.
const DECORATION = /^\[[0-9A-F]*\](.*?)\s*\((\p{Lu}+)\)\[-\]$/u;

const stripDecoration = (value) => value.replace(DECORATION, (match, name) => name);

// Records one decoded localization entry against the language map being built, if its key names a
// stat this service tracks. Returns the stat id it was recorded against, or undefined.
const collectStatName = (langMap, key, value) => {
  const statID = localizationMap[key];
  if (statID === undefined) return;

  // An alias never displaces the canonical key, so a snapshot old enough to carry both resolves
  // the same way whichever order its keys arrive in.
  if (aliasNameKeys.has(key) && langMap[statID] !== undefined) return;

  langMap[statID] = stripDecoration(value);
  return statID;
};

// Given the stat ids an update actually managed to name, the stats it should have named and did
// not -- as `nameKey (stat id)` strings, ready to log. An upstream rename shows up here and
// nowhere else: the stat quietly loses its name and /api returns it under its numeric id, which is
// exactly how the rename of stat 4 went unnoticed for a game version or more.
//
// Stats whose nameKey is marked optional in statEnumMap.json never appear in unit output and are
// expected to be absent. Reporting them would only teach operators to ignore this.
const unnamedStats = (namedStatIDs) => Object.entries(primaryNameKeys)
  .filter(([statID]) => !namedStatIDs.has(statID) && !optionalStatIDs.has(statID))
  .map(([statID, nameKey]) => `${nameKey} (stat ${statID})`);

module.exports = { stripDecoration, collectStatName, unnamedStats };
