// The interface every data source presents.
//
// A source answers three questions, and nothing else:
//
//   - what game data and localization versions are currently available
//   - give me the game data for a version, in built form
//   - give me the localization for a version, one language at a time
//
// The third is load-bearing rather than stylistic. Yielding one language at a time is how the
// memory budget is enforced structurally rather than by convention: a source physically cannot
// hold fourteen languages at once without going out of its way to do so. A source that cannot
// stream still presents this shape and decodes one language at a time internally.
//
// Everything else -- where the data is written, how versions are compared, when an update runs --
// belongs to DataBuilder and is the same whichever source is in use.

module.exports = class DataSource {
  constructor(name) {
    this.name = name;
  }

  // Resolves to { latestGamedataVersion, latestLocalizationBundleVersion }.
  // A source is expected to report both even when it only supplies one of them, because the
  // caller compares each against what it already has on disk.
  //
  // A source whose upstream publishes no version of its own -- a directory of files, say -- must
  // still report one, derived from the content it would serve. `contentVersion()` in
  // ../dataVersion exists for exactly that: it turns the bytes into a stable identity, so an
  // unchanged snapshot is not refetched and a changed one is noticed. Reporting nothing is not an
  // alternative to hashing; the caller reads a missing version as "upstream could not say" and
  // holds on to what it already has, so data behind a source that reports nothing never updates.
  // DataBuilder warns once per source and kind when that happens, so the omission is at least
  // audible rather than a silent decision never to refresh again.
  async getVersions() {
    throw new Error(`The ${this.name} data source cannot report available versions`);
  }

  // Resolves to game data in the shape the stat calculator consumes: the object with modSetData,
  // crTables, gpTables, gearData, relicData and unitData. A source whose upstream publishes raw
  // collections builds them; one whose upstream publishes built data returns it as-is.
  async getGameData(versionString) {
    throw new Error(`The ${this.name} data source cannot supply game data`);
  }

  // Async generator yielding { language, entries } once per language, where `language` is the
  // lower-cased locale token (eng_us) and `entries` maps stat id to localized stat name.
  // Implementations must not accumulate languages: yield each and let it go.
  //
  // A deployment may want only some of the languages its source offers, and is given the selection
  // as `languageSelection` at construction. Honouring it is a source's own business: the caller
  // drops anything it did not ask for regardless, so this is about not *fetching* what nobody
  // wants -- which is where the saving is, and which each source has to arrange for itself.
  async *getLocalization(versionString) {
    throw new Error(`The ${this.name} data source cannot supply localization`);
  }

  // Run once before an update fetches anything. Nothing is expected of a source here; it exists
  // so the comlink source can keep making the metadata and enums calls it has always made ahead
  // of an update, which the spec puts out of scope for removal.
  async prepareUpdate() {}

  // Anything about this source's configuration an operator should be told at startup, as ready-to
  // -log strings. `kinds` names which kinds of data this source was actually asked to supply, from
  // ../dataVersion's KINDS, so a setting is only warned about when it affects data this deployment
  // really fetches. Most sources have nothing to say; a warning that fires on a correct
  // configuration is worse than no warning, because it teaches operators to ignore the rest.
  warnings(kinds = []) {
    return [];
  }

  // How this source is named in the startup log.
  describe() {
    return this.name;
  }
};
