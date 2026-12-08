/**
 * Zones, partitions and the system of a locally connected panel, ported from
 * pyrisco/local/{zone,partition,system}.py. Status strings are flag letters.
 */

import { GROUP_ID_TO_NAME, GroupName, Partition, Zone } from '../common.js';

export interface LocalControl {
  disarm(partitionId: number): Promise<boolean>;
  arm(partitionId: number): Promise<boolean>;
  partialArm(partitionId: number): Promise<boolean>;
  groupArm(partitionId: number, group: GroupName | number): Promise<boolean>;
  bypassZone(zoneId: number, bypass: boolean): Promise<void>;
}

export class LocalPartition implements Partition {
  readonly name: string;

  constructor(
    private readonly panel: LocalControl,
    readonly id: number,
    label: string,
    private status: string,
  ) {
    this.name = label.trim();
  }

  disarm() {
    return this.panel.disarm(this.id);
  }

  arm() {
    return this.panel.arm(this.id);
  }

  partialArm() {
    return this.panel.partialArm(this.id);
  }

  groupArm(group: GroupName | number) {
    return this.panel.groupArm(this.id, group);
  }

  get disarmed(): boolean {
    return !(this.armed || this.partiallyArmed);
  }

  get partiallyArmed(): boolean {
    return this.status.includes('H');
  }

  get armed(): boolean {
    return this.status.includes('A');
  }

  get triggered(): boolean {
    return this.status.includes('a');
  }

  get ready(): boolean {
    return this.status.includes('R');
  }

  get arming(): boolean {
    return false;
  }

  get groups(): Partial<Record<GroupName, boolean>> {
    const groups: Partial<Record<GroupName, boolean>> = {};
    GROUP_ID_TO_NAME.forEach((name, g) => {
      groups[name] = this.status.includes(String(g + 1));
    });
    return groups;
  }

  updateStatus(status: string): void {
    this.status = status;
  }

  clone(): LocalPartition {
    return Object.assign(Object.create(LocalPartition.prototype), this);
  }
}

export class LocalZone implements Zone {
  readonly name: string;
  private readonly groupBits: number;

  constructor(
    private readonly panel: LocalControl,
    readonly id: number,
    private status: string,
    readonly type: number,
    label: string,
    private readonly partitionMask: string,
    groups: string,
    readonly tech: string,
  ) {
    this.name = label.trim();
    this.groupBits = parseInt(groups, 16) || 0;
  }

  bypass(bypass: boolean) {
    return this.panel.bypassZone(this.id, bypass);
  }

  get triggered(): boolean {
    return this.status.includes('O');
  }

  /** Is the zone causing an alarm. */
  get alarmed(): boolean {
    return this.status.includes('a');
  }

  get armed(): boolean {
    return this.status.includes('A');
  }

  get bypassed(): boolean {
    return this.status.includes('Y');
  }

  get lowBattery(): boolean {
    return this.status.includes('b');
  }

  /** Groups the zone belongs to. */
  get groups(): GroupName[] {
    return GROUP_ID_TO_NAME.filter((_, i) => (this.groupBits & (1 << i)) > 0);
  }

  /** Partitions the zone belongs to (1-based). */
  get partitions(): number[] {
    const result: number[] = [];
    [...this.partitionMask].forEach((ch, i) => {
      const c = parseInt(ch, 16);
      for (let p = 0; p < 4; p++) {
        if ((c & (1 << p)) > 0) {
          result.push(i * 4 + p + 1);
        }
      }
    });
    return result;
  }

  updateStatus(status: string): void {
    this.status = status;
  }

  clone(): LocalZone {
    return Object.assign(Object.create(LocalZone.prototype), this);
  }
}

export class LocalSystem {
  readonly name: string;

  constructor(label: string, private status: string) {
    this.name = label.trim();
  }

  get lowBatteryTrouble() {
    return this.status.includes('B'); 
  }
  get acTrouble() {
    return this.status.includes('A'); 
  }
  get monitoringStation1Trouble() {
    return this.status.includes('1'); 
  }
  get monitoringStation2Trouble() {
    return this.status.includes('2'); 
  }
  get monitoringStation3Trouble() {
    return this.status.includes('3'); 
  }
  get phoneLineTrouble() {
    return this.status.includes('P'); 
  }
  get clockTrouble() {
    return this.status.includes('C'); 
  }
  get boxTamper() {
    return this.status.includes('X'); 
  }
  get programmingMode() {
    return this.status.includes('I'); 
  }

  /** Names of the troubles currently reported. */
  get troubles(): string[] {
    const all: [boolean, string][] = [
      [this.lowBatteryTrouble, 'low battery'],
      [this.acTrouble, 'AC power'],
      [this.monitoringStation1Trouble, 'monitoring station 1'],
      [this.monitoringStation2Trouble, 'monitoring station 2'],
      [this.monitoringStation3Trouble, 'monitoring station 3'],
      [this.phoneLineTrouble, 'phone line'],
      [this.clockTrouble, 'clock'],
      [this.boxTamper, 'box tamper'],
    ];
    return all.filter(([on]) => on).map(([, name]) => name);
  }

  updateStatus(status: string): void {
    this.status = status;
  }

  clone(): LocalSystem {
    return Object.assign(Object.create(LocalSystem.prototype), this);
  }
}
