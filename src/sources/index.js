// Turns configuration into the two data sources DataBuilder uses.
//
// Selection is per data-kind with a shared default, because game data and localization have
// independent versions and an operator may legitimately want them from different places -- a
// comlink they trust for game data, community-published localization, or the reverse:
//
//   DATA_SOURCE          the default for both
//   GAME_DATA_SOURCE     game data only, defaulting to DATA_SOURCE
//   LOCALIZATION_SOURCE  localization only, defaulting to DATA_SOURCE
//
// Precedence is explicit configuration only. There is deliberately no automatic failover between
// sources on error: a service that silently switches data sources is harder to reason about than
// one that fails visibly. An unreachable source means the service keeps serving what it already
// has and retries on the next interval, which is what it has always done.
//
// A source can be able to supply one kind of data and not the other, and that is checked here, at
// startup, rather than discovered part way through an update months later. Nothing in this release
// is in that position -- every one of the three names below runs the service end to end, on its own
// or paired with either of the others -- but the check stays, because a recognised name that this
// version cannot serve is a different, and far more useful, error than a typo.

const ComlinkSource = require('./comlinkSource');
const GamedataSource = require('./gamedataSource');
const LocalSource = require('./localSource');
const { KINDS } = require('../dataVersion');

const DEFAULT_SOURCE = 'comlink';

// Every name the configuration accepts. A name that is listed but not yet implemented is a
// recognised value that this version cannot serve, which is a different -- and more useful --
// error than a typo.
const SOURCE_NAMES = ['comlink', 'gamedata', 'local'];

const IMPLEMENTATIONS = {
  comlink: { source: ComlinkSource, kinds: [KINDS.GAME_DATA, KINDS.LOCALIZATION] },
  gamedata: { source: GamedataSource, kinds: [KINDS.GAME_DATA, KINDS.LOCALIZATION] },
  local: { source: LocalSource, kinds: [KINDS.GAME_DATA, KINDS.LOCALIZATION] }
};

// How each kind of data is talked about in an error an operator has to act on: what it is called,
// and which variable they would change.
const SELECTORS = {
  [KINDS.GAME_DATA]: { label: 'game data', variable: 'GAME_DATA_SOURCE' },
  [KINDS.LOCALIZATION]: { label: 'localization', variable: 'LOCALIZATION_SOURCE' }
};

const supporting = (kind) => Object.entries(IMPLEMENTATIONS)
  .filter(([, implementation]) => implementation.kinds.includes(kind))
  .map(([name]) => name);

// Which variable actually chose a source, as well as which source. `DATA_SOURCE=gamedata` and
// `LOCALIZATION_SOURCE=gamedata` are the same value arriving two different ways, and telling an
// operator to change a variable they never set is not help.
const resolveSourceName = (kind, configured, sharedDefault) => {
  const { label, variable } = SELECTORS[kind];
  const requested = configured || sharedDefault || DEFAULT_SOURCE;
  const name = String(requested).trim().toLowerCase();

  if (!SOURCE_NAMES.includes(name)) {
    throw new Error(
      `Unknown ${label} source '${requested}'. Accepted values are: ${SOURCE_NAMES.join(', ')}.`
    );
  }

  const implementation = IMPLEMENTATIONS[name];

  if (!implementation) {
    throw new Error(
      `The '${name}' ${label} source is not available yet in this version of swgoh-stats. ` +
      `Currently implemented: ${Object.keys(IMPLEMENTATIONS).join(', ')}.`
    );
  }

  // Selected for a kind it cannot supply. Said at startup and said with the fix in it, because the
  // shape this arrives in is almost always `DATA_SOURCE=gamedata` -- one variable moving both kinds
  // at once, where only one of them can move.
  if (!implementation.kinds.includes(kind)) {
    throw new Error(
      `The '${name}' source does not supply ${label} in this version of swgoh-stats, and ` +
      `${configured ? variable : 'DATA_SOURCE'} selects it for exactly that. Set ` +
      `${variable}=${supporting(kind)[0]} to leave ${label} where it is while '${name}' supplies ` +
      `the rest. Sources that supply ${label}: ${supporting(kind).join(', ')}.`
    );
  }

  return name;
};

// Resolves both sources, or throws. Throwing is the point: a misconfigured source should stop the
// service at startup with a message naming what it accepts, rather than half-start and fail later
// against a live game update.
const createSources = (options = {}) => {
  const gameDataName = resolveSourceName(KINDS.GAME_DATA, options.gameDataSource, options.dataSource);
  const localizationName = resolveSourceName(KINDS.LOCALIZATION, options.localizationSource, options.dataSource);

  const both = gameDataName === localizationName;

  // Which kinds each source was selected for, handed to it at construction. Most sources have no
  // use for it -- they answer whatever they are asked -- but a source reading a directory has to
  // know whether the language files in it are its business before it can decide that a half-written
  // one means the game data beside it should not be adopted either.
  const kindsFor = (isGameData) => both
    ? [KINDS.GAME_DATA, KINDS.LOCALIZATION]
    : [isGameData ? KINDS.GAME_DATA : KINDS.LOCALIZATION];

  const gameDataSource = new IMPLEMENTATIONS[gameDataName].source({ ...options, kinds: kindsFor(true) });
  // When both kinds come from the same place they share one instance, so the common case makes
  // one client and one version check rather than two of each.
  const localizationSource = both
    ? gameDataSource
    : new IMPLEMENTATIONS[localizationName].source({ ...options, kinds: kindsFor(false) });

  return { gameDataSource, localizationSource };
};

module.exports = { createSources, SOURCE_NAMES, DEFAULT_SOURCE };
