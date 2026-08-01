// What this service records about the data it has on disk, and the rules that decide whether that
// data is out of date.
//
// The record lives at `<DATA_PATH>/dataVersion.json` and is served statically, so its shape is
// something operators and other tools read. It has always carried the game data version, the
// localization version and the languages present; it now also carries which source produced each
// kind of data, so that a data set written by one source and read back after the operator switched
// sources is recognisable for what it is.
//
// Three rules here are load-bearing, and none of them is obvious from the code alone:
//
//   - **Game data and localization are decided separately.** Their versions genuinely move
//     independently upstream, so an update that bumps only the game version must do no
//     localization work at all. That is one of the two largest memory savings available.
//   - **A field that is absent means unknown, and unknown never forces an update.** Every
//     deployment upgrading into this release has a record written by an older one, without the
//     source fields. Treating that as a mismatch would fire a full update on first boot for every
//     one of them, which is precisely the out-of-memory event this work exists to prevent.
//   - **A version the source could not report is not a reason to refetch.** Comparing a recorded
//     version against nothing must leave the data alone, or a source having a bad minute turns
//     into a full update on every poll.
//   - **A widened language set is out-of-date data at an unchanged version.** Localization is the
//     one kind of data whose contents depend on configuration as well as on upstream, so the record
//     carries the set that was configured when it was written. Without that, an operator who adds a
//     language would be told the version is unchanged and never receive it.
//   - **Deciding that data is already current is itself a finding about that data.** It says the
//     configured source would have served exactly what is on disk, which is the only thing that can
//     retire the `bundled` stamp on a deployment whose bundle happens to be current -- no update
//     runs to retire it. So the decision carries that fact out to its caller rather than
//     discarding it.

const { createHash } = require('crypto');

// The two kinds of data this service tracks, each versioned and sourced on its own.
const KINDS = {
  GAME_DATA: 'gameData',
  LOCALIZATION: 'localization'
};

// Which field of the record holds what, per kind. The version field names are the ones the record
// has always used -- `game` and `language` -- so a file written by any previous release stays
// readable, and any tool reading it keeps working.
//
// Localization carries one field more than game data: which languages were *configured* when it was
// fetched, as opposed to `languages`, which is what that fetch actually produced. Only the former
// can answer "has the operator asked for something new since", and it is deliberately absent when
// every language was wanted, so that a deployment which configures no subset writes exactly the
// record it has always written.
const FIELDS = {
  [KINDS.GAME_DATA]: { version: 'game', source: 'gameSource', label: 'Game data' },
  [KINDS.LOCALIZATION]: {
    version: 'language',
    source: 'languageSource',
    configured: 'languagesConfigured',
    label: 'Localization'
  }
};

const CONTENT_VERSION_PREFIX = 'content:';

// The name the record uses for data that came out of the zip baked into the image. It is
// deliberately not one of the selectable source names in ./sources -- an operator cannot ask for
// the bundle, it is only ever the cold-start fallback -- but the record has to be able to say that
// is where the data came from, or a deployment stuck on bundled data looks exactly like one that
// updated successfully. It is what makes the startup warning survive a restart.
const BUNDLED_SOURCE = 'bundled';

// Version strings arrive from three places -- comlink, the gamedata repository, a hash of files on
// disk -- and only ever need to answer "is this the same one". Anything that is not a string is not
// a version, which is how a missing field stays distinguishable from a differing one.
const isSameVersion = (a, b) => typeof a === 'string' && typeof b === 'string' && a.localeCompare(b) === 0;

// An identity for data whose source publishes no version of its own -- a directory of files, say.
// Hashing what is actually there means an unchanged snapshot is not refetched and a changed one is
// detected, which is the whole point of a version string and the one thing such a source cannot
// otherwise provide.
//
// Parts are hashed in the order given, so a caller must feed them deterministically -- file names
// sorted, and each name hashed alongside its contents -- or the same snapshot identifies
// differently on each read and every poll becomes an update.
const contentVersion = (...parts) => {
  const hash = createHash('sha256');
  for (const part of parts) hash.update(part);

  // 22 base64url characters is 132 bits, which is plenty to tell two snapshots apart, and reads
  // like the version tails the game itself publishes.
  return `${CONTENT_VERSION_PREFIX}${hash.digest('base64url').slice(0, 22)}`;
};

const isContentVersion = (version) => typeof version === 'string' && version.startsWith(CONTENT_VERSION_PREFIX);

// How the configured set of languages has widened since the data on disk was fetched, phrased for
// the log, or undefined if it has not widened.
//
// `requested` is the set configured now: an array, or **null** for "every language the source
// offers". Leaving it off entirely is a third thing -- a caller not asking this question at all --
// and answers "not widened", so that forgetting to pass it costs a missed widening rather than a
// full localization update on every poll.
//
// Widening is the only configuration change that is a reason to fetch. Narrowing is not: the files
// are already there, and they simply stop being offered. Nor is a record that never said what was
// configured, which covers both a record written by an earlier release and one written by a
// deployment that wanted everything -- neither can have been widened away from, and reading either
// as a change would fire a full localization update on first boot after an upgrade.
const widenedLanguages = (record = {}, requested) => {
  if (requested === undefined) return undefined;

  const recorded = record[FIELDS[KINDS.LOCALIZATION].configured];

  if (!Array.isArray(recorded)) return undefined;

  if (!requested) return `every language the source offers is now configured, not just ${recorded.join(', ')}`;

  const added = requested.filter(language => !recorded.includes(language));

  return added.length > 0 ? `${added.join(', ')} added to the configured languages` : undefined;
};

// Records the set of languages an update was configured to fetch, so the next check can tell a
// widened configuration from an unchanged one. Removed rather than emptied when everything is
// wanted, because absent already means exactly that and a deployment that configures nothing should
// not start writing a field it does not need.
const markLanguages = (record, requested) => {
  const field = FIELDS[KINDS.LOCALIZATION].configured;

  if (requested) record[field] = [...requested];
  else delete record[field];

  return record;
};

// Decides whether one kind of data needs fetching, and says why either way. The reason is not
// decoration: an operator watching the log needs to see a localization pass being skipped rather
// than silently repeated, and "skipped because it is already at this version" is the only way to
// tell that from "skipped because something went wrong".
//
// Returns `{ update, reason }`, and on the two outcomes that compared a recorded version against an
// equal one from the source, `confirms` -- the name of the source that has just vouched for what is
// on disk. See `markConfirmed`.
const needsUpdate = (record = {}, kind, { version, source, languages, force = false } = {}) => {
  const field = FIELDS[kind];

  if (!field) throw new Error(`Unknown kind of data '${kind}'`);

  const recordedVersion = record[field.version];
  const recordedSource = record[field.source];

  if (force) return { update: true, reason: `${field.label} update forced` };

  // Nothing on disk for this kind at all: a fresh DATA_PATH, or a record from before this kind was
  // tracked. Fetch it.
  if (!recordedVersion) return { update: true, reason: `no ${field.label.toLowerCase()} version recorded yet` };

  // The source could not say what is available. Keeping what we have is the safe answer -- a check
  // that fails should cost freshness, not availability -- and refetching every poll because a
  // version string went missing is the expensive mistake this whole effort is about.
  if (!version) {
    return { update: false, reason: `no ${field.label.toLowerCase()} version available; keeping ${recordedVersion}` };
  }

  if (!isSameVersion(recordedVersion, version)) {
    return { update: true, reason: `${field.label} ${recordedVersion} -> ${version}` };
  }

  // The version is unchanged, but for localization that is not the whole question: an operator who
  // adds a language has asked for data that has never been fetched, and upstream has no reason to
  // publish a new version to say so. Only the kind whose FIELDS entry names a configured set can
  // widen, which today is localization alone.
  const widened = field.configured && widenedLanguages(record, languages);
  if (widened) {
    return { update: true, reason: `${field.label} is at ${recordedVersion}, but ${widened}` };
  }

  // A source change on its own is deliberately not an update trigger. Game data versions from
  // swgoh-comlink and from swgoh-utils/gamedata are byte-identical, so an operator moving between
  // them has the same data under the same version and refetching it would buy nothing. Where two
  // sources genuinely disagree about what a version means, their version strings differ and the
  // comparison above has already caught it. Worth saying out loud, though, because "my data came
  // from the source I just switched away from" is otherwise invisible.
  if (recordedSource && source && recordedSource !== source) {
    return {
      update: false,
      confirms: source,
      reason: `${field.label} already at ${recordedVersion}, produced by ${recordedSource} rather than the configured ${source}`
    };
  }

  return { update: false, confirms: source, reason: `${field.label} already at ${recordedVersion}` };
};

// Corrects a record that still names the bundle as the source of data the configured source has
// since said is current. `_unzipGameData` stamps BUNDLED_SOURCE onto both kinds so that a restart
// can still tell the data came out of the image, and `markUpdated` clears it -- but only for a kind
// that actually updated. A bundle that is already at the version the source reports never updates,
// so nothing would ever clear it, and the deployment would warn about stale bundled data on every
// restart for as long as that version held. Since the versions are equal the data is the data that
// source would have served, and the record should say so.
//
// Only a version the source actually reported can do this: a source that reported nothing has
// confirmed nothing, and `needsUpdate` leaves `confirms` off that decision accordingly.
//
// Returns whether the record changed, because the caller has to know to write it back out.
const markConfirmed = (record, kind, decision = {}) => {
  const field = FIELDS[kind];

  if (!field) throw new Error(`Unknown kind of data '${kind}'`);

  if (!decision.confirms) return false;
  if (record[field.source] !== BUNDLED_SOURCE) return false;

  record[field.source] = decision.confirms;

  return true;
};

// Records what an update just produced. Only the kind that was updated is touched, so a record
// written by an older release gains its source field as and when that kind is actually fetched,
// rather than being back-filled with a source that may not have produced it.
const markUpdated = (record, kind, { version, source }) => {
  const field = FIELDS[kind];

  if (!field) throw new Error(`Unknown kind of data '${kind}'`);

  record[field.version] = version;
  if (source) record[field.source] = source;

  return record;
};

module.exports = {
  KINDS,
  FIELDS,
  BUNDLED_SOURCE,
  needsUpdate,
  markUpdated,
  markConfirmed,
  markLanguages,
  widenedLanguages,
  contentVersion,
  isContentVersion,
  isSameVersion
};
