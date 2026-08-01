// Pins the cold start: a fresh container, an empty working directory, and a source that never
// answers.
//
// This is the first thing every deployment does and the last thing anybody tests, because it only
// happens once and it happens before anyone is watching. The bundle inside the image is what makes
// it work at all -- `init()` finds nothing in DATA_PATH, unpacks the zip, and /api starts answering
// from it. If that ever stops working the symptom is a container that starts and 500s on every
// request, for exactly as long as its source is unreachable.
//
// So the run below is the whole ladder from app.js: initCalc, listen, and then an update check
// against a source that is not there. The update failing is the point -- it is what proves the
// service is answering out of the image rather than out of something it fetched.
//
// Nothing here reaches the network. CLIENT_URL names a loopback port with nothing on it, so the
// update check fails by connection refused without a DNS lookup or a packet leaving the host.

const { after, before, describe, it } = require('node:test');
const assert = require('node:assert/strict');

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const { once } = require('events');

const DataBuilder = require('../src/dataBuilder');
const { BUNDLED_SOURCE } = require('../src/dataVersion');
const { readBundle, problemsWith, EXPECTED_LANGUAGES } = require('../scripts/refresh-bundled-data');

// Luke, maxed, computed from the bundled game data. The same numbers test/api.test.js pins against
// the fixture, which is a slice of this same bundle -- so a refresh that changed the fixture and not
// the zip, or the other way about, shows up here as a disagreement between two files rather than as
// nothing at all.
const LUKE = { Health: 82172, Speed: 112, Tactics: 1978 };

// A stat name in a language that is not the default, so that "all fourteen languages are in the
// bundle" is asserted by reading one rather than by counting files.
const LUKE_IN_GERMAN = 'Gesundheit';

let workingDirectory;
let service;
let server;
let warnings;
let updateError;
let restoreConsole;

const request = (requestPath) => new Promise((resolve, reject) => {
  const clientRequest = http.request(
    { host: '127.0.0.1', port: server.address().port, path: requestPath },
    (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({ status: response.statusCode, json: () => JSON.parse(body) }));
    }
  );
  clientRequest.on('error', reject);
  clientRequest.end();
});

before(async () => {
  workingDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'swgoh-stats-cold-'));

  process.env.DATA_PATH = workingDirectory;
  // The configuration an operator gets by setting one variable, pointed at a port with nothing on
  // it. Every other variable is left alone, so this is the default fetch path as well as the
  // default source -- which is also what makes the memory warning fire alongside the bundled one.
  process.env.CLIENT_URL = 'http://127.0.0.1:1';

  // Muted for the whole file, not just for startup: the service logs every request it serves, and
  // this one serves fourteen of them. Warnings are kept, because one of them is the thing being
  // asserted.
  warnings = [];
  const saved = { log: console.log, debug: console.debug, warn: console.warn, error: console.error };
  restoreConsole = () => Object.assign(console, saved);
  console.log = console.debug = console.error = () => {};
  console.warn = (...args) => { warnings.push(args.join(' ')); };

  service = require('../src/expressServer');

  // The ladder from app.js, in order. initCalc has to succeed on an empty directory -- that is
  // the bundle doing its job -- and the service starts listening before the first update check,
  // so a source that never answers costs freshness rather than availability.
  await service.initCalc();

  server = service.listen(0, '127.0.0.1');
  await once(server, 'listening');

  await service.listenForUpdates().catch(error => { updateError = error; });
});

after(async () => {
  if (restoreConsole) restoreConsole();
  if (service) service.stopListening();
  if (server) {
    server.close();
    await once(server, 'close');
  }
  if (workingDirectory) fs.rmSync(workingDirectory, { recursive: true, force: true });
});

describe('a cold start with no working data and no reachable source', () => {
  it('never reached its source', () => {
    assert.ok(updateError, 'the update check succeeded, so this is not testing a cold start');
    assert.match(updateError.message, /ECONNREFUSED|connect|fetch/i);
  });

  it('unpacked the bundle into the working directory and recorded where it came from', () => {
    const record = JSON.parse(fs.readFileSync(path.join(workingDirectory, 'dataVersion.json'), 'utf8'));

    assert.equal(record.gameSource, BUNDLED_SOURCE);
    assert.equal(record.languageSource, BUNDLED_SOURCE);
    assert.equal(record.languages.length, EXPECTED_LANGUAGES);
  });

  it('serves the whole game, not a handful of units', async () => {
    const response = await request('/api/characters');

    assert.equal(response.status, 200);
    // The fixture the rest of the suite runs on holds six units. Hundreds is only reachable from
    // the bundle.
    assert.ok(response.json().length > 100, 'the bundled game data is missing most of the game');
  });

  it('computes correct stats from the bundled game data', async () => {
    const response = await request('/api/characters/JEDIKNIGHTLUKE');

    assert.equal(response.status, 200);
    const { stats } = response.json();

    for (const [statName, value] of Object.entries(LUKE)) {
      assert.equal(stats.base[statName], value, `${statName} came back as ${stats.base[statName]}`);
    }
  });

  it('names every stat, in the language a request asks for', async () => {
    const response = await request('/api/characters/JEDIKNIGHTLUKE?language=ger_de');

    assert.equal(response.status, 200);
    const named = Object.keys(response.json().stats.base);

    assert.ok(named.includes(LUKE_IN_GERMAN), `German stat names are missing: ${named.join(', ')}`);
    assert.deepEqual(named.filter(statName => /^\d+$/.test(statName)), [],
      'a stat came back keyed by its numeric id, so the bundled localization has stopped matching');
  });

  it('offers every language the bundle carries', async () => {
    const record = JSON.parse(fs.readFileSync(path.join(workingDirectory, 'dataVersion.json'), 'utf8'));

    for (const language of record.languages) {
      const response = await request(`/api/characters/JEDIKNIGHTLUKE?language=${language}`);

      assert.equal(response.status, 200, `${language} could not be served`);
      assert.deepEqual(Object.keys(response.json().stats.base).filter(name => /^\d+$/.test(name)), [],
        `${language} left a stat unnamed`);
    }
  });

  // The whole point of the warning: an operator has to be told that the stats they are being served
  // are only as current as the image. Its wording is pinned in guardrails.test.js; what is asserted
  // here is that it survives the whole startup ladder, alongside everything else the service logs.
  it('says out loud that it is serving bundled data', () => {
    const warned = warnings.join('\n');

    assert.match(warned, /bundled into this image/);
    assert.match(warned, /cold-start fallback/);
  });
});

// The bundle is not a selectable source -- there is no value of DATA_SOURCE that asks for it -- but
// it is the fallback for all of them. An operator who moves to the gamedata repository or to a
// directory of files gets the same cold start as one who never changed anything, so a source that
// cannot answer yet leaves a service that starts and can say why rather than one that will not boot.
describe('the cold-start fallback for every source', () => {
  const coldStart = async (options) => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'swgoh-stats-cold-source-'));
    const saved = { log: console.log, debug: console.debug, warn: console.warn };

    try {
      console.log = console.debug = console.warn = () => {};

      const builder = new DataBuilder({ dataPath: directory, ...options });
      const gameData = await builder.init();

      return {
        units: Object.keys(gameData.unitData).length,
        record: JSON.parse(fs.readFileSync(path.join(directory, 'dataVersion.json'), 'utf8'))
      };
    } finally {
      Object.assign(console, saved);
      fs.rmSync(directory, { recursive: true, force: true });
    }
  };

  const sources = {
    comlink: { dataSource: 'comlink', useItems: 'true' },
    gamedata: { dataSource: 'gamedata' },
    local: { dataSource: 'local', localDataPath: path.join(__dirname, 'fixtures', 'statCalcData') }
  };

  for (const [name, options] of Object.entries(sources)) {
    it(`unpacks the bundle for the ${name} source`, async () => {
      const { units, record } = await coldStart(options);

      assert.ok(units > 100, `${name} cold-started with ${units} units`);
      assert.equal(record.gameSource, BUNDLED_SOURCE);
      assert.equal(record.languageSource, BUNDLED_SOURCE);
      assert.equal(record.languages.length, EXPECTED_LANGUAGES);
    });
  }
});

// The committed zip, checked the way `npm run bundle:refresh` checks a zip it has just written. That
// command runs on a maintainer's machine at most a few times a year; this runs on every test run, so
// a bundle that was committed half-built is caught by the suite rather than by an operator.
describe('the committed bundle', () => {
  it('is fit to ship', async () => {
    assert.deepEqual(problemsWith(await readBundle()), []);
  });
});
