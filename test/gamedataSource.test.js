// Pins what `GAME_DATA_SOURCE=gamedata` does: which files it asks a raw-file host for, what it
// does with what comes back, and what it does when the answer is not what it wanted.
//
// The stand-in repository below is a real HTTP server behaving the way raw.githubusercontent.com
// was measured to behave, which is what makes these tests worth having rather than a restatement
// of the implementation. In particular it reproduces the one thing that quietly breaks conditional
// requests: **the entity tag depends on the content encoding.** The real host sends
// `Vary: Authorization,Accept-Encoding` and issues a strong tag for an identity request and a weak
// one for a gzip-capable request; presenting the wrong one returns 200 with the whole body and
// nothing anywhere says the conditional request did nothing. So does this one.
//
// Three things here matter more than the rest:
//
//   - **The published data is served as-is.** It is already in built form, and running `buildData`
//     over it would throw. Byte-identity with what was published is the assertion, because it is
//     the only one that cannot pass while something quietly reshapes the data.
//   - **A payload that does not check out must not displace the data in use.** The failure this
//     guards is not a crash, it is a service that keeps answering from a half-uploaded file.
//   - **Being told to go away has to mean going away.** One 429 must not be followed by another
//     request a moment later.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const { createHash } = require('crypto');
const { once } = require('events');

const statCalculator = require('@swgoh-utils/swgoh-stat-calc');

const GamedataSource = require('../src/sources/gamedataSource');
const DataBuilder = require('../src/dataBuilder');
const { createSources } = require('../src/sources');
const { assertBuiltGameData } = require('../src/gameDataShape');

const FIXTURE = path.join(__dirname, 'fixtures', 'statCalcData');
const BUILT_GAME_DATA = JSON.parse(fs.readFileSync(path.join(FIXTURE, 'gameData.json'), 'utf8'));

const GAME_VERSION = '0.40.2:A0y4VNgeTKaWaXgEbWR2Lg';
const LOCALE_VERSION = 'MQ6wxT78QUKYYWSf0FMT8w';

// What the real repository publishes, trimmed to the files this ticket fetches. The loc entries are
// carried because file names are supposed to be derived from here, and a manifest with only the one
// file this source wants would not prove that.
const manifestFor = ({ gameVersion = GAME_VERSION, localeVersion = LOCALE_VERSION, files = {} } = {}) => ({
  gameVersion: gameVersion,
  localeVersion: localeVersion,
  assetVersion: '100043',
  'gameData.json': gameVersion,
  'Loc_ENG_US.txt.json.br': localeVersion,
  'Loc_GER_DE.txt.json.br': localeVersion,
  ...files
});

const envelope = (version, data) => ({ version: version, data: data });

// A stand-in for raw.githubusercontent.com, faithful in the two ways that matter: it negotiates
// gzip, and it issues a different entity tag per encoding and only honours a matching one.
//
// `files` maps a path to either a value (serialised as JSON) or a Buffer (served verbatim, for the
// compressed variants), or to `{ status, headers }` for a host that is refusing to serve.
const startRepository = async (files) => {
  const requests = [];

  const server = http.createServer((request, response) => {
    const name = request.url.replace(/^\//, '');
    const acceptEncoding = request.headers['accept-encoding'] || '';
    const gzip = /gzip/.test(acceptEncoding);

    requests.push({
      path: request.url,
      acceptEncoding: acceptEncoding,
      ifNoneMatch: request.headers['if-none-match']
    });

    const file = files[name];

    if (file === undefined) {
      response.writeHead(404).end('404: Not Found');
      return;
    }

    if (file && file.status) {
      response.writeHead(file.status, file.headers || {}).end('');
      return;
    }

    // A connection that dies part way through a compressed body: half a gzip stream and then the
    // socket goes away. The decoder notices; the point is what happens next.
    if (file && file.drop) {
      const body = zlib.gzipSync(Buffer.from(JSON.stringify(file.drop), 'utf8'));
      response.writeHead(200, {
        etag: '"partial"',
        'content-encoding': 'gzip',
        'content-length': body.length
      });
      // Flushed before the socket goes, so the client gets headers and half a body rather than a
      // connection that never produced a response at all -- the failure has to land in the decoder.
      response.write(body.subarray(0, Math.floor(body.length / 2)), () => response.socket.destroy());
      return;
    }

    const raw = Buffer.isBuffer(file) ? file : Buffer.from(JSON.stringify(file), 'utf8');
    const body = gzip ? zlib.gzipSync(raw) : raw;
    // Weak for the negotiated encoding, strong for identity, exactly as the real host was measured
    // to do -- and, critically, a different value for each.
    const etag = gzip
      ? `W/"${createHash('sha256').update(body).digest('hex')}"`
      : `"${createHash('sha256').update(body).digest('hex')}"`;

    if (request.headers['if-none-match'] === etag) {
      response.writeHead(304, { etag: etag, vary: 'Authorization,Accept-Encoding' }).end();
      return;
    }

    response.writeHead(200, {
      etag: etag,
      vary: 'Authorization,Accept-Encoding',
      ...(gzip ? { 'content-encoding': 'gzip' } : {})
    }).end(body);
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  return {
    url: `http://127.0.0.1:${server.address().port}`,
    files: files,
    requests: requests,
    close: async () => { server.close(); await once(server, 'close'); }
  };
};

const sourceFor = (repository) => new GamedataSource({ gamedataUrl: repository.url });

describe('reading versions from the gamedata repository', () => {
  it('reports the game and localization versions the manifest publishes', async () => {
    const repository = await startRepository({ 'allVersions.json': manifestFor() });

    try {
      const versions = await sourceFor(repository).getVersions();

      assert.deepEqual(versions, {
        latestGamedataVersion: GAME_VERSION,
        latestLocalizationBundleVersion: LOCALE_VERSION
      });
    } finally {
      await repository.close();
    }
  });

  // The point of the manifest: noticing that nothing changed must not cost a download. The whole
  // game data payload is 1.7 MB and the manifest is 5 KB, 900 bytes of it once gzipped.
  it('polls the 5 KB manifest and downloads nothing else to notice a change', async () => {
    const repository = await startRepository({
      'allVersions.json': manifestFor(),
      'gameData.json': envelope(GAME_VERSION, BUILT_GAME_DATA)
    });

    try {
      const source = sourceFor(repository);
      await source.getVersions();
      await source.getVersions();

      assert.deepEqual(repository.requests.map(request => request.path), ['/allVersions.json', '/allVersions.json']);
    } finally {
      await repository.close();
    }
  });

  // The conditional request has to actually produce a 304, and it only does so if the tag is
  // replayed against the encoding it was issued for. The stand-in host issues a different tag per
  // encoding and honours only the matching one, so a 304 here is proof rather than assertion.
  it('replays an entity tag only against the encoding that issued it, and gets a real 304', async () => {
    const repository = await startRepository({ 'allVersions.json': manifestFor() });

    try {
      const source = sourceFor(repository);
      await source.getVersions();
      const versions = await source.getVersions();

      const [first, second] = repository.requests;

      assert.equal(first.ifNoneMatch, undefined, 'nothing was cached to be conditional about yet');
      assert.ok(second.ifNoneMatch, 'the second poll was not conditional at all');
      assert.equal(second.acceptEncoding, first.acceptEncoding,
        'the tag was replayed under a different Accept-Encoding, which silently returns the whole body');
      // The tag issued for a gzip request is weak; presenting the identity tag instead is the
      // measured failure mode, and it looks like this if it happens.
      assert.match(second.ifNoneMatch, /^W\//);
      // Answered from the manifest held since the first poll, which is the only thing a 304 can be
      // answered from.
      assert.equal(versions.latestGamedataVersion, GAME_VERSION);
    } finally {
      await repository.close();
    }
  });

  // A 304 is answered with the manifest already held, so remembering an entity tag for a response
  // that never became a manifest would answer every poll from then on with a 304 and nothing to
  // return for it -- a deployment that silently stops noticing game updates forever.
  it('does not remember an entity tag for a manifest it could not read', async () => {
    const repository = await startRepository({ 'allVersions.json': Buffer.from('{ not json', 'utf8') });

    try {
      const source = sourceFor(repository);

      await assert.rejects(() => source.getVersions(), /not the JSON it should be/);

      repository.files['allVersions.json'] = manifestFor();

      assert.equal((await source.getVersions()).latestGamedataVersion, GAME_VERSION);
      assert.equal(repository.requests[1].ifNoneMatch, undefined,
        'a tag was remembered for a response that never parsed, so the poll was answered with a 304');
    } finally {
      await repository.close();
    }
  });

  // The listing endpoint the repository README suggests is 60 requests an hour unauthenticated and
  // returns 89 KB of what the manifest already says in 5 KB. Nothing here may reach for it.
  it('never asks for a directory listing, only for named files', async () => {
    const repository = await startRepository({
      'allVersions.json': manifestFor(),
      'gameData.json': envelope(GAME_VERSION, BUILT_GAME_DATA)
    });

    try {
      const source = sourceFor(repository);
      await source.getVersions();
      await source.getGameData(GAME_VERSION);

      assert.deepEqual(
        [...new Set(repository.requests.map(request => request.path))].sort(),
        ['/allVersions.json', '/gameData.json']
      );
    } finally {
      await repository.close();
    }
  });
});

describe('fetching game data from the gamedata repository', () => {
  let repository;

  before(async () => {
    repository = await startRepository({
      'allVersions.json': manifestFor(),
      'gameData.json': envelope(GAME_VERSION, BUILT_GAME_DATA)
    });
  });

  after(async () => { await repository.close(); });

  // The published file is already in built form. Byte-identity is the assertion because it is the
  // one that cannot pass while something quietly reshapes the data on the way through -- and
  // running buildData over this would not reshape it, it would throw.
  it('hands over what was published, already built, unchanged', async () => {
    const source = sourceFor(repository);
    await source.getVersions();

    const gameData = await source.getGameData(GAME_VERSION);

    assert.deepEqual(gameData, BUILT_GAME_DATA);
    assert.deepEqual(Object.keys(gameData).sort(),
      ['crTables', 'gearData', 'gpTables', 'modSetData', 'relicData', 'unitData']);
    // The envelope is unwrapped: what the calculator gets is the data, not `{version, data}`.
    assert.equal('data' in gameData, false);
    assert.equal('version' in gameData, false);
  });

  // What "serves identical stats" means, checked rather than asserted: the same unit, through the
  // real calculator, off data that took the repository path and off the data this service ships.
  it('computes the stats it would have computed from the same data by any other route', async () => {
    const source = sourceFor(repository);
    await source.getVersions();

    // The same maxed-out defaults /api applies when a request names no values of its own.
    const options = {
      useValues: {
        char: {
          rarity: 7, level: 85, gear: 13, equipped: 'all', relic: 12,
          skills: 'max', modRarity: 6, modLevel: 15, modTier: 5
        }
      },
      gameStyle: true,
      calcGP: true
    };
    const request = () => ({ defId: 'JEDIKNIGHTLUKE' });

    statCalculator.setGameData(BUILT_GAME_DATA);
    const expected = statCalculator.calcCharStats(request(), options);

    statCalculator.setGameData(await source.getGameData(GAME_VERSION));
    const actual = statCalculator.calcCharStats(request(), options);

    assert.deepEqual(actual, expected);
    assert.ok(Object.keys(actual.final).length > 0, 'the calculator returned no stats at all');
  });
});

// The repository renamed `Loc_ENG_US.txt.json` to `Loc_ENG_US.txt.json.br` and deleted the old name
// within a quarter, and `units.json` and `effect.json` went the same way. A hard-coded file name is
// a liability against a repository that has already demonstrated it will move.
describe('file names that came from the manifest rather than from this code', () => {
  it('fetches and decodes the compressed name when that is what the manifest publishes', async () => {
    const repository = await startRepository({
      'allVersions.json': manifestFor({
        files: { 'gameData.json': undefined, 'gameData.json.br': GAME_VERSION }
      }),
      'gameData.json.br': zlib.brotliCompressSync(
        Buffer.from(JSON.stringify(envelope(GAME_VERSION, BUILT_GAME_DATA)), 'utf8'))
    });

    try {
      const source = sourceFor(repository);
      await source.getVersions();

      assert.deepEqual(await source.getGameData(GAME_VERSION), BUILT_GAME_DATA);
      assert.ok(repository.requests.some(request => request.path === '/gameData.json.br'));
      assert.ok(!repository.requests.some(request => request.path === '/gameData.json'),
        'the file name was hard-coded rather than read out of the manifest');
      // Already compressed on the server, so asking for it gzipped as well would buy nothing and
      // leave two layers to unwrap.
      const fetched = repository.requests.find(request => request.path === '/gameData.json.br');
      assert.equal(fetched.acceptEncoding, 'identity');
    } finally {
      await repository.close();
    }
  });

  it('says which file it could not find when the repository renames something again', async () => {
    const repository = await startRepository({
      'allVersions.json': manifestFor({ files: { 'gameData.json': undefined, 'gameData.v2.json': GAME_VERSION } })
    });

    try {
      const source = sourceFor(repository);
      await source.getVersions();

      await assert.rejects(() => source.getGameData(GAME_VERSION), /publishes no game data file/);
    } finally {
      await repository.close();
    }
  });
});

// The repository's game data is produced by a third party running its own copy of the build logic.
// It agrees with this service today and nothing enforces that it still will, so what arrives is
// checked before it is adopted.
describe('the structural check on a third party payload', () => {
  const good = () => JSON.parse(JSON.stringify(BUILT_GAME_DATA));

  it('accepts the data this service actually ships', () => {
    assert.doesNotThrow(() => assertBuiltGameData(BUILT_GAME_DATA, 'the bundled data'));
  });

  it('rejects a payload missing a section the calculator reads', () => {
    const data = good();
    delete data.crTables;

    assert.throws(() => assertBuiltGameData(data, 'somewhere'), /no crTables section/);
  });

  it('rejects a half-uploaded payload whose sections are there but empty', () => {
    const data = good();
    data.unitData = {};

    assert.throws(() => assertBuiltGameData(data, 'somewhere'), /unitData section is empty/);
  });

  // The one reference that crosses sections, and so the only thing that can be broken while every
  // section looks complete on its own. A unit with no mastery table computes wrong rather than
  // failing, which is the worst way for a divergence to arrive.
  it('rejects a unit whose mastery table is not in crTables', () => {
    const data = good();
    const [baseID] = Object.keys(data.unitData);
    data.unitData[baseID] = { ...data.unitData[baseID], masteryModifierID: 'no_such_mastery' };

    assert.throws(() => assertBuiltGameData(data, 'somewhere'), /no_such_mastery/);
  });

  it('rejects something that is not game data at all', () => {
    assert.throws(() => assertBuiltGameData(null, 'somewhere'), /rejected/);
    assert.throws(() => assertBuiltGameData([], 'somewhere'), /an array/);
  });
});

// A bad payload must cost freshness, never availability. The service that keeps answering from a
// half-uploaded file is the failure being guarded against, and it is silent.
describe('an update that fetched something it should not adopt', () => {
  // A real DataBuilder over a real copy of the fixture, with game data on the repository and
  // localization left where it was -- which is exactly the configuration this ticket delivers.
  const attemptUpdate = async (files, version = GAME_VERSION) => {
    const repository = await startRepository(files);
    const workingDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'swgoh-stats-gamedata-'));
    const saved = { log: console.log, debug: console.debug, warn: console.warn };

    try {
      fs.cpSync(FIXTURE, workingDirectory, { recursive: true });
      console.log = console.debug = console.warn = () => {};

      const builder = new DataBuilder({
        dataPath: workingDirectory,
        gameDataSource: 'gamedata',
        localizationSource: 'comlink',
        gamedataUrl: repository.url
      });
      await builder.init();

      const before = fs.readFileSync(path.join(workingDirectory, 'gameData.json'), 'utf8');
      const beforeRecord = fs.readFileSync(path.join(workingDirectory, 'dataVersion.json'), 'utf8');

      let error;
      try {
        await builder.updateGameData(version);
      } catch (thrown) {
        error = thrown;
      }

      return {
        error: error,
        served: builder.gameData,
        onDisk: fs.readFileSync(path.join(workingDirectory, 'gameData.json'), 'utf8'),
        unchanged: fs.readFileSync(path.join(workingDirectory, 'gameData.json'), 'utf8') === before,
        recordUnchanged: fs.readFileSync(path.join(workingDirectory, 'dataVersion.json'), 'utf8') === beforeRecord,
        requests: repository.requests
      };
    } finally {
      Object.assign(console, saved);
      fs.rmSync(workingDirectory, { recursive: true, force: true });
      await repository.close();
    }
  };

  it('keeps the data it already has when the payload is structurally wrong', async () => {
    const broken = JSON.parse(JSON.stringify(BUILT_GAME_DATA));
    delete broken.gearData;

    const result = await attemptUpdate({
      'allVersions.json': manifestFor(),
      'gameData.json': envelope(GAME_VERSION, broken)
    });

    assert.match(result.error.message, /rejected/);
    assert.match(result.error.message, /no gearData section/);
    assert.equal(result.unchanged, true, 'the rejected payload was written to disk anyway');
    assert.equal(result.recordUnchanged, true, 'the rejected payload was recorded as the current version');
    assert.deepEqual(result.served.unitData, BUILT_GAME_DATA.unitData);
  });

  it('keeps the data it already has when the payload is truncated', async () => {
    const whole = JSON.stringify(envelope(GAME_VERSION, BUILT_GAME_DATA));

    const result = await attemptUpdate({
      'allVersions.json': manifestFor(),
      'gameData.json': Buffer.from(whole.slice(0, Math.floor(whole.length / 2)), 'utf8')
    });

    assert.match(result.error.message, /not the JSON it should be/);
    assert.equal(result.unchanged, true);
    assert.equal(result.recordUnchanged, true);
  });

  it('keeps the data it already has when the payload is not the envelope this repository publishes', async () => {
    const result = await attemptUpdate({
      'allVersions.json': manifestFor(),
      'gameData.json': BUILT_GAME_DATA
    });

    assert.match(result.error.message, /\{version, data\} envelope/);
    assert.equal(result.unchanged, true);
  });

  // Recording data under a version it is not would leave it never refetched, which is a stale
  // service that believes it is current -- worse than an update that did not happen.
  it('will not record a payload whose own version is not the one it was asked for', async () => {
    const result = await attemptUpdate({
      'allVersions.json': manifestFor(),
      'gameData.json': envelope('0.40.1:SomethingElseEntirely', BUILT_GAME_DATA)
    });

    assert.match(result.error.message, /0\.40\.1:SomethingElseEntirely/);
    assert.equal(result.unchanged, true);
    assert.equal(result.recordUnchanged, true);
  });

  // The manifest's per-file entries exist to expose partial upload state: its README says the two
  // headline versions only advance once every file has uploaded, and a snapshot taken mid-upload
  // showed files at three different versions at once.
  it('does not download at all when the manifest says that file has not caught up yet', async () => {
    const result = await attemptUpdate({
      'allVersions.json': manifestFor({ files: { 'gameData.json': '0.40.1:StillUploading' } }),
      'gameData.json': envelope(GAME_VERSION, BUILT_GAME_DATA)
    });

    assert.match(result.error.message, /upload still in progress/);
    assert.equal(result.unchanged, true);
    assert.ok(!result.requests.some(request => request.path === '/gameData.json'),
      '1.7 MB was downloaded to find out what the 5 KB manifest already said');
  });

  // `pipe` does not forward errors between streams, so a body that stops arriving part way through
  // surfaces as an error event on a stream nobody is listening to -- which ends the process rather
  // than the update. This is the assertion that the failure stays inside the update.
  it('fails the update rather than the process when the connection dies mid-body', async () => {
    const result = await attemptUpdate({
      'allVersions.json': manifestFor(),
      'gameData.json': { drop: envelope(GAME_VERSION, BUILT_GAME_DATA) }
    });

    assert.match(result.error.message, /could not be read/);
    assert.match(result.error.message, /gameData\.json/);
    assert.equal(result.unchanged, true);
  });

  it('keeps serving when the repository is not there at all', async () => {
    const repository = await startRepository({});
    const url = repository.url;
    await repository.close();

    const source = new GamedataSource({ gamedataUrl: url });

    await assert.rejects(() => source.getVersions(), (error) => {
      assert.match(error.message, /ECONNREFUSED|ECONNRESET|socket/);
      // Named, because the same poller also talks to swgoh-comlink and a bare ECONNREFUSED in a
      // log does not say which of the two would not answer.
      assert.match(error.message, /swgoh-utils\/gamedata/);
      return true;
    });
  });
});

// Raw file serving publishes no rate limit accounting at all -- no X-RateLimit headers on any
// response -- so its abuse limits cannot be tracked and the only safe answer to being told to stop
// is to stop. The failure this prevents is a fourteen-file localization pass turning one 429 into
// fourteen.
describe('a repository that asks to be left alone', () => {
  const refusing = (status, headers) => ({
    'allVersions.json': { status: status, headers: headers || {} }
  });

  it('stops asking rather than retrying, and says for how long', async () => {
    const repository = await startRepository(refusing(429));

    try {
      const source = sourceFor(repository);

      await assert.rejects(() => source.getVersions(), /answered 429/);
      const afterFirst = repository.requests.length;

      await assert.rejects(() => source.getVersions(), /requests are paused/);
      assert.equal(repository.requests.length, afterFirst,
        'a request was made while the host had asked to be left alone');
    } finally {
      await repository.close();
    }
  });

  // 403 is what an abuse limit looks like when it is not spelled 429, and it must not be read as a
  // permanent failure or as something to retry tightly.
  it('treats a forbidden response the same way', async () => {
    const repository = await startRepository(refusing(403));

    try {
      const source = sourceFor(repository);

      await assert.rejects(() => source.getVersions(), /answered 403/);
      assert.equal(repository.requests.length, 1, 'a 403 was retried rather than backed off from');

      await assert.rejects(() => source.getVersions(), /requests are paused/);
      assert.equal(repository.requests.length, 1);
    } finally {
      await repository.close();
    }
  });

  // When the host does say how long, it is believed rather than guessed at.
  it('waits exactly as long as a Retry-After says to', async () => {
    const repository = await startRepository(refusing(429, { 'retry-after': '0' }));

    try {
      const source = sourceFor(repository);

      await assert.rejects(() => source.getVersions(), /answered 429/);
      // The default guess is a minute; Retry-After said none, so the next check goes ahead.
      await assert.rejects(() => source.getVersions(), /answered 429/);
      assert.equal(repository.requests.length, 2);
    } finally {
      await repository.close();
    }
  });

  it('starts asking again once a request succeeds', async () => {
    const repository = await startRepository(refusing(429, { 'retry-after': '0' }));

    try {
      const source = sourceFor(repository);
      await assert.rejects(() => source.getVersions(), /answered 429/);

      repository.files['allVersions.json'] = manifestFor();

      assert.equal((await source.getVersions()).latestGamedataVersion, GAME_VERSION);
    } finally {
      await repository.close();
    }
  });
});

// The gamedata repository supplies game data and not, yet, localization. An operator who asks for
// both with one variable has to be told at startup, with the fix in the message -- not part way
// through an update weeks later.
describe('selecting the gamedata repository', () => {
  it('is accepted for game data', () => {
    const { gameDataSource, localizationSource } = createSources({
      gameDataSource: 'gamedata',
      localizationSource: 'comlink'
    });

    assert.equal(gameDataSource.name, 'gamedata');
    assert.equal(localizationSource.name, 'comlink');
    assert.match(gameDataSource.describe(), /swgoh-utils\/gamedata/);
  });

  it('is refused for localization, naming the variable that would fix it', () => {
    assert.throws(() => createSources({ dataSource: 'gamedata' }), (error) => {
      assert.match(error.message, /does not supply localization/);
      assert.match(error.message, /DATA_SOURCE selects it/);
      assert.match(error.message, /LOCALIZATION_SOURCE=comlink/);
      return true;
    });

    assert.throws(() => createSources({ localizationSource: 'gamedata' }),
      /LOCALIZATION_SOURCE selects it/);
  });

  it('still refuses a name it does not recognise, and one it has not implemented', () => {
    assert.throws(() => createSources({ dataSource: 'gitdata' }), /Unknown game data source/);
    assert.throws(() => createSources({ dataSource: 'local' }), /not available yet/);
  });

  it('points at the published repository when GAMEDATA_URL says nothing', () => {
    assert.match(new GamedataSource({}).describe(),
      /https:\/\/raw\.githubusercontent\.com\/swgoh-utils\/gamedata\/main/);
  });
});
