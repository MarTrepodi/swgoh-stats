// Boots the real service over a fixture data directory and returns an HTTP client bound to it.
//
// There is deliberately no injection point in the production code: `src/expressServer` reads
// DATA_PATH from the environment when it is required, exactly as it does in production, so the
// only thing this helper does is set that variable before the require and listen on an ephemeral
// port. Nothing here reaches swgoh-comlink or the network -- `initCalc()` reads the fixture from
// disk, and `listenForUpdates()` (the only thing that talks to comlink) is never called.

const path = require('path');
const fs = require('fs');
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

// `environment` holds any other variables the deployment under test has set -- LANGUAGES, say.
// They go into the real process environment before the require, because that is where the service
// reads them from; a test file gets one configuration, since requiring the app twice in one process
// returns the same module.
const startFixtureServer = async (fixtureName, environment = {}) => {
  const dataPath = path.join(FIXTURE_ROOT, fixtureName);
  process.env.DATA_PATH = dataPath;
  Object.assign(process.env, environment);

  const restoreConsole = muteConsole();
  const app = require('../../src/expressServer');

  await app.initCalc();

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
    server.close();
    await once(server, 'close');
    restoreConsole();
  };

  return { dataPath, request, get: request, post, close };
};

module.exports = { startFixtureServer, snapshotDirectory };
