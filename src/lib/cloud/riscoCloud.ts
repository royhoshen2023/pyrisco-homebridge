/**
 * A connection to a Risco panel through Risco Cloud, ported from
 * pyrisco/cloud/*.py.
 *
 * Login is three steps: username/password for an access token, the first
 * site for its id, then the PIN for a session token. State comes from
 * polling (getState) or from the server-sent event stream (subscribeStates),
 * which reconnects with exponential back-off and reports MaxRetriesError
 * when it gives up.
 */

import {
  CannotConnectError, GROUP_ID_TO_NAME, GroupName, Handler, MaxRetriesError, OperationError, Partition,
  RetryableOperationError, UnauthorizedError, Zone, addHandler, callHandlers, describe, sleep,
} from '../common.js';

export const DEFAULT_BASE_URL = 'https://www.riscocloud.com/webapi';

const NUM_RETRIES = 3;
const RETRYABLE_RESULT_CODE = 72;
const RECONNECT_INITIAL_DELAY = 1_000;
const RECONNECT_MAX_DELAY = 60_000;
const RECONNECT_MAX_ATTEMPTS = 5;
const REQUEST_TIMEOUT = 30_000;
const USER_AGENT = 'homebridge-risco-panel/1.0';

export const EVENT_IDS_TO_TYPES: Record<number, string> = {
  3: 'triggered',
  9: 'zone bypassed',
  10: 'zone unbypassed',
  13: 'armed',
  16: 'disarmed',
  28: 'power lost',
  29: 'power restored',
  34: 'media lost',
  35: 'media restore',
  36: 'service needed',
  118: 'group arm',
  119: 'group arm',
  120: 'group arm',
  121: 'group arm',
};

/* eslint-disable @typescript-eslint/no-explicit-any */
type Raw = Record<string, any>;

export class CloudPartition implements Partition {
  constructor(private readonly api: RiscoCloud, readonly raw: Raw) {}

  disarm() {
    return this.api.disarm(this.id); 
  }
  arm() {
    return this.api.arm(this.id); 
  }
  partialArm() {
    return this.api.partialArm(this.id); 
  }
  groupArm(group: GroupName | number) {
    return this.api.groupArm(this.id, group); 
  }

  get id(): number {
    return this.raw.id; 
  }
  get name(): string {
    return this.raw.name ?? `Partition ${this.id + 1}`; 
  }
  get disarmed(): boolean {
    return this.raw.armedState === 1; 
  }
  get partiallyArmed(): boolean {
    return this.raw.armedState === 2; 
  }
  get armed(): boolean {
    return this.raw.armedState === 3; 
  }
  get triggered(): boolean {
    return this.raw.alarmState === 1; 
  }
  /** Time remaining till armed. */
  get exitTimeout(): number {
    return this.raw.exitDelayTO ?? 0; 
  }
  get arming(): boolean {
    return this.exitTimeout > 0; 
  }

  get groups(): Partial<Record<GroupName, boolean>> {
    const groups: Partial<Record<GroupName, boolean>> = {};
    for (const g of (this.raw.groups ?? []) as Raw[]) {
      const name = GROUP_ID_TO_NAME[g.id];
      if (name) {
        groups[name] = g.state === 3;
      }
    }
    return groups;
  }
}

export class CloudZone implements Zone {
  constructor(private readonly api: RiscoCloud, readonly raw: Raw) {}

  bypass(bypass: boolean) {
    return this.api.bypassZone(this.id, bypass); 
  }

  get id(): number {
    return this.raw.zoneID; 
  }
  get name(): string {
    return this.raw.zoneName; 
  }
  get type(): number {
    return this.raw.zoneType; 
  }
  get triggered(): boolean {
    return this.raw.status === 1; 
  }
  get bypassed(): boolean {
    return this.raw.status === 2; 
  }
  get lowBattery(): undefined {
    return undefined; 
  }
}

export class Alarm {
  private _partitions: Map<number, CloudPartition> | null = null;
  private _zones: Map<number, CloudZone> | null = null;

  constructor(
    private readonly api: RiscoCloud,
    readonly raw: Raw,
    /** True if the state is RiscoCloud's cached copy rather than read from the panel. */
    readonly assumedControlPanelState: boolean,
  ) {}

  get partitions(): Map<number, CloudPartition> {
    if (this._partitions === null) {
      this._partitions = new Map(((this.raw.partitions ?? []) as Raw[]).map((p) => [p.id, new CloudPartition(this.api, p)]));
    }
    return this._partitions;
  }

  get zones(): Map<number, CloudZone> {
    if (this._zones === null) {
      this._zones = new Map(((this.raw.zones ?? []) as Raw[]).map((z) => [z.zoneID, new CloudZone(this.api, z)]));
    }
    return this._zones;
  }
}

export class CloudEvent {
  constructor(readonly raw: Raw) {}

  get typeId(): number {
    return this.raw.eventId; 
  }
  get typeName(): string {
    return EVENT_IDS_TO_TYPES[this.typeId] ?? 'unknown'; 
  }
  get partitionId(): number | null {
    const p = this.raw.partAssociationCSV;
    return p === null || p === undefined ? null : parseInt(p, 10);
  }
  /** Time the event was fired. */
  get time(): string {
    return this.raw.logTime; 
  }
  get text(): string {
    return this.raw.eventText; 
  }
  get name(): string {
    return this.raw.eventName; 
  }
  get categoryId(): number {
    return this.raw.group; 
  }
  get categoryName(): string {
    return this.raw.groupName; 
  }
  get zoneId(): number | null {
    return this.raw.sourceType === 1 ? this.raw.sourceID - 1 : null; 
  }
  get userId(): number | null {
    return this.raw.sourceType === 2 ? this.raw.sourceID : null; 
  }
  get group(): GroupName | null {
    return this.typeId >= 118 && this.typeId < 122 ? GROUP_ID_TO_NAME[this.typeId - 118] : null;
  }
  get priority(): number {
    return this.raw.priority; 
  }
}

/** Parse an ISO 8601 timestamp; returns ms since the epoch. */
function parseTimestamp(ts: string): number {
  // Risco sends up to 7 fractional digits; Date understands at most 3.
  const normalized = ts.replace(/(\.\d{3})\d+/, '$1');
  const t = Date.parse(/[zZ]|[+-]\d\d:?\d\d$/.test(normalized) ? normalized : `${normalized}Z`);
  if (Number.isNaN(t)) {
    throw new RangeError(`Unreadable timestamp: ${ts}`);
  }
  return t;
}

export interface CloudOptions {
  language?: string;
  /** Overrides the API root, for tests. */
  baseUrl?: string;
  /** Where handler failures are logged. */
  onHandlerError?: (error: unknown) => void;
}

/** Split a byte stream into lines, without their line endings. */
async function* readLines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const decoder = new TextDecoder('utf-8');
  let pending = '';
  for await (const chunk of body as unknown as AsyncIterable<Uint8Array>) {
    pending += decoder.decode(chunk, { stream: true });
    let at: number;
    while ((at = pending.indexOf('\n')) >= 0) {
      yield pending.slice(0, at).replace(/\r$/, '');
      pending = pending.slice(at + 1);
    }
  }
  pending += decoder.decode();
  if (pending) {
    yield pending.replace(/\r$/, '');
  }
}

export class RiscoCloud {
  private readonly language: string;
  private readonly baseUrl: string;
  private readonly onHandlerError: (error: unknown) => void;
  private accessToken: string | null = null;
  private sessionId: string | null = null;
  private _siteId: number | null = null;
  private _siteName: string | null = null;
  private _siteUuid: string | null = null;
  private readonly stateHandlers: Handler<[Alarm]>[] = [];
  private readonly errorHandlers: Handler<[unknown]>[] = [];
  private readonly eventHandlers: Handler<[CloudEvent[]]>[] = [];
  private lastStatusUpdate: number | null = null;
  private lastEventUpdate: string | null = null;
  private latestState: Alarm | null = null;
  /** The panel's link to RiscoCloud as the event stream last reported it. */
  private panelOffline = false;
  private subscription: AbortController | null = null;
  private subscriptionDone: Promise<void> | null = null;

  constructor(
    private readonly username: string,
    private readonly password: string,
    private readonly pin: string,
    options: CloudOptions = {},
  ) {
    this.language = options.language ?? 'en';
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '');
    this.onHandlerError = options.onHandlerError ?? ((error) => console.error('Error in a Risco handler', error));
  }

  get siteId() {
    return this._siteId; 
  }
  get siteName() {
    return this._siteName; 
  }
  get siteUuid() {
    return this._siteUuid; 
  }

  private siteUrl(path: string): string {
    return `${this.baseUrl}/api/wuws/site/${this._siteId}/${path}`;
  }

  private async postJson(url: string, body: unknown, headers: Record<string, string>): Promise<Raw> {
    let resp: Response;
    try {
      resp = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': USER_AGENT, ...headers },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT),
      });
    } catch (error) {
      throw new CannotConnectError(`Cannot reach Risco Cloud: ${describe(error)}`, { cause: error });
    }
    try {
      return (await resp.json()) as Raw;
    } catch (error) {
      throw new OperationError(`Risco Cloud sent an unreadable answer (HTTP ${resp.status})`, { cause: error });
    }
  }

  private async authenticatedPost(url: string, body: unknown): Promise<any> {
    const json = await this.postJson(url, body, { authorization: `Bearer ${this.accessToken}` });
    if (json.status === 401) {
      throw new UnauthorizedError(json.errorText);
    }
    if ('result' in json && json.result === RETRYABLE_RESULT_CODE) {
      throw new RetryableOperationError(JSON.stringify(json));
    }
    if ('result' in json && json.result !== 0) {
      throw new OperationError(JSON.stringify(json));
    }
    return json.response;
  }

  /** Post to a site endpoint; returns the response and whether it is assumed state. */
  private async sitePost(path: string, body: Raw): Promise<[any, boolean]> {
    let fromControlPanel = true;
    for (let i = 0; ; i++) {
      try {
        const siteBody = { ...body, fromControlPanel, sessionToken: this.sessionId };
        return [await this.authenticatedPost(this.siteUrl(path), siteBody), !fromControlPanel];
      } catch (error) {
        const retryable = error instanceof RetryableOperationError;
        if (!retryable && !(error instanceof UnauthorizedError)) {
          throw error;
        }
        if (i + 1 === NUM_RETRIES) {
          if (retryable) {
            throw new OperationError('Failed to perform operation after retries', { cause: error });
          }
          throw error;
        }
        if (retryable) {
          // The panel is unreachable: ask for RiscoCloud's last known state.
          fromControlPanel = false;
        } else {
          await this.relogin();
        }
      }
    }
  }

  /** Drop the session and log in again, keeping any running subscription. */
  private async relogin(): Promise<void> {
    this.sessionId = null;
    await this.loginSteps();
  }

  private async loginSteps(): Promise<void> {
    // Username and password.
    const json = await this.postJson(`${this.baseUrl}/api/auth/login`,
      { userName: this.username, password: this.password }, {});
    // Only an answer that says so means the login is wrong: that stops the
    // plugin retrying. Anything else without a token (a server error, a
    // changed reply) is worth trying again.
    if (json.status === 401) {
      throw new UnauthorizedError('Invalid username or password');
    }
    this.accessToken = json.response?.accessToken ?? null;
    if (!this.accessToken) {
      const detail = json.errorText ?? (json.status !== undefined ? `status ${json.status}` : 'no access token');
      throw new OperationError(`Risco Cloud login failed: ${detail}`);
    }
    // Site.
    const sites = await this.authenticatedPost(`${this.baseUrl}/api/wuws/site/GetAll`, {});
    if (!Array.isArray(sites) || sites.length === 0) {
      throw new OperationError('This Risco Cloud account has no sites');
    }
    this._siteId = sites[0].id;
    this._siteName = sites[0].name;
    this._siteUuid = sites[0].siteUUID;
    // PIN.
    const resp = await this.authenticatedPost(this.siteUrl('Login'), { languageId: this.language, pinCode: this.pin });
    if (!resp?.sessionId) {
      throw new OperationError('Risco Cloud did not open a session for the site');
    }
    this.sessionId = resp.sessionId;
  }

  async login(): Promise<void> {
    if (this.sessionId) {
      return;
    }
    await this.close();
    await this.loginSteps();
  }

  async close(): Promise<void> {
    this.sessionId = null;
    this.latestState = null;
    this.panelOffline = false;
    const subscription = this.subscription;
    this.subscription = null;
    if (subscription) {
      subscription.abort();
      await this.subscriptionDone?.catch(() => undefined);
      this.subscriptionDone = null;
    }
  }

  addStateHandler(handler: Handler<[Alarm]>) {
    return addHandler(this.stateHandlers, handler);
  }

  addErrorHandler(handler: Handler<[unknown]>) {
    return addHandler(this.errorHandlers, handler);
  }

  addEventHandler(handler: Handler<[CloudEvent[]]>) {
    return addHandler(this.eventHandlers, handler);
  }

  /** Start listening for push state updates via SSE. */
  subscribeStates(): void {
    if (this.subscription) {
      return;
    }
    const controller = new AbortController();
    this.subscription = controller;
    this.subscriptionDone = this.sseLoop(controller.signal).catch((error) => this.onHandlerError(error));
  }

  private publishState(alarm: Alarm): void {
    this.latestState = alarm;
    callHandlers(this.stateHandlers, [alarm], this.onHandlerError);
  }

  private async sseLoop(signal: AbortSignal): Promise<void> {
    let attempt = 0;
    while (!signal.aborted) {
      try {
        const url = new URL(this.siteUrl('ControlPanel/sse/connect'));
        url.searchParams.set('sessionToken', this.sessionId ?? '');
        const resp = await fetch(url, {
          headers: {
            authorization: `Bearer ${this.accessToken}`,
            'User-Agent': USER_AGENT,
            sessionToken: this.sessionId ?? '',
            Accept: 'text/event-stream',
          },
          signal,
        });
        if (!resp.ok || !resp.body) {
          throw new OperationError(`SSE connect failed with HTTP ${resp.status}`);
        }
        // The stream is open: fetch the initial state before consuming
        // messages, so no change in between can be missed.
        const [initial, assumed] = await this.sitePost('ControlPanel/GetState', {});
        this.publishState(new Alarm(this, initial.state.status, assumed));
        attempt = 0; // usable connection established: reset back-off
        let eventType: string | null = null;
        let dataLine: string | null = null;
        for await (const line of readLines(resp.body)) {
          if (line.startsWith('event:')) {
            eventType = line.slice(6).trim();
          } else if (line.startsWith('data:')) {
            dataLine = line.slice(5).trim();
          } else if (line === '') {
            if (eventType === 'runtimeUpdate' && dataLine) {
              await this.handleRuntimeUpdate(JSON.parse(dataLine));
            }
            eventType = null;
            dataLine = null;
          }
        }
        await sleep(RECONNECT_INITIAL_DELAY); // small delay before reconnecting on clean EOF
      } catch (error) {
        if (signal.aborted) {
          return;
        }
        attempt++;
        if (attempt >= RECONNECT_MAX_ATTEMPTS) {
          callHandlers(this.errorHandlers, [new MaxRetriesError(error)], this.onHandlerError);
          if (this.subscription?.signal === signal) {
            this.subscription = null;
          }
          return;
        }
        callHandlers(this.errorHandlers, [error], this.onHandlerError);
        await sleep(Math.min(RECONNECT_INITIAL_DELAY * 2 ** (attempt - 1), RECONNECT_MAX_DELAY));
      }
    }
  }

  private async handleRuntimeUpdate(data: Raw): Promise<void> {
    // pyrisco ignores offline updates. Read the state again when the panel's
    // link changes instead: while it is offline, RiscoCloud answers from its
    // cache, and the Alarm says so.
    const offline = Boolean(data.IsOffline);
    const linkChanged = offline !== this.panelOffline;
    this.panelOffline = offline;
    if (offline) {
      if (linkChanged) {
        await this.refreshState();
      }
      return;
    }
    const ts: string | undefined = data.LastStatusUpdate;
    const updateTime = ts ? parseTimestamp(ts) : null;
    const newer = updateTime !== null && (this.lastStatusUpdate === null || updateTime > this.lastStatusUpdate);
    if (newer || linkChanged) {
      await this.refreshState();
      if (newer) {
        this.lastStatusUpdate = updateTime;
      }
    }
    const eventTs: string | undefined = data.LastEventUpdated;
    if (eventTs && this.eventHandlers.length > 0) {
      const eventTime = parseTimestamp(eventTs);
      const lastEventTime = this.lastEventUpdate ? parseTimestamp(this.lastEventUpdate) : null;
      if (lastEventTime === null || eventTime > lastEventTime) {
        const events = await this.getEvents(this.lastEventUpdate);
        this.lastEventUpdate = eventTs;
        callHandlers(this.eventHandlers, [events], this.onHandlerError);
      }
    }
  }

  /** Read partitions and zones from RiscoCloud now and tell the state handlers. */
  async refreshState(): Promise<Alarm> {
    const [resp, assumed] = await this.sitePost('ControlPanel/GetState', {});
    const alarm = new Alarm(this, resp.state.status, assumed);
    this.publishState(alarm);
    return alarm;
  }

  /** Get partitions and zones; the cached state while subscribed. */
  async getState(): Promise<Alarm> {
    if (this.latestState !== null) {
      return this.latestState;
    }
    const [resp, assumed] = await this.sitePost('ControlPanel/GetState', {});
    return new Alarm(this, resp.state.status, assumed);
  }

  private async sendControlCommand(body: Raw): Promise<Alarm> {
    const [resp, assumed] = await this.sitePost('ControlPanel/PartArm', body);
    return new Alarm(this, resp, assumed);
  }

  disarm(partition: number) {
    return this.sendControlCommand({ partitions: [{ id: partition, armedState: 1 }] });
  }

  arm(partition: number) {
    return this.sendControlCommand({ partitions: [{ id: partition, armedState: 3 }] });
  }

  partialArm(partition: number) {
    return this.sendControlCommand({ partitions: [{ id: partition, armedState: 2 }] });
  }

  groupArm(partition: number, group: GroupName | number) {
    const id = typeof group === 'string' ? GROUP_ID_TO_NAME.indexOf(group) : group;
    return this.sendControlCommand({ partitions: [{ id: partition, groups: [{ id, state: 3 }] }] });
  }

  async getEvents(newerThan: string | null, count = 10): Promise<CloudEvent[]> {
    const [resp] = await this.sitePost('ControlPanel/GetEventLog', { count, newerThan, offset: 0 });
    if (!resp) {
      return [];
    }
    return ((resp.controlPanelEventsList ?? []) as Raw[]).map((e) => new CloudEvent(e));
  }

  async bypassZone(zone: number, bypass: boolean): Promise<Alarm> {
    const body = { zones: [{ trouble: 0, ZoneID: zone, Status: bypass ? 2 : 3 }] };
    const [resp, assumed] = await this.sitePost('ControlPanel/SetZoneBypassStatus', body);
    return new Alarm(this, resp, assumed);
  }
}
