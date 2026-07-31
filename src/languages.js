// Which languages this deployment fetches, and which one answers a request that names none.
//
// Every update has always pulled all fourteen languages, whether or not anyone ever asks for
// thirteen of them. `LANGUAGES` lets an operator name the ones they actually serve; leaving it
// unset means every language the source offers, which is what has always happened and what must
// keep happening for a deployment that changes nothing.
//
// Three rules here are load-bearing:
//
//   - **The default language is always fetched.** It is what `/api` answers with when a request
//     names no language, or names one this deployment did not fetch. Excluding it would leave the
//     fallback pointing at a file that does not exist, so an operator who excludes it gets it back
//     anyway and is told why.
//   - **Configured languages are never validated against a list.** swgoh-comlink's own error
//     message advertises seventeen locales -- it omits four that demonstrably work and adds seven
//     this service has never seen -- and the set genuinely differs per source. The only honest
//     validation is to attempt the fetch and report what succeeded. What *is* checked here is the
//     shape of the token, because a language name reaches the filesystem as `<language>.json`.
//   - **Narrowing is not a reason to fetch, widening is.** The set is compared against the one
//     recorded on disk in ../dataVersion, because a widened set is new work even though the
//     localization version upstream has not moved an inch.

// The fallback language, and the one this service has hardcoded in two places since it was
// written. It stays the default so that a deployment setting neither variable behaves exactly as
// it always has.
const DEFAULT_LANGUAGE = 'eng_us';

// Locale tokens are `<language>_<region>`, lower-cased: eng_us, chs_cn, spa_xm. This is a shape
// check and deliberately not a membership test -- a locale this service has never seen is allowed
// through to the source, which is the only thing that can really say whether it exists. It does
// mean a configured language cannot be a path: these names are interpolated into `<name>.json` and
// read out of DATA_PATH.
const LANGUAGE_TOKEN = /^[a-z]{2,8}_[a-z0-9]{2,8}$/;

const normalize = (value) => String(value).trim().toLowerCase();

// Whether a name is shaped like a language name. Exported because a directory of files has nothing
// but the file names to go on when deciding which of them are languages, and that decision has to
// be the same one made about a configured name -- otherwise a locale this service would happily
// fetch is one it would not recognise sitting on disk.
const isLanguageName = (value) => LANGUAGE_TOKEN.test(normalize(value));

const validate = (variable, value) => {
  if (!LANGUAGE_TOKEN.test(value)) {
    throw new Error(
      `'${value}' in ${variable} is not a language name. Languages are locale tokens like ` +
      `eng_us or chs_cn, and are matched case-insensitively.`
    );
  }

  return value;
};

// An unset variable and an empty one mean the same thing -- an env file carrying `LANGUAGES=` is
// not asking for zero languages -- so both read as "every language the source offers".
const parseList = (value) => {
  if (value === undefined || value === null) return null;

  const names = String(value).split(',').map(normalize).filter(Boolean);
  if (names.length === 0) return null;

  return names.map(name => validate('LANGUAGES', name));
};

class LanguageSelection {
  constructor({ languages, defaultLanguage } = {}) {
    const configuredDefault = defaultLanguage === undefined || defaultLanguage === null || normalize(defaultLanguage) === ''
      ? DEFAULT_LANGUAGE
      : normalize(defaultLanguage);

    this.defaultLanguage = validate('DEFAULT_LANGUAGE', configuredDefault);

    const configured = parseList(languages);

    // Recorded so the operator can be told, once, at startup. Being excluded changes nothing about
    // what gets fetched -- the default is fetched either way -- so this is only ever a warning.
    this.excludesDefault = !!configured && !configured.includes(this.defaultLanguage);

    // The default goes first so that the language every request can fall back to is on disk before
    // any other is attempted. `null` means no subset was configured at all, which is not the same
    // as a subset that happens to list everything: it is the standing instruction to take whatever
    // the source offers, including languages added upstream after this was configured.
    this.requested = configured ? [...new Set([this.defaultLanguage, ...configured])] : null;
  }

  // Whether every language the source offers is wanted, which is the unconfigured default.
  get all() {
    return this.requested === null;
  }

  includes(language) {
    return this.all || this.requested.includes(normalize(language));
  }

  // Of the languages actually produced by the last update, the ones this deployment is configured
  // to serve. Narrowing leaves the now-unwanted files on disk -- they are stale rather than
  // sensitive -- but they stop being selectable through /api the moment the configuration changes,
  // without waiting for an update to remove them.
  available(produced = []) {
    return this.all ? produced : produced.filter(language => this.includes(language));
  }

  describe() {
    return this.all
      ? `every language the source offers, answering to ${this.defaultLanguage} by default`
      : `${this.requested.join(', ')}, answering to ${this.defaultLanguage} by default`;
  }

  // Said once at startup, not per update. An operator who has excluded the language their own API
  // falls back to has almost certainly mistaken what LANGUAGES does, and the symptom otherwise is
  // a stat name in the wrong language months later.
  warnings() {
    if (!this.excludesDefault) return [];

    return [
      `DEFAULT_LANGUAGE is ${this.defaultLanguage}, which LANGUAGES does not list. It is fetched ` +
      `anyway: it is what /api answers with when a request names no language, or names one this ` +
      `deployment did not fetch, so excluding it would leave that fallback with no file to read. ` +
      `List it in LANGUAGES to silence this, or set DEFAULT_LANGUAGE to a language you do fetch.`
    ];
  }
}

module.exports = { LanguageSelection, DEFAULT_LANGUAGE, isLanguageName };
