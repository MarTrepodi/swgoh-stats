// Reads one enormous localization file *from disk*, through the local-file source, and reports what
// the kernel says it cost.
//
// The sibling of helpers/hugeLocalization.js, and it exists for the same reason that one does: what
// it proves cannot be proved in a shared process. A peak that happens inside a single synchronous
// statement cannot be sampled, and resident memory never falls back after the tests that ran before
// it, so a read that holds four hundred megabytes and one that holds none look identical from
// outside. `process.resourceUsage().maxRSS` is the kernel's own high-water mark and is neither of
// those things.
//
// What is different here is the route. The other helper proves the *repository* source streams what
// it fetches; this one proves the same file streams when it is a file on disk that
// `LOCAL_DATA_PATH` points at. They are separate readers over the same layout, and an implementation
// that read a clone's language file with `readFile` would pass every other test in the suite.

const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { once } = require('events');

const LocalSource = require('../../src/sources/localSource');

const GAME_VERSION = '0.40.2:A0y4VNgeTKaWaXgEbWR2Lg';
const LOCALE_VERSION = 'MQ6wxT78QUKYYWSf0FMT8w';

// An order of magnitude past the 29.6 MB the largest real language decodes to, so that a read which
// holds the document is not a large number to argue about but a different number entirely.
const TARGET_BYTES = Number(process.argv[2] || 400 * 1024 * 1024);

// The stat names to find, placed at the very end so that finding them proves the whole document was
// walked rather than the first chunk of it.
const NAMES = {
  UnitStat_Health: 'Health',
  UnitStat_Strength: '[00FF4B]Güç (GÜÇ)[-]',
  UnitStat_Speed: 'Speed'
};

// The document, a chunk at a time: `{"version": ..., "data": {<filler> ..., <the names>}}`. Each
// filler entry is a plausible localization key and a plausible sentence, so the scanner is doing the
// same work per byte it does on a real file.
function* body() {
  yield `{"version":${JSON.stringify(LOCALE_VERSION)},"data":{`;

  let written = 0;
  let index = 0;

  while (written < TARGET_BYTES) {
    let chunk = '';
    for (let i = 0; i < 500; i++) {
      chunk += `"SomeUiKey_${index}":"Some rather long localized sentence, number ${index}, with a {0} in it.",`;
      index++;
    }
    written += chunk.length;
    yield chunk;
  }

  yield `${Object.entries(NAMES).map(([key, value]) => `${JSON.stringify(key)}:${JSON.stringify(value)}`).join(',')}}}`;
}

(async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'swgoh-stats-huge-'));

  // Compressed as it is generated, at the cheapest quality: what is under test is the decode. Nothing
  // this size is ever held here either, or the measurement would be of this rather than of the read.
  const compressor = zlib.createBrotliCompress({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 1 } });
  const file = compressor.pipe(fs.createWriteStream(path.join(directory, 'Loc_ENG_US.txt.json.br')));

  for (const chunk of body()) {
    if (!compressor.write(chunk)) await once(compressor, 'drain');
  }
  compressor.end();
  await once(file, 'finish');

  fs.writeFileSync(path.join(directory, 'allVersions.json'), JSON.stringify({
    gameVersion: GAME_VERSION,
    localeVersion: LOCALE_VERSION,
    'Loc_ENG_US.txt.json.br': LOCALE_VERSION
  }));

  const source = new LocalSource({ localDataPath: directory, kinds: ['localization'] });

  const produced = [];
  for await (const language of source.getLocalization(LOCALE_VERSION)) produced.push(language);

  fs.rmSync(directory, { recursive: true, force: true });

  // maxRSS is reported in kilobytes.
  const peakBytes = process.resourceUsage().maxRSS * 1024;

  // Read by the parent. Everything else this prints is noise; this line is the result.
  console.log(`RESULT ${JSON.stringify({
    decodedBytes: TARGET_BYTES,
    peakBytes: peakBytes,
    produced: produced
  })}`);
})();
