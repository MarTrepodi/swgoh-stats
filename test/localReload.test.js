// Pins the sidecar story: another process writes fresh files into the input directory and the
// running service picks them up.
//
// This is the one behaviour in the local-file source that cannot be asserted from a single call --
// the whole claim is that nothing restarts and nothing is called by hand. So the real service is
// booted over a directory, the directory is changed underneath it, and the assertion is made through
// /api afterwards. What connects the two is the ordinary update poller on the ordinary interval,
// wound down here from minutes to milliseconds and otherwise untouched: no filesystem watching, no
// second mechanism, and nothing in the production code that knows a test is running.

const { after, before, describe, it } = require('node:test');
const assert = require('node:assert/strict');

const fs = require('fs');
const path = require('path');
const { setTimeout: delay } = require('timers/promises');

const { startFixtureServer, copyOfFixture, snapshotDirectory } = require('./helpers/app');

// 0.005 minutes. UPDATE_INTERVAL is in minutes because that is the unit an operator sets it in; the
// service multiplies it out, so a fraction is a 300ms poll and needs nothing added to support it.
const POLL_INTERVAL_MINUTES = '0.005';

// Long enough to survive a slow machine, short enough that a broken change-detection path fails the
// run rather than hanging it.
const DEADLINE_MS = 10000;

let service;
let input;

before(async () => {
  input = copyOfFixture('statCalcData');
  service = await startFixtureServer('statCalcData', {
    LOCAL_DATA_PATH: input,
    UPDATE_INTERVAL: POLL_INTERVAL_MINUTES
  });
});

after(async () => {
  if (service) await service.close();
  if (input) fs.rmSync(input, { recursive: true, force: true });
});

const read = (name) => JSON.parse(fs.readFileSync(path.join(input, name), 'utf8'));
const write = (name, contents) =>
  fs.writeFileSync(path.join(input, name), JSON.stringify(contents, null, 2), 'utf8');

// Waits for /api to start answering the way `settled` says it should. Polling the answer rather
// than sleeping a fixed time is what keeps this from being either flaky or slow.
const eventually = async (settled) => {
  const deadline = Date.now() + DEADLINE_MS;
  let last;

  while (Date.now() < deadline) {
    last = await settled();
    if (last) return last;
    await delay(50);
  }

  assert.fail(`the service never picked up the change to ${input} within ${DEADLINE_MS}ms`);
};

describe('a sidecar writing fresh files into the input directory', () => {
  it('is noticed on the update interval and adopted without a restart', async () => {
    const before = await service.get('/api/characters/JEDIKNIGHTLUKE');
    assert.equal(before.json().stats.base['Health'], 82172);
    assert.equal((await service.get('/api/characters/FINN')).status, 200);

    // Both kinds of data move at once, which is what a snapshot swap looks like.
    const english = read('eng_us.json');
    english['1'] = 'Vitality';
    write('eng_us.json', english);

    const gameData = read('gameData.json');
    delete gameData.unitData.FINN;
    write('gameData.json', gameData);

    // New stat names, from a language file the service was already serving when it changed.
    const named = await eventually(async () => {
      const response = await service.get('/api/characters/JEDIKNIGHTLUKE');

      return response.json().stats.base['Vitality'] === 82172 ? response : undefined;
    });
    assert.ok(!Object.keys(named.json().stats.base).includes('Health'));

    // And new game data: a unit that no longer exists is no longer a unit.
    await eventually(async () => {
      const response = await service.get('/api/characters/FINN');

      return response.status === 403 ? response : undefined;
    });
  });

  // Polling reads the directory over and over. Reading is all it may ever do.
  it('leaves the input directory exactly as the sidecar wrote it', async () => {
    const before = snapshotDirectory(input);

    await delay(500);

    assert.deepEqual(snapshotDirectory(input), before);
  });
});
