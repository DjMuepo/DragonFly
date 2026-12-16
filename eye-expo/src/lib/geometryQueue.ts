/**
 * Serial request queue for the geometry-intelligence endpoints.
 *
 * The backend runs exactly one heavy geometry task at a time (512 MB instance) and answers overlapping requests with
 * 429 `busy` + `Retry-After`. Issuing analysis, quality report, highlight overlays and cleanup previews in parallel from
 * one screen therefore guarantees self-inflicted 429s. This queue:
 *   - runs tasks one at a time, highest priority first (FIFO within a priority),
 *   - de-duplicates identical in-flight requests (same `key`) so repeated taps share one request,
 *   - lets a new task supersede waiting tasks of the same `lane` (e.g. only the latest highlight matters),
 *   - retries 429/busy with bounded backoff, honouring `Retry-After` when supplied,
 *   - propagates cancellation: an aborted caller stops a waiting task before it is sent, aborts a running fetch when no
 *     other caller shares it, and interrupts a retry sleep.
 */

export type RetryPolicy = {
  /** Total attempts including the first one. */
  maxAttempts: number;
  baseDelayMs: number;
  maxDelayMs: number;
  /** Upper bound on the sum of all retry delays for one task. */
  maxTotalDelayMs: number;
  /** Fraction of random jitter added to computed delays (not to Retry-After). */
  jitter: number;
};

export const DEFAULT_RETRY_POLICY: RetryPolicy = { maxAttempts: 4, baseDelayMs: 1000, maxDelayMs: 8000, maxTotalDelayMs: 20000, jitter: 0.15 };

export type RetryInfo = { key: string; attempt: number; delayMs: number; error: unknown };

export type QueueTask<T> = {
  /** Identical keys share a single execution while it is waiting or running. */
  key: string;
  /** Group used by `supersede`. */
  lane?: string;
  /** Cancel tasks of the same lane that have not started yet. */
  supersede?: boolean;
  /** Higher runs first among waiting tasks. Default 0. */
  priority?: number;
  signal?: AbortSignal;
  run: (signal: AbortSignal) => Promise<T>;
  retry?: Partial<RetryPolicy>;
  onRetry?: (info: RetryInfo) => void;
};

export class QueueAbortError extends Error {
  constructor(message = 'The request was cancelled.') {
    super(message);
    this.name = 'AbortError';
  }
}

export function isAbortError(error: unknown): boolean {
  return !!error && typeof error === 'object' && (error as { name?: string }).name === 'AbortError';
}

export function isBusyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const e = error as { status?: number; code?: string };
  return e.status === 429 || e.code === 'busy';
}

/** Parse an HTTP `Retry-After` header (delta-seconds or HTTP-date) or a `retry_after_seconds` body field into ms. */
export function parseRetryAfter(header: string | null | undefined, body?: unknown, now: number = Date.now()): number | undefined {
  const text = (header || '').trim();
  if (text) {
    if (/^\d+(\.\d+)?$/.test(text)) return Math.max(0, Math.round(Number(text) * 1000));
    const date = Date.parse(text);
    if (!Number.isNaN(date)) return Math.max(0, date - now);
  }
  const detail = body && typeof body === 'object' ? (body as { detail?: unknown }).detail : undefined;
  const seconds = detail && typeof detail === 'object' ? (detail as { retry_after_seconds?: unknown }).retry_after_seconds : undefined;
  if (typeof seconds === 'number' && Number.isFinite(seconds)) return Math.max(0, Math.round(seconds * 1000));
  return undefined;
}

/** Delay before retry number `attempt` (0-based). Returns -1 when the error must not be retried. */
export function retryDelayMs(error: unknown, attempt: number, policy: RetryPolicy = DEFAULT_RETRY_POLICY, random: () => number = Math.random): number {
  if (!isBusyError(error)) return -1;
  const advertised = (error as { retryAfterMs?: number }).retryAfterMs;
  if (typeof advertised === 'number' && Number.isFinite(advertised) && advertised >= 0) return Math.min(Math.max(advertised, 250), policy.maxDelayMs);
  const base = Math.min(policy.baseDelayMs * 2 ** attempt, policy.maxDelayMs);
  return Math.round(base * (1 + policy.jitter * random()));
}

type Entry = {
  key: string;
  lane?: string;
  priority: number;
  controller: AbortController;
  subscribers: number;
  started: boolean;
  settled: boolean;
  run: (signal: AbortSignal) => Promise<unknown>;
  policy: RetryPolicy;
  onRetry: Array<(info: RetryInfo) => void>;
  resolve: (value: unknown) => void;
  reject: (error: unknown) => void;
  promise: Promise<unknown>;
};

export type QueueOptions = {
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
  random?: () => number;
};

function defaultSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new QueueAbortError());
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    function onAbort() { clearTimeout(timer); reject(new QueueAbortError()); }
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

export class SerialRequestQueue {
  private waiting: Entry[] = [];
  private running: Entry | null = null;
  private readonly sleep: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly random: () => number;

  constructor(options: QueueOptions = {}) {
    this.sleep = options.sleep || defaultSleep;
    this.random = options.random || Math.random;
  }

  get pendingCount(): number { return this.waiting.length; }
  get runningKey(): string | null { return this.running?.key ?? null; }
  get idle(): boolean { return !this.running && this.waiting.length === 0; }

  enqueue<T>(task: QueueTask<T>): Promise<T> {
    if (task.signal?.aborted) return Promise.reject(new QueueAbortError());
    if (task.supersede && task.lane) {
      for (const entry of [...this.waiting]) {
        if (entry.lane === task.lane && entry.key !== task.key) this.dropWaiting(entry, new QueueAbortError('Superseded by a newer request.'));
      }
    }
    let entry = this.running?.key === task.key && !this.running.controller.signal.aborted ? this.running : this.waiting.find((e) => e.key === task.key);
    if (!entry) {
      entry = this.createEntry(task);
      const index = this.waiting.findIndex((e) => e.priority < entry!.priority);
      if (index === -1) this.waiting.push(entry); else this.waiting.splice(index, 0, entry);
    }
    if (task.onRetry) entry.onRetry.push(task.onRetry);
    const subscribed = this.subscribe<T>(entry, task.signal);
    queueMicrotask(() => this.pump());
    return subscribed;
  }

  private createEntry<T>(task: QueueTask<T>): Entry {
    let resolve!: (value: unknown) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<unknown>((res, rej) => { resolve = res; reject = rej; });
    promise.catch(() => undefined);
    return {
      key: task.key, lane: task.lane, priority: task.priority ?? 0, controller: new AbortController(), subscribers: 0, started: false, settled: false,
      run: task.run as (signal: AbortSignal) => Promise<unknown>, policy: { ...DEFAULT_RETRY_POLICY, ...task.retry }, onRetry: [], resolve, reject, promise,
    };
  }

  private subscribe<T>(entry: Entry, signal?: AbortSignal): Promise<T> {
    entry.subscribers += 1;
    return new Promise<T>((resolve, reject) => {
      let active = true;
      const onAbort = () => {
        if (!active) return;
        active = false;
        entry.subscribers -= 1;
        if (entry.subscribers <= 0 && !entry.settled) {
          if (!entry.started) this.dropWaiting(entry, new QueueAbortError());
          else entry.controller.abort();
        }
        reject(new QueueAbortError());
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      entry.promise.then(
        (value) => { if (active) { active = false; signal?.removeEventListener('abort', onAbort); resolve(value as T); } },
        (error) => { if (active) { active = false; signal?.removeEventListener('abort', onAbort); reject(error); } },
      );
    });
  }

  private dropWaiting(entry: Entry, error: Error) {
    const index = this.waiting.indexOf(entry);
    if (index !== -1) this.waiting.splice(index, 1);
    entry.settled = true;
    entry.controller.abort();
    entry.reject(error);
  }

  private pump() {
    if (this.running || this.waiting.length === 0) return;
    const entry = this.waiting.shift()!;
    this.running = entry;
    entry.started = true;
    void this.execute(entry).finally(() => {
      this.running = null;
      this.pump();
    });
  }

  private async execute(entry: Entry) {
    const { signal } = entry.controller;
    let attempt = 0;
    let totalDelay = 0;
    for (;;) {
      if (signal.aborted) { entry.settled = true; entry.reject(new QueueAbortError()); return; }
      try {
        const value = await entry.run(signal);
        entry.settled = true;
        entry.resolve(value);
        return;
      } catch (error) {
        if (signal.aborted) { entry.settled = true; entry.reject(new QueueAbortError()); return; }
        const delay = retryDelayMs(error, attempt, entry.policy, this.random);
        attempt += 1;
        if (delay < 0 || attempt >= entry.policy.maxAttempts || totalDelay + delay > entry.policy.maxTotalDelayMs) {
          entry.settled = true;
          entry.reject(error);
          return;
        }
        totalDelay += delay;
        for (const listener of entry.onRetry) {
          try { listener({ key: entry.key, attempt, delayMs: delay, error }); } catch { /* listeners must not break the queue */ }
        }
        try {
          await this.sleep(delay, signal);
        } catch {
          entry.settled = true;
          entry.reject(new QueueAbortError());
          return;
        }
      }
    }
  }
}

/** One queue per app: the backend slot is global, not per model. */
export const geometryQueue = new SerialRequestQueue();

export const GEOMETRY_PRIORITY = { analysis: 30, overlay: 20, plan: 20, result: 20, report: 0 } as const;
