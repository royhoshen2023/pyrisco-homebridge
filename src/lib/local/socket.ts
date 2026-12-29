/**
 * One TCP session with a Risco panel, ported from pyrisco/local/risco_socket.py.
 *
 * Commands carry a rolling id (1-49) and the panel answers under the same id.
 * Frames with ids above 49 are pushes the panel sends unasked; they are
 * acknowledged and handed to the consumer through `queue`, in receive order,
 * together with errors and, last, the loss of the connection.
 */

import * as net from 'net';
import { RiscoCrypt, END, endIsEscaped } from './crypt.js';
import {
  CannotConnectError, CommunicationError, OperationError, Semaphore, UnauthorizedError,
  describe, sleep, withTimeout,
} from '../common.js';

const MIN_CMD_ID = 1;
const MAX_CMD_ID = 49;
const CONNECT_TIMEOUT = 10_000;
const COMMAND_TIMEOUT = 10_000;
/** Bounds both DCN and socket close, including on dead links. */
const DISCONNECT_TIMEOUT = 2_000;
const KEEP_ALIVE_INTERVAL = 5_000;
/**
 * Close after consecutive unusable CLOCK answers; an identified refusal
 * proves the link is alive and resets the count.
 */
const KEEP_ALIVE_MAX_FAILURES = 3;
/** Consecutive unreadable frames close the session to reset framing/encryption. */
const MAX_CORRUPTED_FRAMES = 2;
/** Allow the panel to reset encryption before reconnecting. */
export const RECONNECT_DELAY = 5_000;
/**
 * Early unexpected losses double back-off up to MAX_RECONNECT_DELAY.
 * Stable sessions or long quiet spells reset it; short deliberate closes
 * neither increase nor reset it. Consumers retry waits beyond RECONNECT_DELAY.
 */
const STABLE_SESSION = 120_000;
const MAX_RECONNECT_DELAY = 300_000;
/** Sleep through RECONNECT_DELAY plus slack; refuse longer waits. */
const WAIT_SLACK = 500;
/** A frame longer than this cannot be a Risco frame; it means lost framing. */
const MAX_FRAME = 64 * 1024;

/**
 * N06 (Invalid Value) means wrong code; retries can log false-code events.
 * Other login refusals are retryable, not authentication failures.
 */
const WRONG_CODE_REFUSALS = ['N06'];

/** The read side of the session ended (EOF, reset, or overlong frame). */
export class ReadFailure extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'ReadFailure';
  }
}

/** A frame the panel sent unasked, with `seq`, its place in receive order. */
export class Push {
  constructor(readonly text: string, readonly seq: number) {}
}

export type QueueItem = Push | Error;

/** An unbounded async FIFO. */
export class AsyncQueue<T> {
  private readonly items: T[] = [];
  private readonly waiters: ((item: T) => void)[] = [];

  put(item: T): void {
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter(item);
    } else {
      this.items.push(item);
    }
  }

  get(): Promise<T> {
    if (this.items.length > 0) {
      return Promise.resolve(this.items.shift() as T);
    }
    return new Promise((resolve) => this.waiters.push(resolve));
  }

  /** Take everything queued now, without waiting. */
  drain(): T[] {
    return this.items.splice(0);
  }

  get size(): number {
    return this.items.length;
  }
}

/** Serializes async sections. */
class Mutex {
  private tail: Promise<void> = Promise.resolve();

  async run<T>(fn: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    let release!: () => void;
    this.tail = new Promise((resolve) => (release = resolve));
    await previous;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

interface Pending {
  resolve: (value: [string, number]) => void;
  reject: (error: Error) => void;
  done: boolean;
}

interface Session {
  socket: net.Socket;
  queue: AsyncQueue<QueueItem>;
  crypt: RiscoCrypt;
  semaphore: Semaphore;
  futures: (Pending | null)[];
  /**
   * Unanswered ids are held until their reply arrives or the session ends.
   * Replies identify only the id; no wait makes reuse safe.
   */
  held: boolean[];
  cmdId: number;
  /** Shared receive order for readable replies and pushes this session. */
  received: number;
  /** The read side has ended. */
  readerDone: boolean;
  corrupted: number;
  givenUp: boolean;
  buffer: Buffer;
  keepAliveTimer: NodeJS.Timeout | null;
}

/** Pacing per host/port, shared across instances. */
const panelHistory = new Map<string, { closedAt: number | null; losses: number }>();

/** Clear process-wide host/port pacing, e.g. for tests or a restarted panel. */
export function resetReconnectHistory(): void {
  panelHistory.clear();
}

export interface SocketOptions {
  encoding?: string;
  /** How many commands may wait for a reply at once. */
  concurrency?: number;
  /** Seconds to wait after connecting before the first command. */
  communicationDelay?: number;
  /** Debug logger for frames; never sees the access code. */
  debug?: (message: string) => void;
}

/** A command as it may appear in an error or a log: never the access code. */
function printable(command: string): string {
  return command.startsWith('RMT=') ? 'RMT=<code>' : command;
}

function value(command: string, reply: string): string {
  const at = reply.indexOf('=');
  if (at < 0) {
    throw new CommunicationError(`Unexpected reply to ${printable(command)}: ${reply}`);
  }
  return reply.slice(at + 1);
}

function shutSocket(socket: net.Socket): void {
  // Like closing an asyncio transport: stop reading at once and let the
  // 'close' event report the end of the session. Never wait for a flush or
  // for the panel's FIN on a link that may be dead.
  if (!socket.destroyed) {
    socket.destroy();
  }
}

export class RiscoSocket {
  private readonly encoding: string;
  private readonly maxConcurrency: number;
  private readonly communicationDelay: number;
  private readonly debug: (message: string) => void;
  private session: Session | null = null;
  private establishedAt: number | null = null;
  /** Only unexpected session loss grows back-off. */
  private lost = false;
  private _closing = false;
  /** Library-initiated close reason: failed keep-alive or unreadable frames. */
  private _closeReason: string | null = null;
  private readonly disconnectLock = new Mutex();

  constructor(
    private readonly host: string,
    private readonly port: number,
    private readonly code: string,
    options: SocketOptions = {},
  ) {
    this.encoding = options.encoding ?? 'utf-8';
    this.maxConcurrency = options.concurrency ?? 4;
    this.communicationDelay = options.communicationDelay ?? 0;
    this.debug = options.debug ?? (() => undefined);
  }

  get queue(): AsyncQueue<QueueItem> | null {
    return this.session?.queue ?? null;
  }

  /** Why the current or last session was closed by this library, or null. */
  get closeReason(): string | null {
    return this._closeReason;
  }

  get concurrency(): number {
    return this.maxConcurrency;
  }

  /** Whether disconnect() was called since the last connect(). */
  get closing(): boolean {
    return this._closing;
  }

  /** Whether a session is open and its reader still running. */
  get connected(): boolean {
    return this.isOpen(this.session);
  }

  async connect(): Promise<void> {
    // Finish any old disconnect, then close any remaining session.
    await this.disconnectLock.run(async () => undefined);
    if (this.session !== null) {
      await this.disconnect();
    }
    this.lost = false;
    this._closing = false;
    this._closeReason = null;
    try {
      await this.waitBeforeReconnect();
      this.checkNotDisconnected();
      // Make everything that can throw before the socket is open, so a
      // socket never exists without a session that closes it.
      const crypt = new RiscoCrypt(this.encoding);
      const socket = await this.openSocket();
      const session: Session = {
        socket,
        queue: new AsyncQueue(),
        crypt,
        semaphore: new Semaphore(this.maxConcurrency),
        futures: new Array(MAX_CMD_ID).fill(null),
        held: new Array(MAX_CMD_ID).fill(false),
        cmdId: 0,
        received: 0,
        readerDone: false,
        corrupted: 0,
        givenUp: false,
        buffer: Buffer.alloc(0),
        keepAliveTimer: null,
      };
      this.session = session;
      this.attachReader(session);
      this.checkNotDisconnected();
      if (this.communicationDelay > 0) {
        await sleep(this.communicationDelay * 1000);
        this.checkNotDisconnected();
      }
      const panelId = parseInt(await this.sendResultCommand('RID'), 16);
      if (Number.isNaN(panelId)) {
        throw new CommunicationError('Unreadable panel id');
      }
      session.crypt.setPanelId(panelId);
      if (!(await this.sendAckCommand('LCL'))) {
        throw new CannotConnectError('The panel did not acknowledge LCL');
      }
      let authorised: boolean;
      try {
        authorised = await this.sendAckCommand(`RMT=${this.code}`);
      } catch (error) {
        if (error instanceof CommunicationError || !(error instanceof OperationError)) {
          throw error;
        }
        if (WRONG_CODE_REFUSALS.some((code) => error.message.endsWith(code))) {
          throw new UnauthorizedError('The panel rejected the access code', { cause: error });
        }
        throw new CannotConnectError(`The panel refused the login: ${error.message}`, { cause: error });
      }
      if (!authorised) {
        // An unexpected login reply is retryable, not evidence of a wrong code.
        throw new CannotConnectError('The panel did not acknowledge the login');
      }
      this.checkNotDisconnected();
      this.establishedAt = Date.now();
      this.scheduleKeepAlive(session, 0, false, 0);
    } catch (error) {
      this.teardown();
      if (error instanceof UnauthorizedError || error instanceof CannotConnectError) {
        throw error;
      }
      // Prefer the library's close reason to the resulting command failure.
      throw new CannotConnectError(this._closeReason ?? describe(error), { cause: error });
    }
  }

  private openSocket(): Promise<net.Socket> {
    return new Promise((resolve, reject) => {
      const socket = net.createConnection({ host: this.host, port: this.port });
      socket.setNoDelay(true);
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new CannotConnectError(`Timed out connecting to ${this.host}:${this.port}`));
      }, CONNECT_TIMEOUT);
      socket.once('connect', () => {
        clearTimeout(timer);
        socket.removeAllListeners('error');
        resolve(socket);
      });
      socket.once('error', (error) => {
        clearTimeout(timer);
        reject(new CannotConnectError(`Cannot connect to ${this.host}:${this.port}: ${describe(error)}`, { cause: error }));
      });
    });
  }

  private checkNotDisconnected(): void {
    if (this._closing) {
      throw new CannotConnectError('disconnect() was called while connecting');
    }
  }

  async disconnect(): Promise<void> {
    // Serialize closes so another caller cannot reconnect before close finishes.
    await this.disconnectLock.run(async () => {
      // Stop pending connects and treat EOF after DCN as deliberate.
      this._closing = true;
      const session = this.session;
      if (session === null) {
        return;
      }
      try {
        // Await DCN only with a live reader; bound slot waiting and the reply.
        if (!session.readerDone) {
          await withTimeout(this.sendAckCommand('DCN'), DISCONNECT_TIMEOUT,
            () => new CommunicationError('Timeout in command: DCN'));
        }
      } catch {
        // Safe to ignore when disconnecting.
      } finally {
        await this.close();
      }
    });
  }

  /** Close synchronously without DCN. */
  abort(): void {
    this.teardown();
  }

  private attachReader(session: Session): void {
    const { socket } = session;
    socket.on('data', (chunk: Buffer) => {
      try {
        session.buffer = session.buffer.length ? Buffer.concat([session.buffer, chunk]) : chunk;
        this.readFrames(session);
      } catch (error) {
        // Never let a reading bug escape a socket event; end the session instead.
        this.onReadFailure(session, new ReadFailure(`Error reading from the panel: ${describe(error)}`, { cause: error }));
      }
    });
    const ended = (error?: Error) => this.onReadFailure(
      session, new ReadFailure(error ? describe(error) : 'Connection closed by the panel', { cause: error }));
    socket.on('error', ended);
    socket.on('end', () => ended());
    socket.on('close', () => ended());
  }

  private readFrames(session: Session): void {
    let from = 0;
    while (!session.readerDone) {
      let end = session.buffer.indexOf(END, from);
      while (end >= 0 && endIsEscaped(session.buffer, end)) {
        end = session.buffer.indexOf(END, end + 1);
      }
      if (end < 0) {
        if (session.buffer.length > MAX_FRAME) {
          this.onReadFailure(session, new ReadFailure('Frame too long'));
        }
        return;
      }
      const frame = session.buffer.subarray(0, end + 1);
      session.buffer = session.buffer.subarray(end + 1);
      from = 0;
      let decoded: [number | null, string, boolean];
      try {
        decoded = session.crypt.decode(frame);
      } catch {
        // Not a frame this session can read: no separator, no id, or cut short.
        decoded = [null, '', false];
      }
      try {
        this.handleFrame(session, ...decoded);
      } catch (error) {
        session.queue.put(error as Error);
      }
    }
  }

  private handleFrame(session: Session, cmdId: number | null, command: string, valid: boolean): void {
    this.debug(`Received ${cmdId} ${command}${valid ? '' : ' (unreadable)'}`);
    if (!valid) {
      // Never deliver or ACK an unreadable frame; even its id is untrusted.
      session.corrupted++;
      // Encryption before RID means stale session state; bad plaintext only counts.
      const early = session.crypt.encryptedBeforeId && !session.crypt.hasPanelId && session.received === 0;
      if ((session.corrupted >= MAX_CORRUPTED_FRAMES || early) && !session.givenUp && !this._closing) {
        session.givenUp = true;
        this._closeReason = early
          ? 'The panel is still encrypting as for a previous session'
          : `${session.corrupted} unreadable frames in a row`;
        this.lost = true;
        // The reader then sees end-of-stream and reports the loss.
        shutSocket(session.socket);
        throw new CommunicationError(`${this._closeReason}; closing the connection`);
      }
      throw new CommunicationError(`Unreadable frame (id ${cmdId})`);
    }
    session.corrupted = 0;
    session.received++;
    if (!cmdId) {
      // No id identifies no caller: report it and let commands time out.
      throw new CommunicationError(`Risco error: ${command}`);
    }
    if (cmdId <= MAX_CMD_ID) {
      const slot = cmdId - 1;
      const future = session.futures[slot];
      session.futures[slot] = null;
      if (future === null || future.done) {
        // A late reply releases its held id.
        session.held[slot] = false;
      } else if (command[0] === 'N' || command[0] === 'B') {
        future.reject(new OperationError(`cmd_id: ${cmdId}, Risco error: ${command}`));
      } else {
        // Anything else, even an empty reply, is the answer; the caller judges it.
        future.resolve([command, session.received]);
      }
    } else {
      this.writeCommand(session, cmdId, 'ACK');
      session.queue.put(new Push(command, session.received));
    }
  }

  private onReadFailure(session: Session, error: ReadFailure): void {
    if (session.readerDone) {
      return;
    }
    session.readerDone = true;
    this.failPending(session, new CommunicationError('Connection lost'));
    shutSocket(session.socket);
    if (this.session === session && !this._closing) {
      // A deliberate EOF, even before DCN's ACK, is not a lost session.
      this.lost = true;
      session.queue.put(error);
    }
  }

  private failPending(session: Session, error: Error): void {
    session.futures.forEach((future, i) => {
      if (future !== null && !future.done) {
        future.reject(error);
      }
      session.futures[i] = null;
    });
  }

  private scheduleKeepAlive(session: Session, failures: number, refusing: boolean, delay: number): void {
    session.keepAliveTimer = setTimeout(() => {
      session.keepAliveTimer = null;
      this.keepAlive(session, failures, refusing).catch(() => undefined);
    }, delay);
  }

  private async keepAlive(session: Session, failures: number, refusing: boolean): Promise<void> {
    try {
      await this.sendResultCommand('CLOCK');
      failures = 0;
      refusing = false;
    } catch (error) {
      if (this.session !== session || !this.isOpen(session)) {
        // Stop for a dead or replaced session; the reader reports the loss.
        return;
      }
      if (!(error instanceof CommunicationError)) {
        // A refusal proves liveness; report only the first in a run.
        failures = 0;
        if (!refusing) {
          session.queue.put(error as Error);
        }
        refusing = true;
      } else {
        failures++;
        if (failures < KEEP_ALIVE_MAX_FAILURES) {
          session.queue.put(error);
        } else {
          // One report for the last failure: why the connection is closing.
          this._closeReason = `Keep-alive failed ${failures} times in a row`;
          session.queue.put(new CommunicationError(`${this._closeReason}; closing the connection`, { cause: error }));
          this.lost = true;
          // EOF makes the reader fail pending commands and report the loss.
          shutSocket(session.socket);
          return;
        }
      }
    }
    if (this.session === session && this.isOpen(session)) {
      this.scheduleKeepAlive(session, failures, refusing, KEEP_ALIVE_INTERVAL);
    }
  }

  async sendAckCommand(command: string): Promise<boolean> {
    return (await this.sendCommand(command)) === 'ACK';
  }

  async sendResultCommand(command: string): Promise<string> {
    const [reply] = await this.exchange(command);
    return value(command, reply);
  }

  /** Return the result and receive order; pushes with a lower `seq` are older. */
  async sendStatusQuery(command: string): Promise<[string, number]> {
    const [reply, seq] = await this.exchange(command);
    return [value(command, reply), seq];
  }

  async sendCommand(command: string, forceEncryption = false): Promise<string> {
    const [reply] = await this.exchange(command, forceEncryption);
    return reply;
  }

  private async exchange(command: string, forceEncryption = false): Promise<[string, number]> {
    const session = this.session;
    if (session === null) {
      throw new CommunicationError('Not connected');
    }
    return session.semaphore.run(async () => {
      // Recheck after slot waiting: a dead-socket write may silently time out.
      if (this.session !== session || !this.isOpen(session)) {
        throw new CommunicationError('Not connected');
      }
      const cmdId = this.nextCmdId(session);
      const slot = cmdId - 1;
      let pending!: Pending;
      const promise = new Promise<[string, number]>((resolve, reject) => {
        pending = {
          done: false,
          resolve: (v) => {
            pending.done = true;
            resolve(v);
          },
          reject: (e) => {
            pending.done = true;
            reject(e);
          },
        };
      });
      session.futures[slot] = pending;
      let sent = false;
      try {
        this.writeCommand(session, cmdId, command, forceEncryption);
        sent = true;
        return await withTimeout(promise, COMMAND_TIMEOUT,
          () => new CommunicationError(`Timeout in command: ${printable(command)}`));
      } finally {
        pending.done = true;
        if (session.futures[slot] === pending) {
          // Clear the unanswered future; hold its id only if the command was sent.
          session.futures[slot] = null;
          session.held[slot] = sent;
        }
      }
    });
  }

  private isOpen(session: Session | null): boolean {
    return session !== null && !session.readerDone && !session.socket.destroyed && session.socket.writable;
  }

  private writeCommand(session: Session, cmdId: number, command: string, forceEncryption = false): void {
    this.debug(`Sent ${cmdId} ${printable(command)}`);
    session.socket.write(session.crypt.encode(cmdId, command, forceEncryption));
  }

  private async close(): Promise<void> {
    const socket = this.teardown();
    if (socket !== null && !socket.destroyed) {
      await withTimeout(new Promise<void>((resolve) => socket.once('close', () => resolve())), DISCONNECT_TIMEOUT,
        () => new Error('close timeout')).catch(() => socket.destroy());
    }
  }

  /** Synchronously stop timers, fail commands and close; return the socket or null. */
  private teardown(): net.Socket | null {
    const session = this.session;
    if (session === null) {
      return null;
    }
    this.session = null;
    if (session.keepAliveTimer) {
      clearTimeout(session.keepAliveTimer);
      session.keepAliveTimer = null;
    }
    session.readerDone = true;
    this.failPending(session, new CommunicationError('Connection closed'));
    shutSocket(session.socket);
    this.recordClose();
    return session.socket;
  }

  private historyKey(): string {
    return `${this.host}:${this.port}`;
  }

  private recordClose(now = Date.now()): void {
    const key = this.historyKey();
    let history = panelHistory.get(key);
    if (!history) {
      history = { closedAt: null, losses: 0 };
      panelHistory.set(key, history);
    }
    if (history.closedAt !== null && now - history.closedAt > 2 * (STABLE_SESSION + MAX_RECONNECT_DELAY)) {
      // A long quiet spell resets back-off.
      history.losses = 0;
    }
    if (this.establishedAt !== null) {
      if (now - this.establishedAt >= STABLE_SESSION) {
        history.losses = 0;
      } else if (this.lost) {
        history.losses++;
      }
      this.establishedAt = null;
    }
    history.closedAt = now;
  }

  private async waitBeforeReconnect(): Promise<void> {
    const remaining = this.msUntilReconnect(Date.now());
    if (remaining <= 0) {
      return;
    }
    if (remaining <= RECONNECT_DELAY + WAIT_SLACK) {
      await sleep(remaining);
      return;
    }
    const losses = panelHistory.get(this.historyKey())?.losses ?? 0;
    throw new CannotConnectError(
      `Not reconnecting for another ${Math.round(remaining / 1000)} s: ` +
      `the last ${losses} sessions were lost soon after connecting`);
  }

  /** Milliseconds until the panel may be connected to again. */
  msUntilReconnect(now = Date.now()): number {
    const history = panelHistory.get(this.historyKey());
    if (!history || history.closedAt === null) {
      return 0;
    }
    const delay = Math.min(RECONNECT_DELAY * 2 ** Math.min(history.losses, 10), MAX_RECONNECT_DELAY);
    return Math.max(0, history.closedAt + delay - now);
  }

  /** Cycle ids 1-49, skipping held ids and occupied slots. */
  private nextCmdId(session: Session): number {
    for (let i = 0; i < MAX_CMD_ID; i++) {
      session.cmdId = session.cmdId < MAX_CMD_ID ? session.cmdId + 1 : MIN_CMD_ID;
      const slot = session.cmdId - 1;
      if (session.futures[slot] === null && !session.held[slot]) {
        return session.cmdId;
      }
    }
    throw new CommunicationError('No free command id');
  }
}
