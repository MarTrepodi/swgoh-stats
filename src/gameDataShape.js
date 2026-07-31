// What already-built game data has to look like before this service will serve it.
//
// `buildData` produces this shape from swgoh-comlink's raw collections, and there the shape is
// guaranteed by the code that just made it. Every other source hands it over already built --
// swgoh-utils/gamedata publishes it that way, and a local snapshot is a copy of one or the other --
// and there nothing guarantees anything. The repository's copy is produced by a third party running
// its own build logic; it matches this service's today, and nothing enforces that it still will
// after an upstream game change the two handle differently.
//
// So it is checked on the way in. The alternative is not "no check", it is discovering the problem
// as a stat calculation that returns nonsense, or a request that throws deep inside the calculator
// on data that has already replaced the good data on disk.
//
// The check is deliberately cheap and deliberately shallow. It is looking for a payload that is
// truncated, half-uploaded, or structurally something else -- not auditing game content. Every
// condition below is one that would break the stat calculator outright, and each is one pass over
// data that is about to be walked anyway:
//
//   - the six sections the calculator reads are all present and are objects
//   - none of them is empty, which is what a partial upload looks like
//   - every `masteryModifierID` a unit names resolves to a `crTables` entry, which is the one
//     cross-section reference in the whole structure and so the one thing that can be internally
//     inconsistent while every section looks individually fine
//
// What it deliberately does not do is compare against a previous version. Game content grows every
// release -- 385 units to 410, 488 gear to 513 across two versions -- so anything shaped as "not too
// different from last time" would either fire on a normal update or be too loose to catch anything.

// The sections `buildData` emits and `statCalculator.setGameData` consumes. Extras are ignored:
// a source publishing something this service does not read is not a defect.
const SECTIONS = ['modSetData', 'crTables', 'gpTables', 'gearData', 'relicData', 'unitData'];

const isObject = (value) => !!value && typeof value === 'object' && !Array.isArray(value);

// Throws unless `data` is usable built game data. `description` names where it came from, because
// this message is the whole of what an operator gets: the update is about to be abandoned and the
// current data kept, and "the payload was rejected" without saying which payload or why is not
// something anyone can act on.
const assertBuiltGameData = (data, description) => {
  const reject = (detail) => {
    throw new Error(
      `The game data from ${description} is not usable and has been rejected: ${detail}. The data ` +
      `already in use is unaffected and the next update check will try again.`
    );
  };

  if (!isObject(data)) reject(`it is ${Array.isArray(data) ? 'an array' : typeof data} rather than an object`);

  const missing = SECTIONS.filter(section => !isObject(data[section]));
  if (missing.length > 0) reject(`it has no ${missing.join(', ')} section`);

  const empty = SECTIONS.filter(section => Object.keys(data[section]).length === 0);
  if (empty.length > 0) reject(`its ${empty.join(', ')} section is empty`);

  // The one reference that crosses sections, and so the one thing that can be broken while each
  // section looks complete on its own. A unit whose mastery table is missing computes wrong rather
  // than failing, which is the worst way for this to go unnoticed.
  for (const [baseID, unit] of Object.entries(data.unitData)) {
    if (!unit || !unit.masteryModifierID) continue;
    if (unit.masteryModifierID in data.crTables) continue;

    reject(`${baseID} names the mastery table ${unit.masteryModifierID}, which is not in crTables`);
  }
};

module.exports = { assertBuiltGameData, SECTIONS };
