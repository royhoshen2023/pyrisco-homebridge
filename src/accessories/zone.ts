import type { CharacteristicValue, PlatformAccessory, Service } from 'homebridge';

import type { SensorKind } from '../config.js';
import type { Zone } from '../lib/common.js';
import { describe } from '../lib/common.js';
import type { RiscoPlatform } from '../platform.js';

/** A zone, shown in HomeKit as a sensor, with an optional bypass switch. */
export class ZoneAccessory {
  private readonly sensor: Service;
  private readonly bypassSwitch: Service | null;

  constructor(
    private readonly platform: RiscoPlatform,
    readonly accessory: PlatformAccessory,
    readonly zoneId: number,
    readonly kind: Exclude<SensorKind, 'none'>,
    withBypass: boolean,
  ) {
    const { Characteristic, Service } = platform;
    const types = {
      motion: Service.MotionSensor,
      contact: Service.ContactSensor,
      occupancy: Service.OccupancySensor,
    };
    // A sensor type changed in the config replaces the old service.
    for (const [k, type] of Object.entries(types)) {
      const old = accessory.getService(type);
      if (old && k !== kind) {
        accessory.removeService(old);
      }
    }
    this.sensor = accessory.getService(types[kind]) ?? accessory.addService(types[kind]);
    this.sensor.setCharacteristic(Characteristic.Name, accessory.displayName);
    this.sensor.getCharacteristic(this.stateCharacteristic()).onGet(() => this.stateValue(this.require()));
    this.sensor.getCharacteristic(Characteristic.StatusActive).onGet(() => !this.require().bypassed);
    this.sensor.getCharacteristic(Characteristic.StatusLowBattery).onGet(() => this.lowBattery(this.require()));

    const existing = accessory.getServiceById(Service.Switch, 'bypass');
    if (withBypass) {
      this.bypassSwitch = existing ?? accessory.addService(Service.Switch, `${accessory.displayName} Bypass`, 'bypass');
      this.bypassSwitch.setCharacteristic(Characteristic.Name, `${accessory.displayName} Bypass`);
      if (!this.bypassSwitch.testCharacteristic(Characteristic.ConfiguredName)) {
        this.bypassSwitch.addOptionalCharacteristic(Characteristic.ConfiguredName);
        this.bypassSwitch.setCharacteristic(Characteristic.ConfiguredName, `${accessory.displayName} Bypass`);
      }
      this.bypassSwitch.getCharacteristic(Characteristic.On)
        .onGet(() => this.require().bypassed)
        .onSet((value) => this.setBypass(value));
    } else {
      if (existing) {
        accessory.removeService(existing);
      }
      this.bypassSwitch = null;
    }
  }

  private require(): Zone {
    const zone = this.platform.backend.zone(this.zoneId);
    if (!zone || !this.platform.backend.available) {
      throw this.platform.communicationFailure();
    }
    return zone;
  }

  private stateCharacteristic() {
    const { Characteristic } = this.platform;
    switch (this.kind) {
    case 'contact': return Characteristic.ContactSensorState;
    case 'occupancy': return Characteristic.OccupancyDetected;
    default: return Characteristic.MotionDetected;
    }
  }

  private stateValue(zone: Zone): CharacteristicValue {
    const { Characteristic } = this.platform;
    switch (this.kind) {
    case 'contact':
      return zone.triggered
        ? Characteristic.ContactSensorState.CONTACT_NOT_DETECTED
        : Characteristic.ContactSensorState.CONTACT_DETECTED;
    case 'occupancy':
      return zone.triggered
        ? Characteristic.OccupancyDetected.OCCUPANCY_DETECTED
        : Characteristic.OccupancyDetected.OCCUPANCY_NOT_DETECTED;
    default:
      return zone.triggered;
    }
  }

  private lowBattery(zone: Zone): number {
    const L = this.platform.Characteristic.StatusLowBattery;
    return zone.lowBattery ? L.BATTERY_LEVEL_LOW : L.BATTERY_LEVEL_NORMAL;
  }

  private async setBypass(value: CharacteristicValue): Promise<void> {
    this.require();
    const bypass = Boolean(value);
    this.platform.log.info(`${this.accessory.displayName}: ${bypass ? 'bypassing' : 'removing bypass'}`);
    try {
      await this.platform.backend.bypass(this.zoneId, bypass);
    } catch (error) {
      this.platform.log.error(`${this.accessory.displayName}: bypass failed: ${describe(error)}`);
      setImmediate(() => this.bypassSwitch?.updateCharacteristic(this.platform.Characteristic.On, !bypass));
      throw this.platform.communicationFailure();
    }
  }

  /** Show a status change from the panel. */
  update(zone: Zone): void {
    const { Characteristic } = this.platform;
    this.sensor.updateCharacteristic(this.stateCharacteristic(), this.stateValue(zone));
    this.sensor.updateCharacteristic(Characteristic.StatusActive, !zone.bypassed);
    this.sensor.updateCharacteristic(Characteristic.StatusLowBattery, this.lowBattery(zone));
    this.bypassSwitch?.updateCharacteristic(Characteristic.On, zone.bypassed);
  }

  availability(available: boolean): void {
    const zone = this.platform.backend.zone(this.zoneId);
    if (available && zone) {
      this.update(zone);
    } else if (!available) {
      this.sensor.updateCharacteristic(this.stateCharacteristic(), this.platform.communicationFailure());
    }
  }
}
