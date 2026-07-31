// Boots the real service over a fixture directory and returns an HTTP client bound to it.
//
// The service is fed the way an operator feeds it: `LOCAL_DATA_PATH` points at a directory of files
// and `DATA_SOURCE=local` tells the service to run from it. That is a shipped feature rather than a
// test affordance, which is the whole reason this suite needs no mocking, no network and no
// swgoh-comlink -- the local-file source *is* the injection point, so there is no test-only branch
// anywhere in the production code and nothing here reaches past `process.env`.
//
// Two directories are in play and they are deliberately not the same one:
//
//   LOCAL_DATA_PATH  the committed fixture. Input, read and never written to.
//   DATA_PATH        a throwaway directory. The service's own working copy, and where everything
//                    it produces goes.
//
// So a run looks like a real cold start: `initCalc()` finds an empty working directory and unpacks
// the bundled zip into it, then `listenForUpdates()` notices the fixture is a different version and
// adopts it. The data /api answers from is therefore provably the fixture's and not the bundle's --
// they hold different units -- which is what makes these tests a check on the local-file source
// rather than on the zip baked into the image.

const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const { once } = require('events');

const FIXTURE_ROOT = path.join(__dirname, '..', 'fixtures');

// The service logs every request and every handled error. That is useful in production and pure
// noise in a test run, so mute it unless someone asks for it with TEST_LOGS=1.
const muteConsole = () => {
  if (process.env.TEST_LOGS) return () => {};

  const saved = {};
  for (const method of ['log', 'debug', 'info', 'warn', 'error']) {
    saved[method] = console[method];
    console[method] = () => {};
  }
  return () => Object.assign(console, saved);
};

// Records name/size/mtime for every file in a directory, so a test can assert the fixture was
// treated as read-only input.
const snapshotDirectory = (directory) => {
  const snapshot = {};
  for (const entry of fs.readdirSync(directory).sort()) {
    const { size, mtimeMs } = fs.statSync(path.join(directory, entry));
    snapshot[entry] = { size, mtimeMs };
  }
  return snapshot;
};

// A writable copy of a fixture, for the tests that need the input to change under a running service.
// The committed fixture itself must never be written to -- that is one of the things being asserted.
const copyOfFixture = (fixtureName) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'swgoh-stats-input-'));
  fs.cpSync(path.join(FIXTURE_ROOT, fixtureName), directory, { recursive: true });

  return directory;
};

// `environment` holds any other variables the deployment under test has set -- LANGUAGES, say, or a
// LOCAL_DATA_PATH of its own where the input has to be mutable. They go into the real process
// environment before the require, because that is where the service reads them from; a test file
// gets one configuration, since requiring the app twice in one process returns the same module.
const startFixtureServer = async (fixtureName, environment = {}) => {
  const workingDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'swgoh-stats-working-'));

  process.env.DATA_PATH = workingDirectory;
  process.env.DATA_SOURCE = 'local';
  process.env.LOCAL_DATA_PATH = path.join(FIXTURE_ROOT, fixtureName);
  Object.assign(process.env, environment);

  const localDataPath = process.env.LOCAL_DATA_PATH;

  const restoreConsole = muteConsole();
  const app = require('../../src/expressServer');

  await app.initCalc();
  // The update that actually adopts the input directory, and the poller that will notice it change.
  await app.listenForUpdates();

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const port = server.address().port;

  // node:http rather than fetch, so the suite runs clean on every Node version this service
  // supports rather than only the ones where fetch is non-experimental.
  const request = (requestPath, { method = 'GET', headers = {}, payload } = {}) => new Promise((resolve, reject) => {
    const clientRequest = http.request({ host: '127.0.0.1', port: port, path: requestPath, method: method, headers: headers }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', chunk => { body += chunk; });
      response.on('end', () => resolve({
        status: response.statusCode,
        body: body,
        json: () => JSON.parse(body)
      }));
    });
    clientRequest.on('error', reject);
    if (payload !== undefined) clientRequest.write(payload);
    clientRequest.end();
  });

  const post = (requestPath, payload) => request(requestPath, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    payload: JSON.stringify(payload)
  });

  const close = async () => {
    app.stopListening();
    server.close();
    await once(server, 'close');
    restoreConsole();
    fs.rmSync(workingDirectory, { recursive: true, force: true });
  };

  return { dataPath: workingDirectory, localDataPath, request, get: request, post, close };
};

module.exports = { startFixtureServer, snapshotDirectory, copyOfFixture, FIXTURE_ROOT };
