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

const ComlinkSource = require('./comlinkSource');

const DEFAULT_SOURCE = 'comlink';

// Every name the configuration accepts. A name that is listed but not yet implemented is a
// recognised value that this version cannot serve, which is a different -- and more useful --
// error than a typo.
const SOURCE_NAMES = ['comlink', 'gamedata', 'local'];

const IMPLEMENTATIONS = {
  comlink: ComlinkSource
};

const resolveSourceName = (label, configured, sharedDefault) => {
  const requested = configured || sharedDefault || DEFAULT_SOURCE;
  const name = String(requested).trim().toLowerCase();

  if (!SOURCE_NAMES.includes(name)) {
    throw new Error(
      `Unknown ${label} source '${requested}'. Accepted values are: ${SOURCE_NAMES.join(', ')}.`
    );
  }

  return name;
};

const createSource = (label, name, options) => {
  const Implementation = IMPLEMENTATIONS[name];

  if (!Implementation) {
    throw new Error(
      `The '${name}' ${label} source is not available yet in this version of swgoh-stats. ` +
      `Currently implemented: ${Object.keys(IMPLEMENTATIONS).join(', ')}.`
    );
  }

  return new Implementation(options);
};

// Resolves both sources, or throws. Throwing is the point: a misconfigured source should stop the
// service at startup with a message naming what it accepts, rather than half-start and fail later
// against a live game update.
const createSources = (options = {}) => {
  const gameDataName = resolveSourceName('game data', options.gameDataSource, options.dataSource);
  const localizationName = resolveSourceName('localization', options.localizationSource, options.dataSource);

  const gameDataSource = createSource('game data', gameDataName, options);
  // When both kinds come from the same place they share one instance, so the common case makes
  // one client and one version check rather than two of each.
  const localizationSource = gameDataName === localizationName
    ? gameDataSource
    : createSource('localization', localizationName, options);

  return { gameDataSource, localizationSource };
};

module.exports = { createSources, SOURCE_NAMES, DEFAULT_SOURCE };
