import type { CharacteristicValue, PlatformAccessory, Service } from 'homebridge';

import type { ArmAction } from '../config.js';
import type { GroupName, Partition } from '../lib/common.js';
import { describe } from '../lib/common.js';
import type { RiscoPlatform } from '../platform.js';

type Mode = 'away' | 'stay' | 'night';

/** A partition, shown in HomeKit as a security system. */
export class PartitionAccessory {
  private readonly service: Service;
  /** The mode HomeKit last asked for, to tell modes that share a panel state apart. */
  private lastMode: Mode | null = null;
  private target: number;

  constructor(
    private readonly platform: RiscoPlatform,
    readonly accessory: PlatformAccessory,
    readonly partitionId: number,
  ) {
    const { Characteristic, Service } = platform;
    const T = Characteristic.SecuritySystemTargetState;
    this.service = accessory.getService(Service.SecuritySystem) ?? accessory.addService(Service.SecuritySystem);
    this.service.setCharacteristic(Characteristic.Name, accessory.displayName);
    this.target = T.DISARM;

    const modes = platform.settings.armModes;
    const valid = [T.DISARM];
    if (modes.away !== 'none') {
      valid.push(T.AWAY_ARM);
    }
    if (modes.stay !== 'none') {
      valid.push(T.STAY_ARM);
    }
    if (modes.night !== 'none') {
      valid.push(T.NIGHT_ARM);
    }
    this.service.getCharacteristic(T).setProps({ validValues: valid.sort() });

    this.service.getCharacteristic(Characteristic.SecuritySystemCurrentState)
      .onGet(() => this.currentState(this.require()));
    this.service.getCharacteristic(T)
      .onGet(() => {
        this.require();
        return this.target;
      })
      .onSet((value) => this.setTarget(value));
    this.service.getCharacteristic(Characteristic.SecuritySystemAlarmType)
      .onGet(() => (this.require().triggered ? 1 : 0));
  }

  private require(): Partition {
    const partition = this.platform.backend.partition(this.partitionId);
    if (!partition || !this.platform.backend.available) {
      throw this.platform.communicationFailure();
    }
    return partition;
  }

  private actionMatches(action: ArmAction, p: Partition): boolean {
    if (action === 'arm') {
      return p.armed;
    }
    if (action === 'partial') {
      return p.partiallyArmed;
    }
    if (action.startsWith('group-')) {
      return Boolean(p.groups[action.slice(6) as GroupName]);
    }
    return false;
  }

  /** Which HomeKit mode the panel's state is, if any. */
  private modeOf(p: Partition): Mode | null {
    if (p.disarmed && !Object.values(p.groups).some(Boolean)) {
      return null;
    }
    const modes = this.platform.settings.armModes;
    const order: Mode[] = ['away', 'stay', 'night'];
    if (this.lastMode) {
      order.unshift(this.lastMode);
    }
    for (const mode of order) {
      if (modes[mode] !== 'none' && this.actionMatches(modes[mode], p)) {
        return mode;
      }
    }
    // Armed in a way no mode is set up for: the closest HomeKit has.
    return p.armed ? 'away' : 'stay';
  }

  private currentState(p: Partition): number {
    const C = this.platform.Characteristic.SecuritySystemCurrentState;
    if (p.triggered) {
      return C.ALARM_TRIGGERED;
    }
    switch (this.modeOf(p)) {
    case 'away': return C.AWAY_ARM;
    case 'stay': return C.STAY_ARM;
    case 'night': return C.NIGHT_ARM;
    default: return C.DISARMED;
    }
  }

  private targetFor(current: number): number {
    const C = this.platform.Characteristic.SecuritySystemCurrentState;
    // The current and target values coincide except for ALARM_TRIGGERED.
    return current === C.ALARM_TRIGGERED ? this.target : current;
  }

  private async setTarget(value: CharacteristicValue): Promise<void> {
    const T = this.platform.Characteristic.SecuritySystemTargetState;
    this.require();
    const modes = this.platform.settings.armModes;
    let mode: Mode | null;
    let action: ArmAction | 'disarm';
    switch (value) {
    case T.AWAY_ARM: mode = 'away'; action = modes.away; break;
    case T.STAY_ARM: mode = 'stay'; action = modes.stay; break;
    case T.NIGHT_ARM: mode = 'night'; action = modes.night; break;
    default: mode = null; action = 'disarm';
    }
    const previous = this.target;
    const previousMode = this.lastMode;
    this.target = value as number;
    this.lastMode = mode;
    const name = mode ?? 'disarm';
    this.platform.log.info(`${this.accessory.displayName}: ${name === 'disarm' ? 'disarming' : `arming (${name})`}`);
    try {
      await this.platform.backend.perform(this.partitionId, action);
    } catch (error) {
      this.platform.log.error(`${this.accessory.displayName}: ${name} failed: ${describe(error)}`);
      this.target = previous;
      this.lastMode = previousMode;
      setImmediate(() => this.service.updateCharacteristic(T, previous));
      throw this.platform.communicationFailure();
    }
  }

  /** Show a status change from the panel. */
  update(p: Partition): void {
    const { Characteristic } = this.platform;
    const current = this.currentState(p);
    const C = Characteristic.SecuritySystemCurrentState;
    const target = this.targetFor(current);
    // While the panel counts down to arming, keep HomeKit's "Arming..." target.
    const arming = p.arming && current === C.DISARMED && this.target !== Characteristic.SecuritySystemTargetState.DISARM;
    if (!arming && target !== this.target) {
      this.target = target;
      if (current === C.DISARMED) {
        this.lastMode = null;
      }
    }
    this.service.updateCharacteristic(Characteristic.SecuritySystemTargetState, this.target);
    this.service.updateCharacteristic(C, current);
    this.service.updateCharacteristic(Characteristic.SecuritySystemAlarmType, p.triggered ? 1 : 0);
  }

  /** Show that the panel cannot be reached, or can again. */
  availability(available: boolean): void {
    const p = this.platform.backend.partition(this.partitionId);
    if (available && p) {
      this.update(p);
    } else if (!available) {
      this.service.updateCharacteristic(this.platform.Characteristic.SecuritySystemCurrentState,
        this.platform.communicationFailure());
    }
  }
}
