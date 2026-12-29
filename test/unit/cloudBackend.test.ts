import type { EventEmitter } from 'events';
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { API, Characteristic, Logging, PlatformAccessory, PlatformConfig, Service } from 'homebridge';

import { CloudBackend } from '../../src/backend.js';
import { RiscoPlatform } from '../../src/platform.js';
import { FakeCloud } from './fakeCloud.js';
import { waitFor } from './helpers.js';

// Homebridge's own API object (it is not exported, so load it by path).
const { HomebridgeAPI } = await import(new URL('../../../node_modules/homebridge/dist/api.js', import.meta.url).href);

function fakeLog() {
  const lines: { level: string; text: string }[] = [];
  const record = (level: string) => (...args: unknown[]) => {
    lines.push({ level, text: args.map(String).join(' ') });
  };
  const log = Object.assign(record('info'), {
    info: record('info'), warn: record('warn'), error: record('error'), debug: record('debug'),
    success: record('info'), log: record('info'), prefix: 'Risco',
  }) as unknown as Logging;
  return { log, lines };
}

const CONFIG = {
  platform: 'RiscoPanel', name: 'Risco', connection: 'cloud', username: 'user', password: 'secret', pin: '1234',
} as PlatformConfig;

/** The real platform, with Homebridge's API, over the fake cloud. */
class Harness {
  readonly api: API = new HomebridgeAPI();
  readonly registered: PlatformAccessory[] = [];
  readonly unregistered: PlatformAccessory[] = [];
  readonly logged = fakeLog();
  platform!: RiscoPlatform;
  backend!: CloudBackend;

  constructor(private readonly cloud: FakeCloud, private readonly config: PlatformConfig = CONFIG) {
    const events = this.api as unknown as EventEmitter;
    events.on('registerPlatformAccessories', (a: PlatformAccessory[]) => this.registered.push(...a));
    events.on('unregisterPlatformAccessories', (a: PlatformAccessory[]) => this.unregistered.push(...a));
  }

  /** Accessories as Homebridge would restore them from its cache. */
  cache(kind: 'partition' | 'zone', id: number): PlatformAccessory {
    const uuid = this.api.hap.uuid.generate(`risco:uuid-7:${kind}:${id}`);
    const accessory = new this.api.platformAccessory(`${kind} ${id}`, uuid);
    accessory.context = { panelId: 'uuid-7', kind, id };
    this.cached.push(accessory);
    return accessory;
  }

  private readonly cached: PlatformAccessory[] = [];

  start(): void {
    this.platform = new RiscoPlatform(this.logged.log, this.config, this.api, (log, settings) =>
      (this.backend = new CloudBackend(log, settings, { baseUrl: this.cloud.baseUrl })));
    for (const accessory of this.cached) {
      this.platform.configureAccessory(accessory);
    }
    (this.api as unknown as EventEmitter).emit('didFinishLaunching');
  }

  accessory(kind: 'partition' | 'zone', id: number): PlatformAccessory | undefined {
    const uuid = this.api.hap.uuid.generate(`risco:uuid-7:${kind}:${id}`);
    return [...this.cached, ...this.registered].find((a) => a.UUID === uuid);
  }

  /** What HomeKit gets when it reads a characteristic: a value, or the HAP status of the error. */
  async read(kind: 'partition' | 'zone', id: number, service: typeof Service, char: typeof Characteristic) {
    const c = this.accessory(kind, id)!.getService(service as never)!.getCharacteristic(char as never);
    try {
      return { value: await c.handleGetRequest() };
    } catch (error) {
      return { status: typeof error === 'number' ? error : (error as { hapStatus: number }).hapStatus };
    }
  }

  async write(kind: 'partition' | 'zone', id: number, service: typeof Service, char: typeof Characteristic, value: unknown) {
    const c = this.accessory(kind, id)!.getService(service as never)!.getCharacteristic(char as never);
    try {
      await c.handleSetRequest(value as never);
      return { ok: true };
    } catch (error) {
      return { status: typeof error === 'number' ? error : (error as { hapStatus: number }).hapStatus };
    }
  }

  warned(text: string): boolean {
    return this.logged.lines.some((l) => l.level === 'warn' && l.text.includes(text));
  }

  async stop(): Promise<void> {
    await this.backend?.stop();
  }
}

describe('Cloud: No Response while the panel is offline', () => {
  let cloud: FakeCloud;
  let h: Harness;
  const pollMs = CloudBackend.offlinePollMs;
  const NO_RESPONSE = -70402; // HAPStatus.SERVICE_COMMUNICATION_FAILURE

  beforeEach(async () => {
    cloud = await new FakeCloud().start();
    h = new Harness(cloud);
    CloudBackend.offlinePollMs = 100;
  });

  afterEach(async () => {
    CloudBackend.offlinePollMs = pollMs;
    await h.stop();
    await cloud.stop();
  });

  const Svc = () => h.api.hap.Service;
  const Chr = () => h.api.hap.Characteristic;
  const partitionState = () => h.read('partition', 0, Svc().SecuritySystem, Chr().SecuritySystemCurrentState);
  const doorState = () => h.read('zone', 0, Svc().MotionSensor, Chr().MotionDetected);

  test('offline at startup: accessories are set up but show No Response, and commands are not sent', async () => {
    cloud.offline = true;
    h.start();
    await waitFor(() => h.accessory('partition', 0) && h.accessory('zone', 1));
    await waitFor(() => h.warned('not answering Risco Cloud'));
    assert.equal(h.backend.available, false);
    assert.deepEqual(await partitionState(), { status: NO_RESPONSE });
    assert.deepEqual(await doorState(), { status: NO_RESPONSE });

    const before = cloud.requests.filter((r) => r.path.endsWith('/PartArm')).length;
    const T = Chr().SecuritySystemTargetState;
    assert.deepEqual(await h.write('partition', 0, Svc().SecuritySystem, T, T.AWAY_ARM), { status: NO_RESPONSE });
    assert.equal(cloud.requests.filter((r) => r.path.endsWith('/PartArm')).length, before);

    // The panel comes back: the next poll shows the live state.
    cloud.offline = false;
    cloud.armedState = 3;
    await waitFor(() => h.backend.available, 3000);
    const C = Chr().SecuritySystemCurrentState;
    assert.deepEqual(await partitionState(), { value: C.AWAY_ARM });
  });

  test('the panel going offline while running shows No Response, not the cached state', async () => {
    h.start();
    await waitFor(() => h.backend?.available && cloud.sseClients === 1);
    const C = Chr().SecuritySystemCurrentState;
    assert.deepEqual(await partitionState(), { value: C.DISARMED });

    cloud.offline = true;
    cloud.sendRuntimeUpdate({ IsOffline: true });
    await waitFor(() => !h.backend.available);
    assert.deepEqual(await partitionState(), { status: NO_RESPONSE });

    // Back online: the stream says so and the state is read again.
    cloud.offline = false;
    cloud.armedState = 2;
    cloud.sendRuntimeUpdate({ IsOffline: false });
    await waitFor(() => h.backend.available);
    assert.deepEqual(await partitionState(), { value: C.STAY_ARM });
  });

  test('a command answered from the cache fails, and the cached state is not shown', async () => {
    h.start();
    await waitFor(() => h.backend?.available);
    cloud.offline = true; // the stream has not reported it yet
    const T = Chr().SecuritySystemTargetState;
    assert.deepEqual(await h.write('partition', 0, Svc().SecuritySystem, T, T.AWAY_ARM), { status: NO_RESPONSE });
    assert.equal(h.backend.available, false);
    assert.ok(h.logged.lines.some((l) => l.level === 'error' && l.text.includes('was not confirmed')));
    assert.deepEqual(await partitionState(), { status: NO_RESPONSE });
    cloud.offline = false;
    await waitFor(() => h.backend.available, 3000);
  });
});

describe('Cloud: an answer without the partition and zone lists', () => {
  let cloud: FakeCloud;
  let h: Harness;
  const pollMs = CloudBackend.offlinePollMs;

  beforeEach(async () => {
    cloud = await new FakeCloud().start();
    h = new Harness(cloud);
    CloudBackend.offlinePollMs = 100;
  });

  afterEach(async () => {
    CloudBackend.offlinePollMs = pollMs;
    await h.stop();
    await cloud.stop();
  });

  const Svc = () => h.api.hap.Service;
  const Chr = () => h.api.hap.Characteristic;

  test('does not remove the cached accessories; the next full answer sets them up', async () => {
    h.cache('partition', 0);
    h.cache('zone', 0);
    h.cache('zone', 1);
    cloud.omitLists = 2;
    h.start();
    await waitFor(() => h.warned('without the list of partitions and zones'));
    assert.deepEqual(h.unregistered, []);
    await waitFor(() => h.backend.available, 3000);
    assert.deepEqual(h.unregistered, []);
    assert.deepEqual(h.registered, []);
    const C = Chr().SecuritySystemCurrentState;
    assert.deepEqual(await h.read('partition', 0, Svc().SecuritySystem, Chr().SecuritySystemCurrentState),
      { value: C.DISARMED });
  });

});

describe('Platform: a first sync with no partitions', () => {
  test('keeps the cached accessories', async () => {
    const cloud = await new FakeCloud().start();
    const h = new Harness(cloud);
    h.cache('partition', 0);
    h.cache('zone', 0);
    const realState = cloud.state.bind(cloud);
    cloud.state = () => ({ ...realState(), partitions: [], zones: [] });
    try {
      h.start();
      await waitFor(() => h.warned('reported no partitions'));
      assert.deepEqual(h.unregistered, []);
    } finally {
      await h.stop();
      await cloud.stop();
    }
  });
});

describe('Platform: invalid config', () => {
  test('cached accessories show No Response and accept no commands', async () => {
    const cloud = await new FakeCloud().start();
    const noPin = { ...CONFIG };
    delete noPin.pin;
    const h = new Harness(cloud, noPin);
    const { Service: S, Characteristic: C } = h.api.hap;
    // As a previous run left them: armed away, door open, bypass on.
    const partition = h.cache('partition', 0);
    partition.addService(S.SecuritySystem)
      .updateCharacteristic(C.SecuritySystemCurrentState, C.SecuritySystemCurrentState.AWAY_ARM)
      .updateCharacteristic(C.SecuritySystemTargetState, C.SecuritySystemTargetState.AWAY_ARM);
    const zone = h.cache('zone', 0);
    zone.addService(S.MotionSensor).updateCharacteristic(C.MotionDetected, true);
    zone.addService(S.Switch, 'Front door Bypass', 'bypass').updateCharacteristic(C.On, true);
    try {
      h.start();
      assert.ok(h.logged.lines.some((l) => l.level === 'error' && l.text.includes('Invalid config')));
      const NO_RESPONSE = -70402;
      assert.deepEqual(await h.read('partition', 0, S.SecuritySystem, C.SecuritySystemCurrentState), { status: NO_RESPONSE });
      assert.deepEqual(await h.read('partition', 0, S.SecuritySystem, C.SecuritySystemTargetState), { status: NO_RESPONSE });
      assert.deepEqual(await h.read('zone', 0, S.MotionSensor, C.MotionDetected), { status: NO_RESPONSE });
      const T = C.SecuritySystemTargetState;
      assert.deepEqual(await h.write('partition', 0, S.SecuritySystem, T, T.DISARM), { status: NO_RESPONSE });
      assert.deepEqual(await h.write('zone', 0, S.Switch, C.On, false), { status: NO_RESPONSE });
      // Kept for when the config is fixed, and nothing was sent anywhere.
      assert.deepEqual(h.unregistered, []);
      assert.deepEqual(cloud.requests, []);
      assert.equal(cloud.logins, 0);
    } finally {
      await cloud.stop();
    }
  });
});
