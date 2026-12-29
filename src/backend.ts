/**
 * Keeps a connection to the panel alive for the platform, over either
 * backend, and turns its updates into a common stream of events.
 */

import { EventEmitter } from 'events';
import type { Logging } from 'homebridge';

import type { ArmAction, RiscoConfig } from './config.js';
import { Alarm, CloudEvent, CloudOptions, RiscoCloud } from './lib/cloud/riscoCloud.js';
import {
  ConnectionLostError, GroupName, MaxRetriesError, OperationError, Partition, UnauthorizedError, Zone, describe,
} from './lib/common.js';
import type { LocalSystem } from './lib/local/models.js';
import { RiscoLocal } from './lib/local/riscoLocal.js';

const MIN_RETRY = 10_000;
const MAX_RETRY = 300_000;

export interface PanelInfo {
  /** Stable and unique: the panel serial or the cloud site UUID. */
  id: string;
  name: string;
  model: string;
  firmware: string;
}

/**
 * Events:
 * - `synced` (info): a session started and every partition and zone was read.
 * - `partition` (partition), `zone` (zone): a status changed.
 * - `availability` (available: boolean).
 */
export abstract class Backend extends EventEmitter {
  protected readonly partitions = new Map<number, Partition>();
  protected readonly zones = new Map<number, Zone>();
  private _available = false;
  protected stopped = false;
  private readonly timers = new Set<() => void>();
  info: PanelInfo | null = null;

  constructor(protected readonly log: Logging, protected readonly config: RiscoConfig) {
    super();
  }

  get available(): boolean {
    return this._available;
  }

  protected setAvailable(available: boolean): void {
    if (available !== this._available) {
      this._available = available;
      this.safeEmit('availability', available);
    }
  }

  /**
   * Emit to the platform's listeners, logging what they throw: an error in
   * HomeKit bookkeeping must never escape into the connection code.
   */
  protected safeEmit(event: string, ...args: unknown[]): void {
    try {
      this.emit(event, ...args);
    } catch (error) {
      this.log.error(`Error updating HomeKit (${event}):`, describe(error));
    }
  }

  /** Run a task in the background, logging anything it throws. */
  protected background(name: string, task: Promise<void>): void {
    task.catch((error) => this.log.error(`Unexpected error while ${name}:`, describe(error)));
  }

  partition(id: number): Partition | undefined {
    return this.partitions.get(id);
  }

  zone(id: number): Zone | undefined {
    return this.zones.get(id);
  }

  allPartitions(): Partition[] {
    return [...this.partitions.values()];
  }

  allZones(): Zone[] {
    return [...this.zones.values()];
  }

  /**
   * Ids the last session could not read but that may be in use: their
   * accessories are kept, showing No Response.
   */
  unreadable(kind: 'partition' | 'zone'): ReadonlySet<number> {
    void kind;
    return new Set();
  }

  abstract start(): void;
  abstract stop(): Promise<void>;
  abstract perform(partitionId: number, action: ArmAction | 'disarm'): Promise<void>;
  abstract bypass(zoneId: number, bypass: boolean): Promise<void>;

  protected updatePartition(partition: Partition): void {
    this.partitions.set(partition.id, partition);
    this.safeEmit('partition', partition);
  }

  protected updateZone(zone: Zone): void {
    this.zones.set(zone.id, zone);
    this.safeEmit('zone', zone);
  }

  /** Sleep, waking early if stopped. */
  protected wait(ms: number): Promise<void> {
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | undefined = undefined;
      const done = () => {
        clearTimeout(timer);
        this.timers.delete(done);
        resolve();
      };
      timer = setTimeout(done, ms);
      this.timers.add(done);
    });
  }

  protected wakeAll(): void {
    for (const done of [...this.timers]) {
      done();
    }
  }
}

export class LocalBackend extends Backend {
  private readonly local: RiscoLocal;
  private connecting = false;
  private troubles = '';

  constructor(log: Logging, config: RiscoConfig) {
    super(log, config);
    this.local = new RiscoLocal(config.host, config.port, config.code, {
      encoding: config.encoding,
      concurrency: config.concurrency,
      communicationDelay: config.communicationDelay,
      debug: (message) => log.debug(message),
      onHandlerError: (error) => log.error('Error handling a panel update:', describe(error)),
    });
    this.local.addPartitionHandler((_, p) => this.updatePartition(p));
    this.local.addZoneHandler((_, z) => this.updateZone(z));
    this.local.addSystemHandler((s) => this.systemChanged(s));
    this.local.addEventHandler((event) => {
      if (this.config.logEvents) {
        this.log.info('Panel event:', event);
      }
    });
    this.local.addErrorHandler((error) => this.onError(error));
  }

  start(): void {
    this.background('connecting to the panel', this.connectLoop());
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.wakeAll();
    await this.local.disconnect();
  }

  private onError(error: Error): void {
    if (error instanceof ConnectionLostError) {
      this.log.warn(`${describe(error)}; reconnecting`);
      this.setAvailable(false);
      this.background('connecting to the panel', this.connectLoop());
    } else {
      this.log.debug('Panel reported:', describe(error));
    }
  }

  private async connectLoop(): Promise<void> {
    if (this.connecting) {
      return;
    }
    this.connecting = true;
    try {
      let delay = MIN_RETRY;
      while (!this.stopped) {
        try {
          await this.local.connect();
          break;
        } catch (error) {
          if (error instanceof UnauthorizedError) {
            // Retrying a wrong code fills the panel's log with false-code events.
            this.log.error('The panel rejected the access code. Fix "code" in the config and restart Homebridge.');
            return;
          }
          const wait = Math.max(delay, this.local.msUntilReconnect());
          this.log.warn(`Cannot connect to the panel at ${this.config.host}:${this.config.port}: ${describe(error)}. ` +
            `Retrying in ${Math.round(wait / 1000)} s.`);
          await this.wait(wait);
          delay = Math.min(delay * 2, MAX_RETRY);
        }
      }
      if (this.stopped) {
        await this.local.disconnect();
        return;
      }
      const caps = this.local.panelCapabilities!;
      this.info = {
        id: this.local.id!,
        name: this.local.system?.name || this.config.name,
        model: caps.panelModel,
        firmware: caps.panelFirmware,
      };
      this.log.info(`Connected to ${caps.panelModel} panel ${this.info.id} (firmware ${caps.panelFirmware}): ` +
        `${this.local.partitions!.size} partition(s), ${this.local.zones!.size} zone(s).`);
      this.partitions.clear();
      this.zones.clear();
      for (const p of this.local.partitions!.values()) {
        this.partitions.set(p.id, p.clone());
      }
      for (const z of this.local.zones!.values()) {
        this.zones.set(z.id, z.clone());
      }
      if (this.local.system) {
        this.systemChanged(this.local.system);
      }
      this.setAvailable(true);
      this.safeEmit('synced', this.info);
    } finally {
      this.connecting = false;
    }
  }

  private systemChanged(system: LocalSystem): void {
    const troubles = system.troubles.join(', ');
    if (troubles !== this.troubles) {
      if (troubles) {
        this.log.warn('Panel troubles:', troubles);
      } else if (this.troubles) {
        this.log.info('Panel troubles cleared');
      }
      this.troubles = troubles;
    }
  }

  override unreadable(kind: 'partition' | 'zone'): ReadonlySet<number> {
    return kind === 'zone' ? this.local.refusedZones : this.local.refusedPartitions;
  }

  async perform(partitionId: number, action: ArmAction | 'disarm'): Promise<void> {
    let ok: boolean;
    if (action === 'disarm') {
      ok = await this.local.disarm(partitionId);
    } else if (action === 'arm') {
      ok = await this.local.arm(partitionId);
    } else if (action === 'partial') {
      ok = await this.local.partialArm(partitionId);
    } else if (action.startsWith('group-')) {
      ok = await this.local.groupArm(partitionId, action.slice(6) as GroupName);
    } else {
      throw new OperationError(`Arm mode ${action} is not enabled`);
    }
    if (!ok) {
      throw new OperationError(`The panel did not acknowledge ${action} for partition ${partitionId}`);
    }
    // The new status arrives as a push.
  }

  async bypass(zoneId: number, bypass: boolean): Promise<void> {
    await this.local.bypassZone(zoneId, bypass);
  }
}

export class CloudBackend extends Backend {
  /** How often to ask Risco Cloud again while the panel is not answering it. */
  static offlinePollMs = 60_000;
  private cloud: RiscoCloud;
  private running = false;
  private synced = false;
  private loggedIn = false;
  /** RiscoCloud answers from its cache: the panel is not reachable. */
  private panelOffline = false;
  private polling = false;
  private warnedIncomplete = false;

  /** `cloudOptions` is for tests. */
  constructor(log: Logging, config: RiscoConfig, cloudOptions: CloudOptions = {}) {
    super(log, config);
    this.cloud = new RiscoCloud(config.username, config.password, config.pin, {
      ...cloudOptions,
      language: config.language,
      onHandlerError: (error) => log.error('Error handling a cloud update:', describe(error)),
    });
    this.cloud.addStateHandler((alarm) => this.onState(alarm));
    this.cloud.addErrorHandler((error) => this.onError(error));
    this.cloud.addEventHandler((events) => this.onEvents(events));
  }

  start(): void {
    this.background('connecting to Risco Cloud', this.run());
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.loggedIn = false;
    this.wakeAll();
    await this.cloud.close();
  }

  private async run(): Promise<void> {
    if (this.running) {
      return;
    }
    this.running = true;
    try {
      let delay = MIN_RETRY;
      while (!this.stopped) {
        try {
          this.loggedIn = false;
          await this.cloud.close();
          this.synced = false;
          await this.cloud.login();
          this.loggedIn = true;
          this.cloud.subscribeStates();
          this.log.info(`Logged in to Risco Cloud, site "${this.cloud.siteName}".`);
          return;
        } catch (error) {
          if (error instanceof UnauthorizedError) {
            this.log.error(`Risco Cloud refused the login: ${describe(error)}. Fix the config and restart Homebridge.`);
            return;
          }
          this.log.warn(`Cannot log in to Risco Cloud: ${describe(error)}. Retrying in ${Math.round(delay / 1000)} s.`);
          await this.wait(delay);
          delay = Math.min(delay * 2, MAX_RETRY);
        }
      }
    } finally {
      this.running = false;
    }
  }

  private onError(error: unknown): void {
    if (error instanceof MaxRetriesError) {
      this.log.warn(`Lost the Risco Cloud event stream: ${describe(error.lastError)}; logging in again`);
      this.loggedIn = false;
      this.setAvailable(false);
      this.background('connecting to Risco Cloud', this.run());
    } else {
      this.log.debug('Risco Cloud stream error, reconnecting:', describe(error));
    }
  }

  private onEvents(events: CloudEvent[]): void {
    if (this.config.logEvents) {
      for (const event of events) {
        this.log.info('Panel event:', event.text);
      }
    }
  }

  private onState(alarm: Alarm): void {
    if (!this.synced) {
      // Accessories are created from the first answer, and accessories it
      // leaves out are removed: wait for one that lists both.
      if (!Array.isArray(alarm.raw.partitions) || !Array.isArray(alarm.raw.zones)) {
        if (!this.warnedIncomplete) {
          this.warnedIncomplete = true;
          this.log.warn('Risco Cloud answered without the list of partitions and zones; ' +
            'waiting for a full answer before setting up accessories.');
        }
        this.schedulePoll();
        return;
      }
      this.partitions.clear();
      this.zones.clear();
      for (const p of alarm.partitions.values()) {
        this.partitions.set(p.id, p);
      }
      for (const z of alarm.zones.values()) {
        this.zones.set(z.id, z);
      }
      this.info = {
        id: this.cloud.siteUuid ?? String(this.cloud.siteId),
        name: this.cloud.siteName ?? this.config.name,
        model: 'Risco Cloud',
        firmware: '',
      };
      this.synced = true;
      this.setPanelOffline(alarm.assumedControlPanelState);
      this.safeEmit('synced', this.info);
      return;
    }
    if (alarm.assumedControlPanelState) {
      // RiscoCloud's last known state, not the panel's: don't show it as live.
      this.setPanelOffline(true);
      return;
    }
    this.apply(alarm);
    this.setPanelOffline(false);
  }

  /**
   * Show "No Response" while RiscoCloud cannot reach the panel, and keep
   * asking until it can.
   */
  private setPanelOffline(offline: boolean): void {
    if (offline && !this.panelOffline) {
      this.log.warn('The panel is not answering Risco Cloud; accessories show No Response until it does.');
    } else if (!offline && this.panelOffline) {
      this.log.info('The panel is answering Risco Cloud again.');
    }
    this.panelOffline = offline;
    this.setAvailable(!offline);
    if (offline) {
      this.schedulePoll();
    }
  }

  private schedulePoll(): void {
    if (!this.polling && !this.stopped) {
      this.polling = true;
      this.background('asking Risco Cloud for the panel state', this.poll());
    }
  }

  private async poll(): Promise<void> {
    try {
      while (!this.stopped && this.loggedIn && (!this.synced || this.panelOffline)) {
        await this.wait(CloudBackend.offlinePollMs);
        if (this.stopped || !this.loggedIn) {
          break;
        }
        try {
          await this.cloud.refreshState(); // the answer arrives through onState
        } catch (error) {
          this.log.debug('Risco Cloud state request failed:', describe(error));
        }
      }
    } finally {
      this.polling = false;
    }
  }

  /** Apply what an answer carries; control answers may leave out zones. */
  private apply(alarm: Alarm): void {
    for (const p of alarm.partitions.values()) {
      this.updatePartition(p);
    }
    for (const z of alarm.zones.values()) {
      this.updateZone(z);
    }
  }

  /** Apply a command's answer, unless it is RiscoCloud's cached state. */
  private applyCommandAnswer(alarm: Alarm, what: string): void {
    if (alarm.assumedControlPanelState) {
      this.setPanelOffline(true);
      throw new OperationError(`The panel did not answer Risco Cloud; ${what} was not confirmed`);
    }
    this.apply(alarm);
  }

  private requireOnline(): void {
    if (!this.available) {
      throw new OperationError('The panel cannot be reached through Risco Cloud');
    }
  }

  async perform(partitionId: number, action: ArmAction | 'disarm'): Promise<void> {
    this.requireOnline();
    let alarm: Alarm;
    if (action === 'disarm') {
      alarm = await this.cloud.disarm(partitionId);
    } else if (action === 'arm') {
      alarm = await this.cloud.arm(partitionId);
    } else if (action === 'partial') {
      alarm = await this.cloud.partialArm(partitionId);
    } else if (action.startsWith('group-')) {
      alarm = await this.cloud.groupArm(partitionId, action.slice(6) as GroupName);
    } else {
      throw new OperationError(`Arm mode ${action} is not enabled`);
    }
    this.applyCommandAnswer(alarm, `${action} of partition ${partitionId}`);
  }

  async bypass(zoneId: number, bypass: boolean): Promise<void> {
    this.requireOnline();
    this.applyCommandAnswer(await this.cloud.bypassZone(zoneId, bypass), `bypass of zone ${zoneId}`);
  }
}
