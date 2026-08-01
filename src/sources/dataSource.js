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
// hold fourteen languages at once without going out of its way to do so. Yielding is not on its
// own enough, though -- a source that downloads all fourteen and then yields them one by one has
// held all fourteen, however tidy the generator looks -- so each source fetches per language as
// well, which for swgoh-comlink means one request per locale rather than one bundle.
//
// One qualification, stated plainly rather than glossed: an swgoh-comlink old enough to refuse a
// locale-suffixed bundle id leaves that source no choice but the single request it has always
// made, and there every language's compressed bytes are resident at once. That fallback is the
// only path in this service where that is still true, it is logged when it happens, and it costs
// a localization phase peaking at 288-336 MB rather than 145-147 MB -- measured, both ways, by
// scripts/memory-test.sh.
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

  // Run once at startup, before anything is read or served, and expected to throw if this source
  // cannot work at all. `kinds` names which kinds of data it was actually asked to supply, from
  // ../dataVersion's KINDS, so nothing is checked that this deployment does not use.
  //
  // Only a source with input of its own has anything to do here. A source over the network is
  // reachable or it is not, and that is a condition of the moment rather than of the configuration:
  // refusing to start because a host was down would turn every blip into an outage, when the
  // established answer is to keep serving what is on disk and retry. A source reading a directory
  // is the opposite case -- the directory is either usable or it is a configuration mistake, it will
  // not become usable by itself, and an operator is standing right there at startup. So unusable
  // input stops the service here and is merely logged from here on.
  async validate(kinds = []) {}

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
