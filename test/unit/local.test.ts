import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { RiscoLocal } from '../../src/lib/local/riscoLocal.js';
import { resetReconnectHistory } from '../../src/lib/local/socket.js';
import { ConnectionLostError, UnauthorizedError } from '../../src/lib/common.js';
import { FakePanel, HAVE_PYRISCO, waitFor } from './helpers.js';

describe('RiscoLocal against pyrisco\'s ScriptedPanel', { skip: !HAVE_PYRISCO && 'set PYRISCO_PATH to a pyrisco checkout' }, () => {
  let panel: FakePanel;
  let local: RiscoLocal | null;

  beforeEach(async () => {
    resetReconnectHistory();
    panel = await FakePanel.start({
      zones: [1, 2, 5], partitions: [1, 2],
      labels: { 1: 'Front door', 2: 'Hall motion ', 5: 'Window' },
      statuses: { 2: 'O---' },
    });
    local = null;
  });

  afterEach(async () => {
    await local?.disconnect();
    await panel.stop();
  });

  test('connects over an encrypted session and reads the panel', async () => {
    local = new RiscoLocal('127.0.0.1', panel.port, '1234');
    await local.connect();
    assert.equal(local.id, '12345678901');
    assert.equal(local.panelCapabilities?.panelModel, 'LightSys');
    assert.deepEqual([...local.zones!.keys()].sort(), [1, 2, 5]);
    assert.equal(local.zones!.get(1)!.name, 'Front door');
    assert.equal(local.zones!.get(2)!.name, 'Hall motion');
    assert.equal(local.zones!.get(2)!.triggered, true);
    assert.equal(local.zones!.get(1)!.triggered, false);
    assert.deepEqual(local.zones!.get(1)!.partitions, [1]);
    assert.deepEqual([...local.partitions!.keys()].sort(), [1, 2]);
    assert.equal(local.partitions!.get(1)!.disarmed, true);
    assert.equal(local.system!.name, 'Home');
    const state = await panel.state();
    assert.equal(state.bad_crc, 0, 'the panel accepted every frame');
    // Everything after RID went out encrypted and was understood.
    const received = (await panel.received())[0];
    assert.ok(received.includes('RMT=1234'));
    assert.ok(received.includes('PNLSERD'));
  });

  test('arms and disarms, receiving the pushed partition status', async () => {
    local = new RiscoLocal('127.0.0.1', panel.port, '1234');
    await local.connect();
    const updates: string[] = [];
    local.addPartitionHandler((id, p) => {
      updates.push(`${id}:${p.armed ? 'armed' : p.partiallyArmed ? 'stay' : 'disarmed'}`);
    });
    assert.equal(await local.partitions!.get(1)!.arm(), true);
    await waitFor(() => updates.includes('1:armed'));
    assert.equal(local.partitions!.get(1)!.armed, true);
    assert.equal(await local.partialArm(2), true);
    await waitFor(() => updates.includes('2:stay'));
    assert.equal(await local.disarm(1), true);
    await waitFor(() => updates.includes('1:disarmed'));
  });

  test('zone pushes and bypass', async () => {
    local = new RiscoLocal('127.0.0.1', panel.port, '1234');
    await local.connect();
    const seen: string[] = [];
    local.addZoneHandler((id, z) => {
      seen.push(`${id}:${z.triggered ? 'open' : 'closed'}:${z.bypassed ? 'bypassed' : ''}:${z.lowBattery ? 'lowbat' : ''}`);
    });
    await panel.push('ZSTT1=O--b');
    await waitFor(() => seen.includes('1:open::lowbat'));
    await local.zones!.get(5)!.bypass(true);
    await waitFor(() => seen.includes('5:closed:bypassed:'));
    // Already bypassed: no toggle is sent.
    await local.bypassZone(5, true);
    await local.bypassZone(5, false);
    await waitFor(() => seen.includes('5:closed::'));
    const received = (await panel.received())[0];
    assert.equal(received.filter((c) => c === 'ZBYPAS=5').length, 2);
  });

  test('zone types padded with spaces or with two digits are read whole', async () => {
    await panel.stop();
    panel = await FakePanel.start({ zones: [1, 2, 5], partitions: [1], zone_types: { 1: ' 5', 2: '12', 5: '  0' } });
    local = new RiscoLocal('127.0.0.1', panel.port, '1234');
    await local.connect();
    assert.equal(local.zones!.get(1)!.type, 5);
    assert.equal(local.zones!.get(2)!.type, 12);
    // Type 0 is an unused zone.
    assert.equal(local.zones!.has(5), false);
  });

  test('a wrong code is an UnauthorizedError', async () => {
    local = new RiscoLocal('127.0.0.1', panel.port, '9999');
    await assert.rejects(local.connect(), UnauthorizedError);
  });

  test('a dropped connection is reported once, and connect() recovers', { timeout: 30_000 }, async () => {
    local = new RiscoLocal('127.0.0.1', panel.port, '1234');
    await local.connect();
    const errors: Error[] = [];
    local.addErrorHandler((e) => {
      errors.push(e); 
    });
    await panel.send({ op: 'reset' });
    await waitFor(() => errors.some((e) => e instanceof ConnectionLostError));
    assert.equal(errors.filter((e) => e instanceof ConnectionLostError).length, 1);
    assert.equal(local.connected, false);
    // An early loss doubles the pause to 10 s; like Home Assistant, retry.
    await assert.rejects(local.connect(), /Not reconnecting for another/);
    await waitFor(() => local!.msUntilReconnect() <= 5_000, 15_000);
    await local.connect();
    assert.equal(local.connected, true);
    assert.equal(await local.arm(1), true);
  });

  test('a silent link fails keep-alive and is reported lost', { timeout: 60_000 }, async () => {
    local = new RiscoLocal('127.0.0.1', panel.port, '1234');
    await local.connect();
    const errors: Error[] = [];
    local.addErrorHandler((e) => {
      errors.push(e); 
    });
    await panel.send({ op: 'silent' });
    await waitFor(() => errors.find((e) => e instanceof ConnectionLostError), 50_000);
    const lost = errors.find((e) => e instanceof ConnectionLostError)!;
    assert.match(lost.message, /Keep-alive failed 3 times/);
  });

  test('a desynchronised session is closed after unreadable frames', { timeout: 20_000 }, async () => {
    local = new RiscoLocal('127.0.0.1', panel.port, '1234');
    await local.connect();
    const errors: Error[] = [];
    local.addErrorHandler((e) => {
      errors.push(e); 
    });
    await panel.send({ op: 'desync' });
    await panel.push('ZSTT1=O---');
    await panel.push('ZSTT1=----');
    const lost = await waitFor(() => errors.find((e) => e instanceof ConnectionLostError), 15_000);
    assert.match(lost.message, /unreadable frames/);
  });
});

describe('RiscoLocal with an unknown encoding', { skip: !HAVE_PYRISCO && 'set PYRISCO_PATH to a pyrisco checkout' }, () => {
  test('fails before opening a connection to the panel', async () => {
    resetReconnectHistory();
    const panel = await FakePanel.start({ zones: [1], partitions: [1] });
    const local = new RiscoLocal('127.0.0.1', panel.port, '1234', { encoding: 'klingon' });
    try {
      await assert.rejects(local.connect(), /encoding is not supported/);
      await assert.rejects(local.connect(), /encoding is not supported/);
      await new Promise((r) => setTimeout(r, 200));
      assert.equal((await panel.state()).sessions, 0);
    } finally {
      await local.disconnect();
      await panel.stop();
    }
  });
});
