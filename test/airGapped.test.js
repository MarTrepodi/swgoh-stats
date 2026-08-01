// Pins the promise an air-gapped deployment is actually buying: with both kinds of data set to
// `local`, this service makes no outbound call of any kind.
//
// "No outbound calls" is not something an assertion about behaviour can observe, so it is asserted
// the only way it can be -- by taking the outbound calls away. Every way a Node process can reach
// the network is replaced with something that throws, and then the service is put through a cold
// start and a full update. Anything that so much as resolves a hostname fails the run.
//
// The second half matters as much as the first. An egress-monitored network is one thing; a log
// full of "unable to reach swgoh-comlink" on a deployment that was never meant to reach one is what
// an operator actually has to live with, and it teaches them to ignore the log. So the run has to be
// quiet as well as silent on the wire.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const https = require('https');
const net = require('net');
const dns = require('dns');

const DataBuilder = require('../src/dataBuilder');

const FIXTURE = path.join(__dirname, 'fixtures', 'statCalcData');

// Everything this process could use to leave the host, replaced with a refusal. Restored by the
// function it returns, whatever happened in between.
const cutTheWires = () => {
  const reached = [];
  const refuse = (what) => (...args) => {
    reached.push(`${what}(${args.filter(argument => typeof argument === 'string').join(', ')})`);
    throw new Error(`this deployment reached the network via ${what}`);
  };

  const saved = {
    httpRequest: http.request,
    httpGet: http.get,
    httpsRequest: https.request,
    httpsGet: https.get,
    netConnect: net.connect,
    netCreateConnection: net.createConnection,
    socketConnect: net.Socket.prototype.connect,
    dnsLookup: dns.lookup,
    dnsPromisesLookup: dns.promises.lookup,
    fetch: globalThis.fetch
  };

  http.request = refuse('http.request');
  http.get = refuse('http.get');
  https.request = refuse('https.request');
  https.get = refuse('https.get');
  net.connect = refuse('net.connect');
  net.createConnection = refuse('net.createConnection');
  net.Socket.prototype.connect = refuse('net.Socket#connect');
  dns.lookup = refuse('dns.lookup');
  dns.promises.lookup = refuse('dns.promises.lookup');
  globalThis.fetch = refuse('fetch');

  return {
    reached: reached,
    restore: () => {
      http.request = saved.httpRequest;
      http.get = saved.httpGet;
      https.request = saved.httpsRequest;
      https.get = saved.httpsGet;
      net.connect = saved.netConnect;
      net.createConnection = saved.netCreateConnection;
      net.Socket.prototype.connect = saved.socketConnect;
      dns.lookup = saved.dnsLookup;
      dns.promises.lookup = saved.dnsPromisesLookup;
      globalThis.fetch = saved.fetch;
    }
  };
};

// A cold start and a full update on a host with no way out, over a directory of files. Returns
// everything the run said, so the second assertion can be made about the log.
const runWithNoNetwork = async (environment = {}) => {
  const input = fs.mkdtempSync(path.join(os.tmpdir(), 'swgoh-stats-airgap-input-'));
  const working = fs.mkdtempSync(path.join(os.tmpdir(), 'swgoh-stats-airgap-working-'));
  fs.cpSync(FIXTURE, input, { recursive: true });

  const said = [];
  const saved = { log: console.log, debug: console.debug, warn: console.warn, error: console.error };
  const record = (...args) => { said.push(args.join(' ')); };
  const wires = cutTheWires();

  try {
    Object.assign(console, { log: record, debug: record, warn: record, error: record });

    const builder = new DataBuilder({
      dataPath: working,
      localDataPath: input,
      dataSource: 'local',
      ...environment
    });

    // Exactly what app.js does on a cold start: initialise, then register the poller and take the
    // first update. The working directory is empty, so this is the full ladder -- the bundled zip
    // unpacked, then replaced by the input directory.
    await builder.init();
    await builder.listenForUpdates(() => {});
    builder.stopListening();

    return { said: said, reached: wires.reached, languages: builder.getLanguages(), gameData: builder.gameData };
  } finally {
    wires.restore();
    Object.assign(console, saved);
    fs.rmSync(input, { recursive: true, force: true });
    fs.rmSync(working, { recursive: true, force: true });
  }
};

describe('a deployment taking both kinds of data from local files', () => {
  it('cold starts and updates without reaching the network at all', async () => {
    const run = await runWithNoNetwork();

    assert.deepEqual(run.reached, []);
    assert.deepEqual(run.languages, ['eng_us', 'ger_de']);
    assert.ok('JEDIKNIGHTLUKE' in run.gameData.unitData);
  });

  // A deployment that was never meant to reach swgoh-comlink should not be told about it. Every
  // warning that fires on a correct configuration is one that teaches an operator to skim past the
  // next one.
  it('says nothing about swgoh-comlink, or about anything it did not configure', async () => {
    const run = await runWithNoNetwork();
    const log = run.said.join('\n');

    assert.ok(!/comlink/i.test(log), log);
    assert.ok(!/localhost:3000/.test(log), log);
    assert.ok(!/USE_ITEMS|USE_SEGMENTS|USE_UNZIP/.test(log), log);
    assert.ok(!/github|raw\.githubusercontent/i.test(log), log);
  });

  // The startup log is where an operator finds out where their stats came from, and on this path it
  // is the only place that says so.
  it('says which directory it is running from', async () => {
    const run = await runWithNoNetwork();

    assert.ok(run.said.some(line => /Game data source: local files in/.test(line)), run.said.join('\n'));
  });
});
