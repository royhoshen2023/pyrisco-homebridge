import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Alarm, CloudEvent, RiscoCloud } from '../../src/lib/cloud/riscoCloud.js';
import { OperationError, UnauthorizedError } from '../../src/lib/common.js';
import { FakeCloud } from './fakeCloud.js';
import { waitFor } from './helpers.js';

describe('RiscoCloud against a fake Risco Cloud', () => {
  let cloud: FakeCloud;
  let api: RiscoCloud | null;

  beforeEach(async () => {
    cloud = await new FakeCloud().start();
    api = null;
  });

  afterEach(async () => {
    await api?.close();
    await cloud.stop();
  });

  const make = (password = 'secret') => (api = new RiscoCloud('user', password, '1234', { baseUrl: cloud.baseUrl }));

  test('logs in in three steps and reads state', async () => {
    const api = make();
    await api.login();
    assert.equal(api.siteId, 7);
    assert.equal(api.siteUuid, 'uuid-7');
    const alarm = await api.getState();
    assert.equal(alarm.assumedControlPanelState, false);
    assert.equal(alarm.partitions.get(0)!.disarmed, true);
    assert.equal(alarm.partitions.get(0)!.groups.A, false);
    assert.equal(alarm.zones.get(0)!.name, 'Front door');
    const pin = cloud.requests.find((r) => r.path.endsWith('/Login'))!;
    assert.deepEqual(pin.body, { languageId: 'en', pinCode: '1234' });
  });

  test('wrong password is an UnauthorizedError', async () => {
    await assert.rejects(make('nope').login(), UnauthorizedError);
  });

  test('a login answer without a token that is not a 401 can be retried', async () => {
    cloud.loginErrors = 1;
    const api = make();
    await assert.rejects(api.login(), (error: Error) =>
      error instanceof OperationError && !(error instanceof UnauthorizedError) && /Internal server error/.test(error.message));
    await api.login();
    assert.equal(api.siteId, 7);
  });

  test('arm, partial arm, disarm and bypass', async () => {
    const api = make();
    await api.login();
    assert.equal((await api.arm(0)).partitions.get(0)!.armed, true);
    assert.equal((await api.partialArm(0)).partitions.get(0)!.partiallyArmed, true);
    assert.equal((await api.disarm(0)).partitions.get(0)!.disarmed, true);
    await api.groupArm(0, 'B');
    assert.deepEqual(cloud.requests.at(-1)!.body.partitions, [{ id: 0, groups: [{ id: 1, state: 3 }] }]);
    assert.equal((await api.bypassZone(0, true)).zones.get(0)!.bypassed, true);
    assert.deepEqual(cloud.requests.at(-1)!.body.zones, [{ trouble: 0, ZoneID: 0, Status: 2 }]);
  });

  test('an unreachable panel falls back to the cloud\'s cached state', async () => {
    const api = make();
    await api.login();
    cloud.panelUnreachable = 1;
    const alarm = await api.getState();
    assert.equal(alarm.assumedControlPanelState, true);
  });

  test('an expired session logs in again', async () => {
    const api = make();
    await api.login();
    cloud.expireSessions = 1;
    await api.getState();
    assert.equal(cloud.logins, 2);
  });

  test('SSE pushes state and events', async () => {
    const api = make();
    await api.login();
    const states: Alarm[] = [];
    const events: CloudEvent[][] = [];
    api.addStateHandler((a) => {
      states.push(a); 
    });
    api.addEventHandler((e) => {
      events.push(e); 
    });
    api.subscribeStates();
    await waitFor(() => states.length === 1 && cloud.sseClients === 1);
    assert.equal(states[0].zones.get(0)!.triggered, false);
    cloud.zoneStatus = 1;
    cloud.sendRuntimeUpdate({ LastStatusUpdate: '2026-12-08T10:00:00.1234567Z', LastEventUpdated: '2026-12-08T10:00:00Z' });
    await waitFor(() => states.length === 2 && events.length === 1);
    assert.equal(states[1].zones.get(0)!.triggered, true);
    assert.equal(events[0][0].typeName, 'armed');
    // A stale timestamp changes nothing; the cached state is served without a request.
    cloud.sendRuntimeUpdate({ LastStatusUpdate: '2026-12-08T09:00:00Z' });
    const before = cloud.requests.length;
    assert.equal(await api.getState(), states[1]);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(states.length, 2);
    assert.equal(cloud.requests.length, before);
  });
});
