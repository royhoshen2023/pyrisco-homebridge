import type { EventEmitter } from 'events';
import { describe, test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import type { API, Logging, PlatformAccessory, PlatformConfig } from 'homebridge';

import { LocalBackend } from '../../src/backend.js';
import { RiscoPlatform } from '../../src/platform.js';
import { resetReconnectHistory } from '../../src/lib/local/socket.js';
import { FakePanel, HAVE_PYRISCO, waitFor } from './helpers.js';

// Homebridge's own API object (it is not exported, so load it by path).
const { HomebridgeAPI } = await import(new URL('../../../node_modules/homebridge/dist/api.js', import.meta.url).href);

const NO_RESPONSE = -70402; // HAPStatus.SERVICE_COMMUNICATION_FAILURE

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

/** One Homebridge run of the platform, restoring `cached` as Homebridge would. */
class Run {
  readonly api: API = new HomebridgeAPI();
  readonly registered: PlatformAccessory[] = [];
  readonly unregistered: PlatformAccessory[] = [];
  readonly logged = fakeLog();
  backend!: LocalBackend;

  constructor(port: number, cached: PlatformAccessory[] = []) {
    const events = this.api as unknown as EventEmitter;
    events.on('registerPlatformAccessories', (a: PlatformAccessory[]) => this.registered.push(...a));
    events.on('unregisterPlatformAccessories', (a: PlatformAccessory[]) => this.unregistered.push(...a));
    const config = { platform: 'RiscoPanel', name: 'Risco', host: '127.0.0.1', port, code: '1234' } as PlatformConfig;
    const platform = new RiscoPlatform(this.logged.log, config, this.api,
      (log, settings) => (this.backend = new LocalBackend(log, settings)));
    for (const accessory of cached) {
      platform.configureAccessory(accessory);
    }
    events.emit('didFinishLaunching');
  }

  synced(): boolean {
    return this.logged.lines.some((l) => l.text.startsWith('Connected to'));
  }

  async motion(accessory: PlatformAccessory) {
    const c = accessory.getService(this.api.hap.Service.MotionSensor)!.getCharacteristic(this.api.hap.Characteristic.MotionDetected);
    try {
      return { value: await c.handleGetRequest() };
    } catch (error) {
      return { status: typeof error === 'number' ? error : (error as { hapStatus: number }).hapStatus };
    }
  }
}

const zoneOf = (a: PlatformAccessory) => (a.context as { kind: string; id: number }).kind === 'zone'
  ? (a.context as { id: number }).id : null;

describe('Local: zones the panel refuses to describe', { skip: !HAVE_PYRISCO && 'set PYRISCO_PATH to a pyrisco checkout' }, () => {
  const panels: FakePanel[] = [];
  const runs: Run[] = [];

  beforeEach(() => {
    resetReconnectHistory();
  });

  afterEach(async () => {
    for (const run of runs.splice(0)) {
      await run.backend.stop();
    }
    for (const panel of panels.splice(0)) {
      await panel.stop();
    }
  });

  test('keep their accessories after a restart; only unused zones are removed', async () => {
    // An earlier run set up zones 1 to 4.
    const before = await FakePanel.start({ zones: [1, 2, 3, 4], partitions: [1] });
    panels.push(before);
    const first = new Run(before.port);
    runs.push(first);
    await waitFor(() => first.synced() && first.registered.length === 5, 15000);
    const cached = first.registered;
    await first.backend.stop();
    runs.pop();
    resetReconnectHistory();

    // Now zone 3 is unused, and the panel refuses zone 2's type and zone 4's status.
    const panel = await FakePanel.start({ zones: [1, 2, 4], partitions: [1] });
    panels.push(panel);
    await panel.send({ op: 'rule', command: 'ZTYPE*2?', action: 'refuse' });
    await panel.send({ op: 'rule', command: 'ZSTT*4?', action: 'refuse' });
    const run = new Run(panel.port, cached);
    runs.push(run);
    await waitFor(() => run.synced(), 15000);
    await new Promise((r) => setTimeout(r, 100));

    assert.deepEqual(run.unregistered.map(zoneOf), [3]);
    assert.deepEqual(run.registered, []);
    assert.ok(run.logged.lines.some((l) => l.level === 'warn' && l.text.includes('zone 2')));
    assert.ok(run.logged.lines.some((l) => l.level === 'warn' && l.text.includes('zone 4')));
    const byZone = new Map(cached.map((a) => [zoneOf(a), a]));
    assert.deepEqual(await run.motion(byZone.get(1)!), { value: false });
    assert.deepEqual(await run.motion(byZone.get(2)!), { status: NO_RESPONSE });
    assert.deepEqual(await run.motion(byZone.get(4)!), { status: NO_RESPONSE });
  });
});
