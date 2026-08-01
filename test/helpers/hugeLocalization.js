// Reads one enormous localization file and reports what the kernel says it cost.
//
// Run as a child process by gamedataLocalization.test.js, because what it proves cannot be proved in
// a shared one. Sampling `process.memoryUsage()` inside the test process does not work here on two
// counts: the peak of a buffered read happens inside a single synchronous statement no sampler can
// interrupt, and resident memory never falls back after the tests that ran before it, so a read that
// holds four hundred megabytes and one that holds none look identical from outside.
//
// `process.resourceUsage().maxRSS` is neither of those things. It is the kernel's own high-water
// mark for this process, so it catches a peak however briefly it existed, and in a process that has
// done nothing else it is a measurement of this read and nothing more. A heap ceiling was tried
// first and rejected: V8 will exceed `--max-old-space-size` rather than fail for a single large
// allocation, and the decoded bytes arrive in Buffers, which are not on the heap at all.
//
// The body is generated and brotli-compressed on the fly, so the *server* side never holds it
// either, and nothing this size is ever committed to the repository.

const http = require('http');
const zlib = require('zlib');
const { once } = require('events');

const GamedataSource = require('../../src/sources/gamedataSource');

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
    // Batched so this yields tens of kilobytes at a time rather than tens of bytes, which is what a
    // decompressor wants and keeps the generator from being the slow part.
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
  const server = http.createServer((request, response) => {
    if (request.url === '/allVersions.json') {
      response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
        gameVersion: '0.40.2:A0y4VNgeTKaWaXgEbWR2Lg',
        localeVersion: LOCALE_VERSION,
        'Loc_ENG_US.txt.json.br': LOCALE_VERSION
      }));
      return;
    }

    if (request.url !== '/Loc_ENG_US.txt.json.br') {
      response.writeHead(404).end();
      return;
    }

    // Compressed as it is generated, at the cheapest quality: what is under test is the decode.
    const compressor = zlib.createBrotliCompress({ params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 1 } });
    response.writeHead(200, { etag: '"huge"' });
    compressor.pipe(response);

    (async () => {
      for (const chunk of body()) {
        if (!compressor.write(chunk)) await once(compressor, 'drain');
      }
      compressor.end();
    })();
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  const source = new GamedataSource({ gamedataUrl: `http://127.0.0.1:${server.address().port}` });

  const produced = [];
  for await (const language of source.getLocalization(LOCALE_VERSION)) produced.push(language);

  server.close();

  // maxRSS is reported in kilobytes.
  const peakBytes = process.resourceUsage().maxRSS * 1024;

  // Read by the parent. Everything else this prints is noise; this line is the result.
  console.log(`RESULT ${JSON.stringify({
    decodedBytes: TARGET_BYTES,
    peakBytes: peakBytes,
    produced: produced
  })}`);
})();
