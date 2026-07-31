// The two directory layouts `LOCAL_DATA_PATH` accepts, and how a directory says which one it is in.
//
// An operator pointing this service at a directory got that directory from one of two places, and
// both have to work untouched:
//
//   - **A copy of a working deployment's `DATA_PATH`** -- this service's own output. `gameData.json`
//     in built form, one `<language>.json` per language, and the `dataVersion.json` it writes
//     alongside them.
//   - **A clone of swgoh-utils/gamedata** -- `git clone`, and nothing else. `gameData.json` inside a
//     `{version, data}` envelope, fourteen brotli-compressed `Loc_<LOCALE>.txt.json.br`, and
//     `allVersions.json`.
//
// The second is what makes pinning and air-gapping practical rather than theoretical. Recovering
// from a bad upstream release is "clone at a known-good commit, point at it, restart"; running with
// no egress is "clone elsewhere, copy the directory in". Both collapse if the operator first has to
// reshape the data, so nothing here asks them to.
//
// **Which layout a directory is in is read out of the directory, not out of the configuration.** An
// operator should not have to tell this service something it can see for itself, and a variable that
// can disagree with the files is a variable that eventually will.
//
// The detection is precedence rather than a vote, and the order is load-bearing. `allVersions.json`
// and `Loc_<LOCALE>.txt.json[.br]` are names this service never writes and nothing else produces, so
// finding one settles the question. This service's own markers are weaker -- `<locale>.json` is a
// name *shape*, and a real clone of the repository publishes `units_gas.json`, which is that shape
// exactly. Asking the strong question first is what stops a genuine clone matching both at once.
//
// A directory that identifies neither, or identifies one and is then missing something that layout
// requires, is refused with a message naming what was found and what was expected -- see
// `_rejectLayout` in ./localSource. "Unrecognised data directory" sends an operator hunting; "holds
// a clone of the swgoh-utils/gamedata repository but no game data file" does not.

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const { assertBuiltGameData } = require('../gameDataShape');
const { KINDS, FIELDS, isSameVersion } = require('../dataVersion');
const { isLanguageName } = require('../languages');
const {
  MANIFEST_FILE,
  BROTLI_SUFFIX,
  GAME_DATA_FILE,
  LOCALIZATION_FILE,
  localizationFiles,
  isEnvelope,
  scanLocalization
} = require('./gamedataFiles');

// This service's own names. `gameData.json` is the one file both layouts have, which is exactly why
// it is never a marker for either of them.
const NATIVE_GAME_DATA_FILE = 'gameData.json';
const NATIVE_VERSION_FILE = 'dataVersion.json';
const JSON_SUFFIX = '.json';

// What the brotli decode was measured at: enough that the decoder is not called per handful of
// bytes, small enough that what is resident stays a rounding error against the ~30 MB a language
// decodes to.
const CHUNK_SIZE = 64 * 1024;

// How many offending keys a rejection message lists before it stops. A file that is wholly the wrong
// shape has every key wrong, and sixty of them in a log line buries the sentence that says which
// file it was.
const LISTED_KEYS = 5;

// How many file names an error quotes. A clone of the repository holds ninety-nine files and this
// service's own directory holds sixteen; a log line that names all of them is a log line nobody
// reads to the end.
const LISTED_NAMES = 4;

const listing = (names) => {
  const listed = names.slice(0, LISTED_NAMES);
  const remainder = names.length - listed.length;

  if (listed.length === 0) return 'nothing';

  return `${listed.join(', ')}${remainder > 0 ? `, and ${remainder} more` : ''}`;
};

// Both names published at once is what a migration looks like, and the compressed one is the one
// that survived the last two.
const preferBrotli = (names) => names.find(name => name.endsWith(BROTLI_SUFFIX)) || names[0];

// What both layouts do the same way: read a file that may or may not be brotli-compressed, and
// refuse it in one voice when it cannot be used.
class Layout {
  // `reject(name, detail)` belongs to the source rather than to the layout, because what a rejection
  // means -- stop the service, or cost an interval -- depends on whether startup has finished, which
  // is not a layout's business.
  constructor({ path: directory, reject }) {
    this.path = directory;
    this.reject = reject;
  }

  // A file as a stream of plain bytes, with its own compression taken off if its name says it has
  // any. Streaming is the whole memory story on a clone of the repository: the language files there
  // decode to 12-30 MB each and this service wants about a hundred keys out of them.
  _open(name) {
    const stream = fs.createReadStream(path.join(this.path, name), { highWaterMark: CHUNK_SIZE });

    if (!name.endsWith(BROTLI_SUFFIX)) return stream;

    const decoded = stream.pipe(zlib.createBrotliDecompress({ chunkSize: CHUNK_SIZE }));

    // `pipe` does not forward errors. Without this, a file truncated mid-copy emits an error on a
    // stream nobody is listening to, which takes the whole process down rather than failing one
    // update -- the opposite of "a bad update costs freshness, not availability".
    stream.on('error', (error) => decoded.destroy(error));

    return decoded;
  }

  async _readText(name) {
    if (!name.endsWith(BROTLI_SUFFIX)) {
      return fs.promises.readFile(path.join(this.path, name), { encoding: 'utf8' });
    }

    const chunks = [];
    for await (const chunk of this._open(name)) chunks.push(chunk);

    return Buffer.concat(chunks).toString('utf8');
  }

  async _readJSON(name) {
    try {
      return JSON.parse(await this._readText(name));
    } catch (error) {
      this.reject(name, error.message);
    }
  }

  async _readJSONObject(name) {
    const contents = await this._readJSON(name);

    if (!contents || typeof contents !== 'object' || Array.isArray(contents)) {
      this.reject(name, `it is ${Array.isArray(contents) ? 'an array' : typeof contents} rather than an object`);
    }

    return contents;
  }
}

// A copy of a working deployment's DATA_PATH: what this service writes, read back.
class NativeLayout extends Layout {
  static label() {
    return `this service's own layout`;
  }

  static expects() {
    return `gameData.json holding game data in built form, one <language>.json per language mapping ` +
      `stat id to localized stat name, and an optional dataVersion.json -- exactly what this service ` +
      `writes into DATA_PATH`;
  }

  // What in this directory says it is in this layout. Deliberately not `gameData.json`, which both
  // layouts have and which therefore identifies neither.
  static markers(names) {
    return names.filter(name => name === NATIVE_VERSION_FILE || NativeLayout.isLanguageFile(name));
  }

  // Which files are languages is decided by the shape of their names, using the same rule
  // ../languages applies to a configured one. gameData.json, dataVersion.json and statEnum.json are
  // not locale tokens and fall out without needing to be listed, and so does anything else an
  // operator happens to keep in the directory.
  static isLanguageFile(name) {
    return name.endsWith(JSON_SUFFIX) && isLanguageName(name.slice(0, -JSON_SUFFIX.length));
  }

  async inspect({ names, identify }) {
    const declared = names.includes(NATIVE_VERSION_FILE) ? await this._readJSONObject(NATIVE_VERSION_FILE) : {};
    const languages = [];

    for (const name of names.filter(NativeLayout.isLanguageFile)) {
      languages.push({
        language: name.slice(0, -JSON_SUFFIX.length).toLowerCase(),
        name: name,
        identity: await identify(name)
      });
    }

    return {
      declared: {
        [KINDS.GAME_DATA]: String(declared[FIELDS[KINDS.GAME_DATA].version] || ''),
        [KINDS.LOCALIZATION]: String(declared[FIELDS[KINDS.LOCALIZATION].version] || '')
      },
      gameData: names.includes(NATIVE_GAME_DATA_FILE)
        ? { name: NATIVE_GAME_DATA_FILE, identity: await identify(NATIVE_GAME_DATA_FILE) }
        : undefined,
      languages: languages
    };
  }

  // Already-built game data, checked before it is handed over. The check is ../gameDataShape's, the
  // same one the gamedata repository's payload gets, and for the same reason: this service did not
  // build this data and nothing guarantees the thing that did agrees with it.
  async readGameData({ name }) {
    const data = await this._readJSON(name);

    // A half-copied clone of swgoh-utils/gamedata: the game data arrived, the files that identify
    // that layout -- allVersions.json, the Loc_ files -- did not, so the directory was read as this
    // one. Said as what it is, because six missing sections is a true statement that sends an
    // operator looking in the wrong place entirely.
    if (isEnvelope(data)) {
      this.reject(
        name,
        `it is the {version, data} envelope swgoh-utils/gamedata publishes rather than the bare ` +
        `built game data this layout expects. Nothing else in this directory identifies it as ` +
        `${GamedataLayout.label()}, so the copy is most likely incomplete: ${GamedataLayout.expects()}`
      );
    }

    assertBuiltGameData(data, `${name} in ${this.path}`);

    return data;
  }

  // A `<language>.json` as this service writes them: a flat map of stat id to localized stat name.
  //
  // The checks are what tell a complete file from one still being written, and they are the only
  // thing that does -- a truncated JSON document almost always fails to parse, and one that does not
  // fails to be an object of strings. They also catch a file in the other layout's shape, which is
  // the other way this goes wrong.
  async readLanguage({ name }) {
    const entries = await this._readJSONObject(name);
    const keys = Object.keys(entries);

    if (keys.length === 0) this.reject(name, 'it holds no stat names at all');

    const unnamed = keys.filter(key => typeof entries[key] !== 'string');

    if (unnamed.length > 0) {
      const listed = unnamed.slice(0, LISTED_KEYS);
      const remainder = unnamed.length - listed.length;

      this.reject(
        name,
        `${listed.join(', ')}${remainder > 0 ? `, and ${remainder} more` : ''} ` +
        `${unnamed.length === 1 ? 'is' : 'are'} not stat names. This layout expects one file per ` +
        `language mapping stat id to name, as this service writes them into DATA_PATH`
      );
    }

    return entries;
  }
}

// A clone of swgoh-utils/gamedata, read from disk exactly as published.
class GamedataLayout extends Layout {
  static label() {
    return `a clone of the swgoh-utils/gamedata repository`;
  }

  static expects() {
    return `gameData.json inside a {version, data} envelope, one Loc_<LOCALE>.txt.json.br per ` +
      `language, and the allVersions.json that names their versions -- what a clone of that ` +
      `repository holds, with nothing done to it`;
  }

  // Names this service never writes and nothing else produces, which is what makes them decisive.
  static markers(names) {
    return names.filter(name => name === MANIFEST_FILE || LOCALIZATION_FILE.test(name));
  }

  async inspect({ names, identify }) {
    // The same 5 KB file the network source polls, carrying `gameVersion`, `localeVersion` and one
    // entry per published file. A clone always has it; a partial one may not, and then this layout
    // simply declares no version and ../dataVersion's content hash is the whole identity.
    const manifest = names.includes(MANIFEST_FILE) ? await this._readJSONObject(MANIFEST_FILE) : {};

    const gameDataName = preferBrotli(names.filter(name => GAME_DATA_FILE.test(name)));

    const published = localizationFiles(
      names.filter(name => LOCALIZATION_FILE.test(name)).map(name => ({ name: name, version: manifest[name] }))
    );

    const languages = [];
    for (const file of published) {
      languages.push({ ...file, identity: await identify(file.name) });
    }

    return {
      declared: {
        [KINDS.GAME_DATA]: String(manifest.gameVersion || ''),
        [KINDS.LOCALIZATION]: String(manifest.localeVersion || '')
      },
      gameData: gameDataName
        ? { name: gameDataName, version: manifest[gameDataName], identity: await identify(gameDataName) }
        : undefined,
      languages: languages
    };
  }

  async readGameData(file, declaredVersion) {
    this._assertAtDeclaredVersion(file, declaredVersion, 'game');

    const payload = await this._readJSON(file.name);

    if (!isEnvelope(payload)) {
      this.reject(
        file.name,
        `it is not the {version, data} envelope this layout expects. Every file that repository ` +
        `publishes carries one, so a file without it is either not from there or was caught being ` +
        `written`
      );
    }

    if (payload.version && declaredVersion && !isSameVersion(payload.version, declaredVersion)) {
      this.reject(
        file.name,
        `it carries version ${payload.version} while ${MANIFEST_FILE} reports ${declaredVersion} as ` +
        `the current game version. That is a clone taken while the repository was mid-upload`
      );
    }

    // Returned as-is. No buildData: this is already what buildData produces, verified against the
    // live repository -- 410 of 410 units compute unmodified.
    assertBuiltGameData(payload.data, `${file.name} in ${this.path}`);

    return payload.data;
  }

  // One language, read as a stream and never held. What is resident is one 64 KB chunk and the ~59
  // pairs that will be written out, whatever the file's size.
  async readLanguage(file, declaredVersion) {
    this._assertAtDeclaredVersion(file, declaredVersion, 'localization');

    let scanned;

    try {
      scanned = await scanLocalization(this._open(file.name));
    } catch (error) {
      // A brotli stream that stops in the middle lands here, which is what a file caught mid-copy
      // almost always is.
      this.reject(file.name, error.message);
    }

    // And this is the other half of that, for a file that is not compressed and so decodes happily
    // right up to wherever it was cut off. The scanner counts what it opened against what it closed,
    // which is the cheapest honest answer to "did this document end".
    if (!scanned.complete) {
      this.reject(file.name, 'it stops part way through, so it is either still being written or was truncated');
    }

    if (!scanned.version) {
      this.reject(
        file.name,
        `it is not the {version, data} envelope this layout expects. Every localization file that ` +
        `repository publishes carries one`
      );
    }

    if (declaredVersion && !isSameVersion(scanned.version, declaredVersion)) {
      this.reject(
        file.name,
        `it carries localization version ${scanned.version} while ${MANIFEST_FILE} reports ` +
        `${declaredVersion}. That is a clone taken while the repository was mid-upload`
      );
    }

    if (Object.keys(scanned.entries).length === 0) {
      this.reject(
        file.name,
        `it names none of the stats this service tracks. It read as a whole document, so this is a ` +
        `localization file for something else rather than a damaged one`
      );
    }

    return scanned.entries;
  }

  // The manifest's per-file entries exist to expose partial upload state: the repository's README
  // says the two headline versions are only advanced once every file has uploaded, and a snapshot
  // taken mid-upload was observed with files sitting at three different versions at once. A clone
  // taken at that moment carries the same inconsistency, and checking costs nothing because the
  // manifest has already been read.
  _assertAtDeclaredVersion(file, declaredVersion, label) {
    if (!file.version || !declaredVersion) return;
    if (isSameVersion(file.version, declaredVersion)) return;

    this.reject(
      file.name,
      `${MANIFEST_FILE} lists it at ${file.version} while reporting ${declaredVersion} as the ` +
      `current ${label} version. That is a clone taken while the repository was mid-upload, so ` +
      `nothing from it has been adopted`
    );
  }
}

// Which layout a directory is in, from its file names and nothing else. Never throws: a directory
// with nothing in it yet still has to report a version, so being unable to tell is a fact returned
// rather than a failure raised. `markers` is empty when nothing said either way, and a read is then
// what refuses it -- with what it found and what would have been enough.
//
// Native is the fallback for that undecided case because it is what this service has always read,
// and because a directory holding only `gameData.json` is a copy of a working deployment's
// DATA_PATH, which is a supported configuration when localization comes from somewhere else.
const detect = (names) => {
  const gamedata = GamedataLayout.markers(names);
  if (gamedata.length > 0) return { Layout: GamedataLayout, markers: gamedata };

  const native = NativeLayout.markers(names);
  if (native.length > 0) return { Layout: NativeLayout, markers: native };

  return { Layout: NativeLayout, markers: [] };
};

module.exports = { detect, listing, NativeLayout, GamedataLayout };
