import type {
  API, Characteristic, DynamicPlatformPlugin, HapStatusError, Logging, PlatformAccessory, PlatformConfig, Service,
} from 'homebridge';

import { PartitionAccessory } from './accessories/partition.js';
import { ZoneAccessory } from './accessories/zone.js';
import { Backend, CloudBackend, LocalBackend, PanelInfo } from './backend.js';
import { ConfigError, RiscoConfig, SensorKind, parseConfig } from './config.js';
import { describe } from './lib/common.js';
import type { Partition, Zone } from './lib/common.js';
import { PLATFORM_NAME, PLUGIN_NAME } from './settings.js';

interface AccessoryContext {
  panelId: string;
  kind: 'partition' | 'zone';
  id: number;
}

/**
 * Connects to the panel and keeps one HomeKit accessory per partition
 * (a security system) and per zone (a sensor).
 */
export class RiscoPlatform implements DynamicPlatformPlugin {
  readonly Service: typeof Service;
  readonly Characteristic: typeof Characteristic;
  readonly settings!: RiscoConfig;
  readonly backend!: Backend;

  /** Accessories restored from the cache, by UUID. */
  private readonly cached = new Map<string, PlatformAccessory>();
  private readonly partitionAccessories = new Map<number, PartitionAccessory>();
  private readonly zoneAccessories = new Map<number, ZoneAccessory>();
  private firstSync = true;

  constructor(
    readonly log: Logging,
    config: PlatformConfig,
    readonly api: API,
    /** For tests; Homebridge passes three arguments. */
    makeBackend?: (log: Logging, settings: RiscoConfig) => Backend,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;
    try {
      this.settings = parseConfig(config);
    } catch (error) {
      if (error instanceof ConfigError) {
        log.error(`Invalid config: ${error.message}. The plugin will not start; ` +
          'its accessories show No Response until the config is fixed.');
        return;
      }
      throw error;
    }
    this.backend = makeBackend ? makeBackend(log, this.settings) : this.settings.connection === 'cloud'
      ? new CloudBackend(log, this.settings)
      : new LocalBackend(log, this.settings);
    this.backend.on('synced', (info: PanelInfo) => this.sync(info));
    this.backend.on('partition', (p: Partition) => this.partitionAccessories.get(p.id)?.update(p));
    this.backend.on('zone', (z: Zone) => this.zoneAccessories.get(z.id)?.update(z));
    this.backend.on('availability', (available: boolean) => {
      for (const a of this.partitionAccessories.values()) {
        a.availability(available);
      }
      for (const a of this.zoneAccessories.values()) {
        a.availability(available);
      }
    });

    api.on('didFinishLaunching', () => this.backend.start());
    api.on('shutdown', () => {
      this.backend.stop().catch((error) => log.debug('Error while disconnecting:', describe(error)));
    });
  }

  communicationFailure(): HapStatusError {
    return new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  /** Called by Homebridge for each accessory restored from its cache. */
  configureAccessory(accessory: PlatformAccessory): void {
    this.cached.set(accessory.UUID, accessory);
    if (!this.backend) {
      // Invalid config: nothing can reach the panel. Keep the accessory, so
      // fixing the config brings it back as it was, but don't let HomeKit
      // show its cached state or accept commands.
      try {
        this.answerNoResponse(accessory);
      } catch (error) {
        this.log.error(`Error restoring ${accessory.displayName} from the cache:`, describe(error));
      }
      return;
    }
    // Attach handlers now, so HomeKit gets "No Response" rather than stale values until the panel answers.
    const context = accessory.context as AccessoryContext;
    try {
      if (context.kind === 'partition') {
        this.partitionAccessories.set(context.id, new PartitionAccessory(this, accessory, context.id));
      } else if (context.kind === 'zone') {
        const kind = this.zoneSensor(context.id);
        if (kind !== 'none') {
          this.zoneAccessories.set(context.id,
            new ZoneAccessory(this, accessory, context.id, kind, this.settings.bypassSwitches));
        }
      }
    } catch (error) {
      // It is set up again when the panel connects.
      this.log.error(`Error restoring ${accessory.displayName} from the cache:`, describe(error));
    }
  }

  /** Answer every read and write of the accessory's status with "No Response". */
  private answerNoResponse(accessory: PlatformAccessory): void {
    const { Characteristic, Service } = this;
    const failure = () => {
      throw this.communicationFailure();
    };
    for (const service of accessory.services) {
      if (service.UUID === Service.AccessoryInformation.UUID) {
        continue;
      }
      for (const characteristic of service.characteristics) {
        if (characteristic.UUID === Characteristic.Name.UUID || characteristic.UUID === Characteristic.ConfiguredName.UUID) {
          continue;
        }
        characteristic.onGet(failure);
        if (characteristic.props.perms.includes(this.api.hap.Perms.PAIRED_WRITE)) {
          characteristic.onSet(failure);
        }
        characteristic.updateValue(this.communicationFailure());
      }
    }
  }

  private zoneSensor(id: number): SensorKind {
    return this.settings.zones.find((z) => z.id === id)?.sensor ?? this.settings.defaultSensor;
  }

  private uuid(panelId: string, kind: string, id: number): string {
    return this.api.hap.uuid.generate(`risco:${panelId}:${kind}:${id}`);
  }

  private accessoryFor(
    info: PanelInfo, kind: 'partition' | 'zone', id: number, name: string, created: PlatformAccessory[],
  ): PlatformAccessory {
    const uuid = this.uuid(info.id, kind, id);
    let accessory = this.cached.get(uuid);
    if (!accessory) {
      this.log.info(`Adding ${kind} ${id}: ${name}`);
      accessory = new this.api.platformAccessory(name, uuid);
      accessory.context = { panelId: info.id, kind, id } satisfies AccessoryContext;
      created.push(accessory);
      this.cached.set(uuid, accessory);
    }
    accessory.getService(this.Service.AccessoryInformation)!
      .setCharacteristic(this.Characteristic.Manufacturer, 'Risco')
      .setCharacteristic(this.Characteristic.Model, `${info.model} ${kind}`)
      .setCharacteristic(this.Characteristic.SerialNumber, `${info.id}-${kind}-${id}`)
      .setCharacteristic(this.Characteristic.FirmwareRevision, info.firmware || '1.0');
    return accessory;
  }

  /**
   * Whether the panel would not describe the accessory's partition or zone
   * this time. It may still be in use, so it is kept, showing No Response.
   */
  private unreadable(accessory: PlatformAccessory): boolean {
    const context = accessory.context as AccessoryContext;
    if (!this.backend.unreadable(context.kind).has(context.id)) {
      return false;
    }
    if (context.kind === 'zone' && this.zoneSensor(context.id) === 'none') {
      return false; // hidden in the settings: remove it anyway
    }
    this.log.warn(`The panel did not describe ${context.kind} ${context.id} (${accessory.displayName}); ` +
      'keeping its accessory, which shows No Response until the panel does.');
    return true;
  }

  /** A session started: create accessories for new objects and show every status. */
  private sync(info: PanelInfo): void {
    const created: PlatformAccessory[] = [];
    const wanted = new Set<string>();

    for (const p of this.backend.allPartitions()) {
      const accessory = this.accessoryFor(info, 'partition', p.id, p.name || `Partition ${p.id}`, created);
      wanted.add(accessory.UUID);
      let handler = this.partitionAccessories.get(p.id);
      if (!handler || handler.accessory !== accessory) {
        handler = new PartitionAccessory(this, accessory, p.id);
        this.partitionAccessories.set(p.id, handler);
      }
      handler.update(p);
    }

    for (const z of this.backend.allZones()) {
      const kind = this.zoneSensor(z.id);
      if (kind === 'none') {
        continue;
      }
      const override = this.settings.zones.find((o) => o.id === z.id)?.name;
      const accessory = this.accessoryFor(info, 'zone', z.id, override || z.name || `Zone ${z.id}`, created);
      wanted.add(accessory.UUID);
      let handler = this.zoneAccessories.get(z.id);
      if (!handler || handler.accessory !== accessory) {
        handler = new ZoneAccessory(this, accessory, z.id, kind, this.settings.bypassSwitches);
        this.zoneAccessories.set(z.id, handler);
      }
      handler.update(z);
    }

    if (created.length > 0) {
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, created);
    }

    // The state used to set up may be a last known one, not live, and kept
    // accessories may have no partition or zone this session.
    const available = this.backend.available;
    for (const [id, a] of this.partitionAccessories) {
      if (!available || !this.backend.partition(id)) {
        a.availability(false);
      }
    }
    for (const [id, a] of this.zoneAccessories) {
      if (!available || !this.backend.zone(id)) {
        a.availability(false);
      }
    }

    // A panel always has a partition: an answer without one is incomplete,
    // and must not remove the accessories (and their HomeKit setup).
    if (this.firstSync && this.backend.allPartitions().length === 0) {
      this.log.warn('The panel reported no partitions; keeping the accessories from the last run.');
      return;
    }

    // Remove what the panel or the config no longer has, once per run: a
    // reconnect that misses an object must not delete its HomeKit setup.
    if (this.firstSync) {
      this.firstSync = false;
      const stale = [...this.cached.values()].filter((a) => !wanted.has(a.UUID) && !this.unreadable(a));
      for (const accessory of stale) {
        this.log.info('Removing accessory no longer on the panel or in the config:', accessory.displayName);
        this.cached.delete(accessory.UUID);
        const context = accessory.context as AccessoryContext;
        if (context.kind === 'partition' && this.partitionAccessories.get(context.id)?.accessory === accessory) {
          this.partitionAccessories.delete(context.id);
        } else if (context.kind === 'zone' && this.zoneAccessories.get(context.id)?.accessory === accessory) {
          this.zoneAccessories.delete(context.id);
        }
      }
      if (stale.length > 0) {
        this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
      }
    }
  }
}
