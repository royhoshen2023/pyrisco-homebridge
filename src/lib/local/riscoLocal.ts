/**
 * A direct TCP connection to a Risco panel, ported from
 * pyrisco/local/risco_local.py.
 *
 * connect() logs in, reads the panel's zones, partitions and system status,
 * then listens for status pushes and dispatches them to handlers. Losing the
 * connection is reported once, as a ConnectionLostError to the error
 * handlers; the consumer then reconnects by calling connect() again.
 */

import {
  CannotConnectError, CommunicationError, ConnectionLostError, GROUP_ID_TO_NAME, GroupName, Handler,
  OperationError, Semaphore, addHandler, callHandlers, describe,
} from '../common.js';
import { LocalControl, LocalPartition, LocalSystem, LocalZone } from './models.js';
import { PanelCapabilities, panelCapabilities } from './panels.js';
import { AsyncQueue, Push, QueueItem, ReadFailure, RiscoSocket, SocketOptions } from './socket.js';

/** Errors kept for an error handler that is not registered yet. */
const MAX_UNDELIVERED_ERRORS = 20;

export interface LocalOptions extends SocketOptions {
  /** Where handler failures are logged. */
  onHandlerError?: (error: unknown) => void;
}

type ErrorHandler = Handler<[Error]>;
type ZoneHandler = Handler<[number, LocalZone]>;
type PartitionHandler = Handler<[number, LocalPartition]>;
type SystemHandler = Handler<[LocalSystem]>;
type EventHandler = Handler<[string]>;
type DefaultHandler = Handler<[string, string, ...string[]]>;

function parseIntStrict(text: string): number {
  // Some panels answer ZSTT*1 as ZSTT1; accept either.
  const cleaned = text.replace(/^\*/, '');
  if (!/^\d+$/.test(cleaned)) {
    throw new OperationError(`Unreadable id in push: ${text}`);
  }
  return parseInt(cleaned, 10);
}

export class RiscoLocal implements LocalControl {
  private readonly rs: RiscoSocket;
  private readonly onHandlerError: (error: unknown) => void;
  private capabilities: PanelCapabilities | null = null;
  /** The queue of the session being listened to, or null. */
  private listening: AsyncQueue<QueueItem> | null = null;
  /** Counts disconnect() calls, so connect() can tell one arrived while it ran. */
  private disconnects = 0;
  /** Counts connect() calls, so queued reports can tell their session was replaced. */
  private connects = 0;
  private connecting = false;
  private attemptDone: Promise<void> | null = null;
  private attemptDisconnects = 0;
  private readonly systemHandlers: SystemHandler[] = [];
  private readonly zoneHandlers: ZoneHandler[] = [];
  private readonly partitionHandlers: PartitionHandler[] = [];
  private readonly errorHandlers: ErrorHandler[] = [];
  private readonly defaultHandlers: DefaultHandler[] = [];
  private readonly eventHandlers: EventHandler[] = [];
  private _system: LocalSystem | null = null;
  private _zones: Map<number, LocalZone> | null = null;
  private _partitions: Map<number, LocalPartition> | null = null;
  private _id: string | null = null;
  private legacyPanel = false;
  private reportedUnknown = new Set<string>();
  private leftOut: Error[] = [];
  private readonly _refusedZones = new Set<number>();
  private readonly _refusedPartitions = new Set<number>();
  /** Bounded error backlog for the first handler registered. */
  private undelivered: Error[] = [];
  /** Receive order of the status each object was read with at connect. */
  private snapshots = new Map<string, number>();

  constructor(host: string, port: number, code: string, options: LocalOptions = {}) {
    this.rs = new RiscoSocket(host, port, code, options);
    this.onHandlerError = options.onHandlerError ?? ((error) => console.error('Error in a Risco handler', error));
  }

  get id(): string | null {
    return this._id;
  }

  get zones(): Map<number, LocalZone> | null {
    return this._zones;
  }

  /**
   * Zones and partitions left out of the last connect because the panel
   * refused to describe them: they may be in use, unlike those the panel
   * reported unused.
   */
  get refusedZones(): ReadonlySet<number> {
    return this._refusedZones;
  }

  get refusedPartitions(): ReadonlySet<number> {
    return this._refusedPartitions;
  }

  get partitions(): Map<number, LocalPartition> | null {
    return this._partitions;
  }

  get system(): LocalSystem | null {
    return this._system;
  }

  get panelCapabilities(): PanelCapabilities | null {
    return this.capabilities;
  }

  get connected(): boolean {
    return this.listening !== null && this.rs.connected;
  }

  /** Milliseconds until the socket's reconnect pacing allows another session. */
  msUntilReconnect(): number {
    return this.rs.msUntilReconnect();
  }

  async connect(): Promise<void> {
    const entered = this.disconnects;
    while (this.connecting) {
      if (this.disconnects === this.attemptDisconnects) {
        // Two attempts would share one socket and close each other's sessions.
        throw new CannotConnectError('connect() is already running');
      }
      // The running attempt is failing because of a disconnect(): let it end first.
      await this.attemptDone;
      if (this.disconnects !== entered) {
        throw new CannotConnectError('disconnect() was called while connecting');
      }
    }
    this.connecting = true;
    this.connects++;
    const disconnects = (this.attemptDisconnects = this.disconnects);
    let done!: () => void;
    this.attemptDone = new Promise((resolve) => (done = resolve));
    try {
      await this.doConnect(disconnects);
    } finally {
      this.connecting = false;
      done();
    }
    // Only now, with connect() finished, may handlers act on the new session.
    const connects = this.connects;
    for (const error of this.leftOut) {
      if (this.connects !== connects || this.disconnects !== disconnects) {
        break; // a handler replaced or closed this session: its reports are stale
      }
      this.error(error);
    }
  }

  private async doConnect(disconnects: number): Promise<void> {
    if (this.listening !== null) {
      // Close the previous session and listener first.
      await this.closeSession();
    }
    if (this.disconnects !== disconnects) {
      throw new CannotConnectError('disconnect() was called while connecting');
    }
    this.leftOut = [];
    this._refusedZones.clear();
    this._refusedPartitions.clear();
    this.undelivered = [];
    this.snapshots = new Map();
    await this.rs.connect();
    const session = this.rs.queue;
    try {
      const panelType = await this.rs.sendResultCommand('PNLCNF');
      this.legacyPanel = !panelType.startsWith('RP');
      const firmware = this.legacyPanel ? '' : await this.rs.sendResultCommand('FSVER?');
      this.capabilities = panelCapabilities(panelType, firmware);
      const panelId = await this.rs.sendResultCommand('PNLSERD');
      const zones = await this.getObjects(this.capabilities.maxZones, (id, reports) => this.createZone(id, reports));
      const partitions = await this.getObjects(
        this.capabilities.maxPartitions, (id, reports) => this.createPartition(id, reports));
      const system = await this.initSystem();
      if (this.rs.closing || this.rs.queue !== session || this.disconnects !== disconnects) {
        // disconnect() began or ended as the last answer arrived: never publish this session.
        throw new CommunicationError('disconnect() was called while connecting');
      }
      // A usable panel requires a system and at least one partition.
      if (system === null) {
        throw new OperationError('Failed to read system status');
      }
      if (partitions.size === 0) {
        throw new OperationError('Panel reported no partitions');
      }
      // Publish together: a failed connect keeps the last complete snapshot.
      this._id = panelId;
      this._zones = zones;
      this._partitions = partitions;
      this._system = system;
    } catch (error) {
      const reason = this.rs.closeReason ?? describe(error);
      try {
        await this.rs.disconnect();
      } catch {
        // Preserve the connect failure.
      }
      if (error instanceof OperationError || error instanceof RangeError) {
        // An unparseable reply is a communication failure.
        throw new CannotConnectError(reason, { cause: error });
      }
      throw error;
    }

    this.reportedUnknown = new Set();
    this.discardSetupErrors();
    this.listening = session;
    this.listen(session as AsyncQueue<QueueItem>).catch((error) => this.onHandlerError(error));
  }

  /**
   * Discard recovered setup errors; retain pushes and connection loss.
   */
  private discardSetupErrors(): void {
    const queue = this.rs.queue;
    if (!queue) {
      return;
    }
    for (const item of queue.drain()) {
      if (!(item instanceof Error) || item instanceof ReadFailure) {
        queue.put(item);
      }
    }
  }

  async disconnect(): Promise<void> {
    this.disconnects++; // before any await: a running connect() must see it
    await this.closeSession();
  }

  private async closeSession(): Promise<void> {
    // Detach the listener first; it stops at its next item.
    this.listening = null;
    await this.rs.disconnect();
  }

  addErrorHandler(handler: ErrorHandler): () => void {
    const remove = addHandler(this.errorHandlers, handler);
    const undelivered = this.undelivered;
    this.undelivered = [];
    const connects = this.connects;
    const disconnects = this.disconnects;
    for (const error of undelivered) {
      if (this.connects !== connects || this.disconnects !== disconnects) {
        break; // the handler replaced or closed the session: the rest are stale
      }
      callHandlers([handler], [error], this.onHandlerError);
    }
    return remove;
  }

  addEventHandler(handler: EventHandler) {
    return addHandler(this.eventHandlers, handler);
  }

  addSystemHandler(handler: SystemHandler) {
    return addHandler(this.systemHandlers, handler);
  }

  addZoneHandler(handler: ZoneHandler) {
    return addHandler(this.zoneHandlers, handler);
  }

  addPartitionHandler(handler: PartitionHandler) {
    return addHandler(this.partitionHandlers, handler);
  }

  addDefaultHandler(handler: DefaultHandler) {
    return addHandler(this.defaultHandlers, handler);
  }

  disarm(partitionId: number): Promise<boolean> {
    return this.rs.sendAckCommand(`DISARM=${partitionId}`);
  }

  arm(partitionId: number): Promise<boolean> {
    return this.rs.sendAckCommand(`ARM=${partitionId}`);
  }

  partialArm(partitionId: number): Promise<boolean> {
    return this.rs.sendAckCommand(`STAY=${partitionId}`);
  }

  groupArm(partitionId: number, group: GroupName | number): Promise<boolean> {
    const index = typeof group === 'string' ? GROUP_ID_TO_NAME.indexOf(group) + 1 : group;
    return this.rs.sendAckCommand(`GARM*${index}=${partitionId}`);
  }

  /** Bypass or unbypass a zone; throws CommunicationError without a live session. */
  async bypassZone(zoneId: number, bypass: boolean): Promise<void> {
    if (!this.connected) {
      // ZBYPAS toggles: decide only from a snapshot of a live session.
      throw new CommunicationError('Not connected');
    }
    const zone = this._zones?.get(zoneId);
    if (!zone) {
      throw new OperationError(`Unknown zone ${zoneId}`);
    }
    if (zone.bypassed !== bypass) {
      await this.rs.sendAckCommand(`ZBYPAS=${zoneId}`);
    }
  }

  /** Set the panel's clock. */
  async setTime(time: Date): Promise<void> {
    const pad = (n: number) => String(n).padStart(2, '0');
    const formatted = `${pad(time.getDate())}/${pad(time.getMonth() + 1)}/${time.getFullYear()} ` +
      `${pad(time.getHours())}:${pad(time.getMinutes())}`;
    await this.rs.sendAckCommand(`CLOCK=${formatted}`);
  }

  private async initSystem(): Promise<LocalSystem | null> {
    const label = await this.detail('SYSLBL?', '', this.leftOut);
    let status: string;
    let seq: number;
    try {
      [status, seq] = await this.askTwice('SSTT?');
    } catch (error) {
      if (error instanceof CommunicationError || !(error instanceof OperationError)) {
        throw error;
      }
      return null;
    }
    this.snapshots.set('system', seq);
    return new LocalSystem(label, status);
  }

  /**
   * Read objects 1..max. Concurrency is bounded to command slots so retries
   * run immediately; the first failure fails connect.
   */
  private async getObjects<T extends { id: number }>(
    max: number, create: (id: number, reports: Error[]) => Promise<T | null>,
  ): Promise<Map<number, T>> {
    const slots = new Semaphore(this.rs.concurrency);
    let failed: unknown = null;
    const attempt = async (id: number) => {
      // Publish reports only from the successful object attempt.
      const reports: Error[] = [];
      const result = await create(id, reports);
      this.leftOut.push(...reports);
      return result;
    };
    const read = (id: number) => slots.run(async () => {
      if (failed !== null) {
        return null; // stop on first failure
      }
      try {
        try {
          return await attempt(id);
        } catch (error) {
          if (!(error instanceof CommunicationError) || !this.rs.connected) {
            throw error; // the connection is gone; asking again cannot help
          }
          // Retry a lost answer once; another failure fails connect, not the object.
          return await attempt(id);
        }
      } catch (error) {
        if (failed === null) {
          failed = error; // first in time, not in id order
        }
        return null;
      }
    });
    const ids = Array.from({ length: max }, (_, i) => i + 1);
    const results = await Promise.all(ids.map(read));
    if (failed !== null) {
      throw failed;
    }
    const objects = new Map<number, T>();
    for (const o of results) {
      if (o) {
        objects.set(o.id, o);
      }
    }
    return objects;
  }

  private async createPartition(partitionId: number, reports: Error[]): Promise<LocalPartition | null> {
    let status: string;
    let seq: number;
    try {
      [status, seq] = await this.askTwice(`PSTT${partitionId}?`);
    } catch (error) {
      if (error instanceof CommunicationError || !(error instanceof OperationError)) {
        throw error;
      }
      // How an unused slot answers on some models, but also a partition
      // the panel would not describe this time: keep any accessory it has.
      this._refusedPartitions.add(partitionId);
      return null;
    }
    if (!status.includes('E')) {
      return null;
    }
    const label = await this.detail(`PLBL${partitionId}?`, `Partition ${partitionId}`, reports);
    this.snapshots.set(`partition:${partitionId}`, seq);
    return new LocalPartition(this, partitionId, label, status);
  }

  private async createZone(zoneId: number, reports: Error[]): Promise<LocalZone | null> {
    let zoneType: number;
    try {
      const [typeValue] = await this.askTwice(`ZTYPE*${zoneId}?`);
      // Like Python's int(): the whole answer, ignoring surrounding spaces
      // (some panels answer " 5"); zone types can have two digits.
      if (!/^\s*[+-]?\d+\s*$/.test(typeValue)) {
        throw new RangeError(`Unreadable zone type for zone ${zoneId}: ${JSON.stringify(typeValue)}`);
      }
      zoneType = parseInt(typeValue, 10);
    } catch (error) {
      if (error instanceof CommunicationError || !(error instanceof OperationError)) {
        throw error;
      }
      // An unused slot and a twice-refused zone look the same: omit it, but
      // keep any accessory it has. Only type 0 says that it is unused.
      this._refusedZones.add(zoneId);
      return null;
    }
    if (zoneType === 0) {
      return null;
    }

    const tech = this.legacyPanel ? '' : await this.detail(`ZLNKTYP${zoneId}?`, '', reports);
    if (tech.trim() === 'N') {
      return null;
    }
    // Never invent a zone status; report and omit a twice-refused zone.
    let status: string;
    let seq: number;
    try {
      [status, seq] = await this.askTwice(`ZSTT*${zoneId}?`);
    } catch (error) {
      if (error instanceof CommunicationError || !(error instanceof OperationError)) {
        throw error;
      }
      reports.push(new OperationError(`Zone ${zoneId} left out: the panel refused its status`, { cause: error }));
      this._refusedZones.add(zoneId);
      return null;
    }
    if (status.endsWith('N')) {
      return null;
    }

    const label = await this.detail(`ZLBL*${zoneId}?`, `Zone ${zoneId}`, reports);
    const partitions = await this.detail(`ZPART&*${zoneId}?`, '0', reports);
    const groups = this.legacyPanel ? '0' : await this.detail(`ZAREA&*${zoneId}?`, '0', reports);
    this.snapshots.set(`zone:${zoneId}`, seq);
    return new LocalZone(this, zoneId, status, zoneType, label, partitions, groups, tech);
  }

  /** Retry a refused status/type once; a lost answer propagates. */
  private async askTwice(command: string): Promise<[string, number]> {
    try {
      return await this.rs.sendStatusQuery(command);
    } catch (error) {
      if (error instanceof CommunicationError || !(error instanceof OperationError)) {
        throw error;
      }
      return await this.rs.sendStatusQuery(command);
    }
  }

  /**
   * Keep known objects: retry a lost answer once while connected. Report a
   * placeholder on refusal or two lost answers; reread next connect.
   */
  private async detail(command: string, fallback: string, reports: Error[]): Promise<string> {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await this.rs.sendResultCommand(command);
      } catch (error) {
        if (!(error instanceof OperationError)) {
          throw error;
        }
        if (error instanceof CommunicationError) {
          if (!this.rs.connected) {
            throw error;
          }
          if (attempt === 0) {
            continue;
          }
          reports.push(new CommunicationError(`No answer to ${command}; using a placeholder`, { cause: error }));
        } else {
          reports.push(new OperationError(`The panel refused ${command}; using a placeholder`, { cause: error }));
        }
        return fallback;
      }
    }
    return fallback;
  }

  private systemStatus(status: string, seq: number): void {
    if (!this._system || this.isOlderThanSnapshot('system', seq)) {
      return;
    }
    this._system.updateStatus(status);
    callHandlers(this.systemHandlers, [this._system.clone()], this.onHandlerError);
  }

  private zoneStatus(zoneId: number, status: string, seq: number): void {
    const zone = this._zones?.get(zoneId);
    if (!zone) {
      this.reportUnknown('zone', zoneId);
      return;
    }
    if (this.isOlderThanSnapshot(`zone:${zoneId}`, seq)) {
      return;
    }
    zone.updateStatus(status);
    callHandlers(this.zoneHandlers, [zoneId, zone.clone()], this.onHandlerError);
  }

  private partitionStatus(partitionId: number, status: string, seq: number): void {
    const partition = this._partitions?.get(partitionId);
    if (!partition) {
      this.reportUnknown('partition', partitionId);
      return;
    }
    if (this.isOlderThanSnapshot(`partition:${partitionId}`, seq)) {
      return;
    }
    partition.updateStatus(status);
    callHandlers(this.partitionHandlers, [partitionId, partition.clone()], this.onHandlerError);
  }

  /** Prevent queued pushes from overwriting newer connect-time snapshots. */
  private isOlderThanSnapshot(key: string, seq: number): boolean {
    const snapshot = this.snapshots.get(key);
    return snapshot !== undefined && seq < snapshot;
  }

  private reportUnknown(kind: string, objectId: number): void {
    // Once per id per connection: the panel repeats a status on every change.
    const key = `${kind}:${objectId}`;
    if (this.reportedUnknown.has(key)) {
      return;
    }
    this.reportedUnknown.add(key);
    this.error(new OperationError(`Status update for unknown ${kind}: ${objectId}`));
  }

  private error(error: Error): void {
    if (this.errorHandlers.length === 0) {
      // Retain errors, including loss during setup, for the first handler.
      this.undelivered.push(error);
      if (this.undelivered.length > MAX_UNDELIVERED_ERRORS) {
        this.undelivered.shift();
      }
      return;
    }
    callHandlers(this.errorHandlers, [error], this.onHandlerError);
  }

  private async listen(queue: AsyncQueue<QueueItem>): Promise<void> {
    for (;;) {
      const item = await queue.get();
      if (this.listening !== queue) {
        // Detached by disconnect() or connect(): this session is no longer ours.
        return;
      }
      try {
        if (item instanceof ReadFailure) {
          // Prefer our close reason to the ensuing EOF.
          const reason = this.rs.closeReason ?? item.message;
          const lost = new ConnectionLostError(`Connection lost: ${reason}`, { cause: item });
          const disconnects = this.disconnects;
          try {
            // Close before reporting, so a handler that reconnects is not undone.
            await this.closeSession();
          } catch {
            // The session is gone either way.
          }
          const current = this.rs.queue;
          const replaced = this.connecting || (current !== null && current !== queue);
          if (!replaced && this.disconnects === disconnects) {
            this.error(lost);
          }
          return;
        }
        if (item instanceof Error) {
          this.error(item);
          continue;
        }
        this.dispatch(item);
      } catch (error) {
        this.error(error as Error);
      }
    }
  }

  private dispatch(push: Push): void {
    const text = push.text;
    if (text.startsWith('CLOCK')) {
      return; // safe to ignore
    }
    if (text.startsWith('EVENT=')) {
      callHandlers(this.eventHandlers, [text.slice(6)], this.onHandlerError);
      return;
    }
    const [command, result, ...params] = text.split('=');
    if (result === undefined) {
      throw new OperationError(`Unexpected push: ${text}`);
    }
    if (command.startsWith('ZSTT')) {
      this.zoneStatus(parseIntStrict(command.slice(4)), result, push.seq);
    } else if (command.startsWith('PSTT')) {
      this.partitionStatus(parseIntStrict(command.slice(4)), result, push.seq);
    } else if (command.startsWith('SSTT')) {
      this.systemStatus(result, push.seq);
    } else {
      callHandlers(this.defaultHandlers, [command, result, ...params], this.onHandlerError);
    }
  }
}
