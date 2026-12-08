/**
 * Shared types and errors, ported from pyrisco/common.py.
 */

export const GROUP_ID_TO_NAME = ['A', 'B', 'C', 'D'] as const;
export type GroupName = typeof GROUP_ID_TO_NAME[number];

/** The parts of a partition both backends provide. */
export interface Partition {
  readonly id: number;
  readonly name: string;
  readonly disarmed: boolean;
  readonly partiallyArmed: boolean;
  readonly armed: boolean;
  readonly triggered: boolean;
  readonly arming: boolean;
  /** Which groups (A-D) are armed. */
  readonly groups: Partial<Record<GroupName, boolean>>;
}

/** The parts of a zone both backends provide. */
export interface Zone {
  readonly id: number;
  readonly name: string;
  readonly type: number;
  readonly triggered: boolean;
  readonly bypassed: boolean;
  /** Undefined when the backend does not report it (cloud). */
  readonly lowBattery?: boolean;
}

/** A message for an error that may have none of its own. */
export function describe(error: unknown): string {
  if (error instanceof Error) {
    return error.message || error.name;
  }
  return String(error);
}

export class RiscoError extends Error {
  constructor(message?: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** An error in authorization. */
export class UnauthorizedError extends RiscoError {}

/** No usable session could be established. */
export class CannotConnectError extends RiscoError {}

/** An error in operation. */
export class OperationError extends RiscoError {}

/**
 * No usable answer: timeout, lost connection, or corrupt reply.
 * This does not imply that the panel refused the command.
 */
export class CommunicationError extends OperationError {}

/** The local session ended; reconnect. `cause` is the socket error. */
export class ConnectionLostError extends CommunicationError {}

/** An error in operation that can be retried and might succeed. */
export class RetryableOperationError extends OperationError {}

/** The cloud event stream failed and all reconnect attempts are exhausted. */
export class MaxRetriesError extends RiscoError {
  constructor(readonly lastError: unknown) {
    super(`SSE reconnect failed after maximum attempts: ${describe(lastError)}`, { cause: lastError });
  }
}


export type Handler<A extends unknown[]> = (...args: A) => unknown;

/** Register a handler; returns a function that removes it. */
export function addHandler<A extends unknown[]>(handlers: Handler<A>[], handler: Handler<A>): () => void {
  handlers.push(handler);
  return () => {
    const i = handlers.indexOf(handler);
    if (i >= 0) {
      handlers.splice(i, 1);
    }
  };
}

/**
 * Call handlers asynchronously, so a slow or failing handler never blocks
 * the reader. Failures go to `onFailure`.
 */
export function callHandlers<A extends unknown[]>(
  handlers: Handler<A>[], args: A, onFailure: (error: unknown) => void,
): void {
  for (const handler of [...handlers]) {
    queueMicrotask(() => {
      Promise.resolve()
        .then(() => handler(...args))
        .catch(onFailure);
    });
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Reject with `onTimeout()` if `promise` has not settled within `ms`. */
export function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => Error): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(onTimeout()), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** A counting semaphore. */
export class Semaphore {
  private readonly waiters: (() => void)[] = [];

  constructor(private available: number) {}

  async acquire(): Promise<void> {
    if (this.available > 0) {
      this.available--;
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
  }

  release(): void {
    const next = this.waiters.shift();
    if (next) {
      next();
    } else {
      this.available++;
    }
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await fn();
    } finally {
      this.release();
    }
  }
}
