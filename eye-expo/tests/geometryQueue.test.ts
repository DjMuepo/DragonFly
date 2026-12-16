/**
 * Unit tests for the serial geometry request queue: ordering, de-duplication, supersede, cancellation, and bounded
 * retry with backoff that honours Retry-After. Deterministic: sleeps are recorded, not awaited in real time.
 * Run: node --experimental-strip-types tests/geometryQueue.test.ts
 */
import { DEFAULT_RETRY_POLICY, QueueAbortError, SerialRequestQueue, isAbortError, isBusyError, parseRetryAfter, retryDelayMs } from '../src/lib/geometryQueue.ts';

/** Same shape as GeometryRequestError (status/code/retryAfterMs); the queue only relies on these fields. */
class GeometryRequestError extends Error {
  status: number; code?: string; retryAfterMs?: number;
  constructor(message: string, status: number, code?: string, retryAfterMs?: number) { super(message); this.status = status; this.code = code; this.retryAfterMs = retryAfterMs; }
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
const tick = () => new Promise<void>((r) => setTimeout(r, 0));
const flush = async (n = 5) => { for (let i = 0; i < n; i += 1) await tick(); };
const busy = (retryAfterMs?: number) => new GeometryRequestError('busy', 429, 'busy', retryAfterMs);

function makeQueue() {
  const sleeps: number[] = [];
  const queue = new SerialRequestQueue({ sleep: async (ms, signal) => { sleeps.push(ms); await tick(); if (signal.aborted) throw new QueueAbortError(); }, random: () => 0 });
  return { queue, sleeps };
}

// ---- Retry-After parsing
assert(parseRetryAfter('2') === 2000, 'delta seconds');
assert(parseRetryAfter(' 0.5 ') === 500, 'fractional seconds');
const now = Date.parse('Wed, 21 Oct 2026 07:28:00 GMT');
assert(parseRetryAfter('Wed, 21 Oct 2026 07:28:03 GMT', undefined, now) === 3000, 'HTTP-date');
assert(parseRetryAfter(null, { detail: { code: 'busy', retry_after_seconds: 4 } }) === 4000, 'body fallback');
assert(parseRetryAfter(null, { detail: 'busy' }) === undefined, 'no hint');
assert(parseRetryAfter('garbage') === undefined, 'unparseable header ignored');

// ---- retry delay policy
assert(isBusyError(busy()) && isBusyError({ code: 'busy' }) && !isBusyError(new GeometryRequestError('x', 500)), 'busy detection');
assert(retryDelayMs(new GeometryRequestError('x', 500), 0) === -1, 'non-busy errors are not retried');
assert(retryDelayMs(busy(2000), 0) === 2000 && retryDelayMs(busy(2000), 3) === 2000, 'Retry-After wins over backoff');
assert(retryDelayMs(busy(0), 0) === 250, 'Retry-After floors at 250 ms');
assert(retryDelayMs(busy(60000), 0) === DEFAULT_RETRY_POLICY.maxDelayMs, 'Retry-After is capped');
const noJitter = { ...DEFAULT_RETRY_POLICY, jitter: 0 };
assert([0, 1, 2, 3, 4].map((a) => retryDelayMs(busy(), a, noJitter)).join() === '1000,2000,4000,8000,8000', 'exponential backoff capped at 8 s');
assert(retryDelayMs(busy(), 0, DEFAULT_RETRY_POLICY, () => 1) === 1150, 'jitter adds at most 15%');
console.log('PASS retry-after parsing and backoff policy');

// ---- serial execution, priority
{
  const { queue } = makeQueue();
  const log: string[] = [];
  let release!: () => void;
  const first = queue.enqueue({ key: 'a', run: () => new Promise<string>((r) => { log.push('a:start'); release = () => r('a'); }) });
  await flush();
  const second = queue.enqueue({ key: 'b', priority: 0, run: async () => { log.push('b:start'); return 'b'; } });
  const third = queue.enqueue({ key: 'c', priority: 10, run: async () => { log.push('c:start'); return 'c'; } });
  await flush();
  assert(log.join() === 'a:start' && queue.pendingCount === 2, `only one task runs at a time: ${log}`);
  release();
  assert((await Promise.all([first, second, third])).join() === 'a,b,c', 'all results delivered');
  assert(log.join() === 'a:start,c:start,b:start', `higher priority waits ahead of lower: ${log}`);
  assert(queue.idle, 'queue drains');
  console.log('PASS serial execution with priority');
}

// ---- de-duplication of identical in-flight requests (repeated taps)
{
  const { queue } = makeQueue();
  let runs = 0;
  let release!: () => void;
  const run = () => new Promise<number>((r) => { runs += 1; release = () => r(runs); });
  const p1 = queue.enqueue({ key: 'same', run });
  const p2 = queue.enqueue({ key: 'same', run });
  await flush();
  const p3 = queue.enqueue({ key: 'same', run }); // joins the *running* entry
  release();
  const values = await Promise.all([p1, p2, p3]);
  assert(runs === 1 && values.join() === '1,1,1', `identical requests share one execution (runs=${runs})`);
  const p4 = await queue.enqueue({ key: 'same', run: async () => 99 });
  assert(p4 === 99, 'after settling, the same key runs again');
  console.log('PASS identical in-flight requests are de-duplicated');
}

// ---- supersede: only the latest highlight in a lane is sent
{
  const { queue } = makeQueue();
  const sent: string[] = [];
  let release!: () => void;
  const blocker = queue.enqueue({ key: 'blocker', run: () => new Promise<void>((r) => { release = r; }) });
  const h1 = queue.enqueue({ key: 'h1', lane: 'overlay', supersede: true, run: async () => { sent.push('h1'); } });
  const h2 = queue.enqueue({ key: 'h2', lane: 'overlay', supersede: true, run: async () => { sent.push('h2'); } });
  const other = queue.enqueue({ key: 'plan', lane: 'plan', run: async () => { sent.push('plan'); } });
  const h3 = queue.enqueue({ key: 'h3', lane: 'overlay', supersede: true, run: async () => { sent.push('h3'); } });
  const outcomes = await Promise.allSettled([h1, h2]);
  assert(outcomes.every((o) => o.status === 'rejected' && isAbortError((o as PromiseRejectedResult).reason)), 'superseded tasks reject with AbortError');
  release();
  await Promise.all([blocker, other, h3]);
  assert(sent.join() === 'plan,h3', `only the newest overlay and unrelated lanes run: ${sent}`);
  console.log('PASS supersede drops stale waiting tasks in a lane');
}

// ---- cancellation: waiting, running (shared and exclusive), and during retry sleep
{
  const { queue, sleeps } = makeQueue();
  const log: string[] = [];
  let releaseA!: () => void;
  const controllerA = new AbortController();
  const controllerShared = new AbortController();
  const a = queue.enqueue({ key: 'a', signal: controllerA.signal, run: (signal) => new Promise<string>((r, rej) => { log.push('a:start'); releaseA = () => r('a'); signal.addEventListener('abort', () => rej(new QueueAbortError())); }) });
  const aShared = queue.enqueue({ key: 'a', signal: controllerShared.signal, run: async () => 'never' });
  const controllerB = new AbortController();
  const b = queue.enqueue({ key: 'b', signal: controllerB.signal, run: async () => { log.push('b:start'); return 'b'; } });
  await flush();
  controllerB.abort();
  await assertRejectsAbort(b, 'waiting task aborted before it is sent');
  controllerA.abort(); // another subscriber still needs 'a': keep it running
  await assertRejectsAbort(a, 'aborted subscriber is released immediately');
  await flush();
  assert(queue.runningKey === 'a', 'shared running task continues for the remaining subscriber');
  releaseA();
  assert((await aShared) === 'a', 'remaining subscriber gets the result');
  assert(!log.includes('b:start'), 'cancelled waiting task never ran');

  // exclusive running task: abort propagates to the fetch signal
  const controllerC = new AbortController();
  let cSignalAborted = false;
  const c = queue.enqueue({ key: 'c', signal: controllerC.signal, run: (signal) => new Promise<string>((_, rej) => { signal.addEventListener('abort', () => { cSignalAborted = true; rej(new QueueAbortError()); }); }) });
  await flush();
  controllerC.abort();
  await assertRejectsAbort(c, 'exclusive running task rejects on abort');
  assert(cSignalAborted, 'abort reaches the in-flight request signal');

  // abort during retry sleep
  const controllerD = new AbortController();
  let dRuns = 0;
  const d = queue.enqueue({ key: 'd', signal: controllerD.signal, run: async () => { dRuns += 1; throw busy(3000); } });
  await tick();
  controllerD.abort();
  await assertRejectsAbort(d, 'abort during backoff sleep stops the retry');
  await flush();
  assert(dRuns === 1 && sleeps.length === 1 && sleeps[0] === 3000, `one attempt, one interrupted sleep: runs=${dRuns} sleeps=${sleeps}`);
  assert(queue.idle, 'queue is idle after cancellations (no stuck state)');
  console.log('PASS cancellation of waiting, running, shared and retrying tasks');
}

// ---- bounded retry honouring Retry-After, then plain backoff, then give up
{
  const { queue, sleeps } = makeQueue();
  let attempts = 0;
  const notices: number[] = [];
  const value = await queue.enqueue({ key: 'r', onRetry: (i) => notices.push(i.delayMs), run: async () => { attempts += 1; if (attempts <= 2) throw busy(2000); return 'ok'; } });
  assert(value === 'ok' && attempts === 3, `recovers after two busy responses (attempts=${attempts})`);
  assert(sleeps.join() === '2000,2000' && notices.join() === '2000,2000', `waits exactly the advertised Retry-After: ${sleeps}`);

  sleeps.length = 0; attempts = 0;
  const outcome = await queue.enqueue({ key: 'r2', retry: { jitter: 0 }, run: async () => { attempts += 1; throw busy(); } }).then(() => 'resolved', (e) => e);
  assert(outcome instanceof GeometryRequestError && outcome.status === 429, 'gives up with the last busy error');
  assert(attempts === DEFAULT_RETRY_POLICY.maxAttempts && sleeps.join() === '1000,2000,4000', `bounded attempts with exponential backoff: attempts=${attempts} sleeps=${sleeps}`);

  sleeps.length = 0; attempts = 0;
  const capped = await queue.enqueue({ key: 'r3', retry: { maxTotalDelayMs: 2500, jitter: 0 }, run: async () => { attempts += 1; throw busy(); } }).then(() => 'resolved', (e) => e);
  assert(capped instanceof GeometryRequestError && sleeps.join() === '1000' && attempts === 2, `total delay budget stops retries early: ${sleeps}`);

  attempts = 0;
  const fatal = await queue.enqueue({ key: 'r4', run: async () => { attempts += 1; throw new GeometryRequestError('nope', 500); } }).then(() => 'resolved', (e) => e);
  assert(fatal instanceof GeometryRequestError && fatal.status === 500 && attempts === 1, 'non-busy failures are not retried');
  const after = await queue.enqueue({ key: 'r5', run: async () => 'alive' });
  assert(after === 'alive' && queue.idle, 'queue keeps working after failures');
  console.log('PASS bounded retry with Retry-After, backoff and give-up');
}

async function assertRejectsAbort(promise: Promise<unknown>, label: string) {
  const outcome = await promise.then(() => 'resolved', (e) => e);
  assert(outcome !== 'resolved' && isAbortError(outcome), `${label}: expected AbortError, got ${String(outcome)}`);
}

console.log('geometryQueue tests PASS');
