#!/usr/bin/env node

// Rebuilds the data bundled into the image, from the swgoh-utils/gamedata repository.
//
//   npm run bundle:check     what the committed bundle holds, and what the repository publishes now
//   npm run bundle:refresh   rebuild src/statCalcData.zip from the repository, and verify it
//
// The bundle is the cold-start fallback: a container with an empty DATA_PATH unpacks it and serves
// /api from it until its first update completes. It shipped two game versions behind the game for
// long enough that nobody noticed, and the reason is almost certainly that refreshing it was
// undocumented -- it happened as a side effect of running a live update against a swgoh-comlink with
// ZIP_GAME_DATA=true, so it needed an external service, credentials, and someone who already knew.
//
// This needs none of those. The repository publishes over plain HTTPS with no token, so a refresh is
// one command on any machine that can reach raw.githubusercontent.com.
//
// Three things about how it works are deliberate.
//
//   - **It is the service, not a copy of it.** The fetch is a real DataBuilder with
//     DATA_SOURCE=gamedata and ZIP_GAME_DATA=true, updating a throwaway working directory. So the
//     bundle is built by the same code that builds an operator's data -- including the game data
//     shape assertion, the localization scanner, and the stat name mapping -- and the ZIP_GAME_DATA
//     path stays exercised rather than becoming the thing nobody runs. Nothing here reimplements
//     the zip.
//
//   - **It reads nothing from the environment except the repository url.** A maintainer's own .env
//     will name their comlink, and probably a narrowed LANGUAGES; a bundle built from that would
//     ship an image that cold-starts in two languages. Every option is passed explicitly.
//
//   - **It verifies the zip it just wrote, by reading it back.** Writing a bundle that is broken in a
//     way only a cold start reveals is the one failure that would reach every fresh container at
//     once, and the maintainer running this is the last person who can catch it.

const fs = require('fs');
const os = require('os');
const path = require('path');
const JSZip = require('jszip');

const DataBuilder = require('../src/dataBuilder');
const { GamedataRepository, DEFAULT_URL } = require('../src/sources/gamedataRepository');
const { assertBuiltGameData } = require('../src/gameDataShape');
const { unnamedStats } = require('../src/localization');
const { DEFAULT_LANGUAGE, isLanguageName } = require('../src/languages');
const { isSameVersion } = require('../src/dataVersion');

const ROOT = path.join(__dirname, '..');
const ZIP_FILE = path.join(ROOT, 'src', 'statCalcData.zip');
const README_FILE = path.join(ROOT, 'README.md');

// The generated block in the README that records what the committed zip holds. Written from the zip
// rather than typed, because the version a maintainer needs when deciding whether to refresh is
// exactly the sort of thing that goes stale the first time someone forgets.
const RECORD_START = '<!-- bundled-data:start -->';
const RECORD_END = '<!-- bundled-data:end -->';

// The repository has published fourteen languages for as long as this service has existed, and the
// bundle is supposed to carry all of them -- the whole thing is 220 KB, so restricting it would save
// nothing worth a cold start that cannot name a stat in half its languages. Fewer than this is a
// refresh that lost something, and is refused rather than committed.
const EXPECTED_LANGUAGES = 14;

const usage = () => [
  'Rebuilds src/statCalcData.zip from the swgoh-utils/gamedata repository.',
  '',
  '  node scripts/refresh-bundled-data.js            fetch and rebuild the bundle, then verify it',
  '  node scripts/refresh-bundled-data.js --check    report only; touches nothing',
  '',
  'Options:',
  `  --url <url>   the repository to read from. Defaults to GAMEDATA_URL, or ${DEFAULT_URL}`,
  '  --check       report what the bundle holds and what the repository publishes, and stop',
  '  --help        this',
  '',
  'Needs no swgoh-comlink, no credentials and no tokens -- only outbound HTTPS to the repository.'
].join('\n');

const parseArguments = (argv) => {
  const options = { check: false, help: false, url: process.env.GAMEDATA_URL || DEFAULT_URL };

  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case '--check': options.check = true; break;
      case '--help': case '-h': options.help = true; break;
      case '--url':
        options.url = argv[++i];
        if (!options.url) throw new Error('--url needs a url after it');
        break;
      default:
        throw new Error(`Unrecognised argument '${argv[i]}'.\n\n${usage()}`);
    }
  }

  return options;
};

// ---------------------------------------------------------------------------------------------
// Reading what is already committed
// ---------------------------------------------------------------------------------------------

// The bundle as a thing with questions rather than a zip. Everything in it is parsed, because every
// caller here either verifies it or reports on it, and the whole archive is 220 KB.
const readBundle = async (zipFile = ZIP_FILE) => {
  const zip = await JSZip.loadAsync(await fs.promises.readFile(zipFile));

  const files = {};
  for (const [name, entry] of Object.entries(zip.files)) {
    files[name] = JSON.parse(await entry.async('text'));
  }

  const record = files['dataVersion.json'] || {};

  return {
    files: files,
    gameData: files['gameData.json'],
    statEnum: files['statEnum.json'],
    record: record,
    gameVersion: record.game,
    localizationVersion: record.language,
    // What is actually in the archive, not what the record claims -- the two disagreeing is one of
    // the things worth catching.
    languages: Object.keys(files)
      .filter(name => name.endsWith('.json'))
      .map(name => name.replace(/\.json$/, ''))
      .filter(isLanguageName)
      .sort()
  };
};

// What the repository is publishing right now. One 5 KB file, and the only network this needs when
// only checking.
const upstreamVersions = async (url) => {
  const manifest = await new GamedataRepository({ url: url }).refreshManifest();

  return { gameVersion: manifest.gameVersion, localizationVersion: manifest.localeVersion };
};

// ---------------------------------------------------------------------------------------------
// Verifying
// ---------------------------------------------------------------------------------------------

// Everything that has to be true of a bundle before it is worth committing. Each of these is a way a
// refresh can go wrong that a maintainer would otherwise discover as a broken cold start in every
// fresh container, so they are checked here rather than trusted.
//
// Returns the problems found. An empty array means the zip is fit to commit.
const problemsWith = (bundle) => {
  const problems = [];

  if (!bundle.gameData) problems.push('there is no gameData.json in the zip');
  if (!bundle.statEnum) problems.push('there is no statEnum.json in the zip');
  if (!bundle.gameVersion) problems.push('dataVersion.json records no game data version');
  if (!bundle.localizationVersion) problems.push('dataVersion.json records no localization version');

  if (bundle.gameData) {
    try {
      // The same assertion the gamedata source applies before adopting a payload. A third party runs
      // its own copy of this service's build logic, so what it publishes is checked rather than
      // assumed -- and a bundle is the one place that check cannot be repeated later.
      assertBuiltGameData(bundle.gameData, 'the rebuilt bundle');
    } catch (error) {
      problems.push(error.message);
    }
  }

  if (bundle.languages.length < EXPECTED_LANGUAGES) {
    problems.push(
      `the zip holds ${bundle.languages.length} language(s) (${bundle.languages.join(', ')}) where ` +
      `${EXPECTED_LANGUAGES} were expected. The bundle is the cold start for every deployment, ` +
      `including the ones serving languages this machine does not`
    );
  }

  if (!bundle.languages.includes(DEFAULT_LANGUAGE)) {
    problems.push(
      `${DEFAULT_LANGUAGE}.json is missing, and it is what /api falls back to when a request names ` +
      `no language`
    );
  }

  // The record and the archive disagreeing means a cold start would offer a language it cannot read,
  // or hide one it has.
  const recorded = [...(bundle.record.languages || [])].sort();
  if (recorded.join(',') !== bundle.languages.join(',')) {
    problems.push(
      `dataVersion.json records languages ${recorded.join(', ') || '(none)'} while the zip holds ` +
      `${bundle.languages.join(', ')}`
    );
  }

  for (const language of bundle.languages) {
    const entries = bundle.files[`${language}.json`];

    if (!entries || typeof entries !== 'object' || Object.keys(entries).length === 0) {
      problems.push(`${language}.json is empty, so every stat would come back by its numeric id`);
    }
  }

  return problems;
};

// Stat name keys that matched nothing in the language every deployment falls back to. Not fatal --
// the game renames these and the service is built to survive it -- but this is the earliest and
// cheapest place to notice, and noticing late is how stat 4 spent a game version answering to "4".
const unnamedInDefaultLanguage = (bundle) => {
  const entries = bundle.files[`${DEFAULT_LANGUAGE}.json`];
  if (!entries) return [];

  return unnamedStats(new Set(Object.keys(entries)));
};

// ---------------------------------------------------------------------------------------------
// Recording what the bundle holds, where a maintainer will see it
// ---------------------------------------------------------------------------------------------

const describeBundle = (bundle, url) => [
  `- **Game data** — \`${bundle.gameVersion}\``,
  `- **Localization** — \`${bundle.localizationVersion}\``,
  `- **Languages** — ${bundle.languages.length}: ${bundle.languages.join(', ')}`,
  `- **Built** — ${new Date().toISOString().slice(0, 10)}, from ${url}`
].join('\n');

// Rewrites the generated block in the README. A maintainer deciding whether the bundle needs
// refreshing reads the README, not the zip, so the answer has to be there -- and it has to be
// generated, because a version string kept up to date by hand is one that will not be.
const recordInReadme = (bundle, url) => {
  const readme = fs.readFileSync(README_FILE, 'utf8');

  const start = readme.indexOf(RECORD_START);
  const end = readme.indexOf(RECORD_END);

  if (start === -1 || end === -1 || end < start) {
    console.warn(
      `Could not find the ${RECORD_START} / ${RECORD_END} block in README.md, so what the bundle ` +
      `holds has not been recorded there. Add the block back, or update the section by hand.`
    );
    return false;
  }

  const replaced =
    readme.slice(0, start + RECORD_START.length) +
    `\n\n${describeBundle(bundle, url)}\n\n` +
    readme.slice(end);

  if (replaced === readme) return false;

  fs.writeFileSync(README_FILE, replaced, 'utf8');

  return true;
};

// ---------------------------------------------------------------------------------------------
// The two commands
// ---------------------------------------------------------------------------------------------

const report = (bundle, upstream, url) => {
  console.log(`Bundled in src/statCalcData.zip:`);
  console.log(`  game data     ${bundle.gameVersion}`);
  console.log(`  localization  ${bundle.localizationVersion}`);
  console.log(`  languages     ${bundle.languages.length}: ${bundle.languages.join(', ')}`);
  console.log(``);
  console.log(`Published now by ${url}:`);
  console.log(`  game data     ${upstream.gameVersion}`);
  console.log(`  localization  ${upstream.localizationVersion}`);
  console.log(``);

  const stale = [
    !isSameVersion(bundle.gameVersion, upstream.gameVersion) && 'game data',
    !isSameVersion(bundle.localizationVersion, upstream.localizationVersion) && 'localization'
  ].filter(Boolean);

  if (stale.length === 0) {
    console.log(`The bundle is current. Nothing to do.`);
    return false;
  }

  console.log(
    `The bundled ${stale.join(' and ')} ${stale.length === 1 ? 'is' : 'are'} behind the repository. ` +
    `Run 'npm run bundle:refresh' to rebuild the zip.`
  );

  return true;
};

const check = async ({ url }) => {
  report(await readBundle(), await upstreamVersions(url), url);
};

const refresh = async ({ url }) => {
  // Only so that the summary at the end can say what moved. A zip that is missing or unreadable is
  // the strongest possible reason to be running this, so it must not stop it.
  const before = await readBundle().catch(() => ({}));

  const workingDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'swgoh-stats-bundle-'));

  try {
    // The service doing its ordinary job, into a directory that is thrown away afterwards. Every
    // option is explicit: no environment variable a maintainer happens to have set can narrow the
    // languages, point this at a comlink, or write into their own DATA_PATH.
    const builder = new DataBuilder({
      dataPath: workingDirectory,
      dataSource: 'gamedata',
      gameDataSource: 'gamedata',
      localizationSource: 'gamedata',
      gamedataUrl: url,
      // The flag that has always written this zip, and still does. This script is a second way to
      // reach it, not a replacement for it.
      zipGameData: 'true'
    });

    // Forced, because the working directory is empty and this must fetch whatever the repository has
    // rather than compare it against a record that does not exist.
    await builder.updateCheck(null, null, true);
  } finally {
    fs.rmSync(workingDirectory, { recursive: true, force: true });
  }

  const bundle = await readBundle();
  const problems = problemsWith(bundle);

  console.log(``);

  if (problems.length > 0) {
    console.error(`The rebuilt bundle is not fit to commit:`);
    for (const problem of problems) console.error(`  - ${problem}`);
    console.error(``);
    console.error(`src/statCalcData.zip has already been rewritten. Put the committed one back with`);
    console.error(`  git checkout -- src/statCalcData.zip`);

    return false;
  }

  const unnamed = unnamedInDefaultLanguage(bundle);
  if (unnamed.length > 0) {
    console.warn(
      `No ${DEFAULT_LANGUAGE} localization matched ${unnamed.length} stat name key(s): ` +
      `${unnamed.join(', ')}. The game has renamed them; src/statEnumMap.json needs the new key ` +
      `adding alongside the old one, or those stats will be returned by their numeric id.`
    );
    console.warn(``);
  }

  console.log(`Rebuilt src/statCalcData.zip:`);
  console.log(`  game data     ${before.gameVersion} -> ${bundle.gameVersion}`);
  console.log(`  localization  ${before.localizationVersion} -> ${bundle.localizationVersion}`);
  console.log(`  languages     ${bundle.languages.length}: ${bundle.languages.join(', ')}`);
  console.log(`  units         ${Object.keys(bundle.gameData.unitData).length}`);
  console.log(`  size          ${(fs.statSync(ZIP_FILE).size / 1024).toFixed(0)} KB`);

  if (recordInReadme(bundle, url)) console.log(`  recorded in   README.md`);

  console.log(``);
  console.log(`Before committing:`);
  console.log(`  node test/fixtures/generate.js   re-derive the test fixtures from the new zip`);
  console.log(`  npm test                         the pinned stat values move when the game data does`);

  return true;
};

const main = async () => {
  const options = parseArguments(process.argv.slice(2));

  if (options.help) {
    console.log(usage());
    return;
  }

  if (options.check) return check(options);

  if (!await refresh(options)) process.exitCode = 1;
};

// Required by the test suite as well as run as a command, so that what the tests check is this and
// not a restatement of it.
if (require.main === module) {
  main().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = { readBundle, problemsWith, unnamedInDefaultLanguage, describeBundle, ZIP_FILE, EXPECTED_LANGUAGES };
