import { planReconstruction } from '../src/lib/reconstructionPlan.ts';

function expect(actual: unknown, expected: unknown, label: string) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${label}: expected ${b}, got ${a}`);
}

// 1. Refresh / back-navigation after a completed generation: show the existing
// model, never touch the network, never submit.
expect(
  planReconstruction({ completedModelUrl: 'https://api.example.test/v1/projects/p1/models/bottle.glb', jobId: 'job-1', idempotencyKey: 'key-1', hasImage: true, hasPendingSubmission: false }),
  { action: 'show-existing' },
  'completed model wins over resume',
);

// 2. Refresh mid-generation: resume the accepted job (safe GET), do not resubmit.
expect(
  planReconstruction({ jobId: 'job-1', idempotencyKey: 'key-1', hasImage: true, hasPendingSubmission: true }),
  { action: 'resume-job', jobId: 'job-1' },
  'mid-generation refresh resumes job',
);

// 3. Submission interrupted before the backend replied: look the key up first;
// only an explicitly started pending submission may fall back to re-sending the
// SAME idempotency key (deduplicated server-side).
expect(
  planReconstruction({ idempotencyKey: 'key-1', hasImage: true, hasPendingSubmission: true }),
  { action: 'lookup-key', idempotencyKey: 'key-1', fallback: 'submit-same-key' },
  'interrupted upload may complete with the same key',
);
expect(
  planReconstruction({ idempotencyKey: 'key-1', hasImage: true, hasPendingSubmission: false }),
  { action: 'lookup-key', idempotencyKey: 'key-1', fallback: 'await-action' },
  'a stale key without a pending record never auto-submits',
);
expect(
  planReconstruction({ idempotencyKey: 'key-1', hasImage: false, hasPendingSubmission: true }),
  { action: 'lookup-key', idempotencyKey: 'key-1', fallback: 'await-action' },
  'no image means no fallback submission',
);

// 4. Plain navigation to the screen with an image but no job, no key, no intent:
// wait for the user instead of auto-starting a paid prediction.
expect(
  planReconstruction({ hasImage: true, hasPendingSubmission: false }),
  { action: 'await-action', reason: 'needs-user-action' },
  'navigation alone never submits',
);
expect(
  planReconstruction({ hasImage: false, hasPendingSubmission: false }),
  { action: 'await-action', reason: 'no-image' },
  'no image and nothing to resume',
);

// 5. Explicit user intent is the only path to a brand-new submission, and it
// overrides an existing completed model or resumable job.
expect(
  planReconstruction({ intent: 'new', completedModelUrl: 'https://api.example.test/m.glb', jobId: 'job-1', hasImage: true, hasPendingSubmission: false }),
  { action: 'submit-new' },
  'explicit intent submits new work',
);
expect(
  planReconstruction({ intent: 'new', hasImage: false, hasPendingSubmission: false }),
  { action: 'await-action', reason: 'no-image' },
  'explicit intent without a photo cannot submit',
);

// 6. A non-http model URL (cleared or corrupt state) is not treated as complete.
expect(
  planReconstruction({ completedModelUrl: '', jobId: 'job-1', hasImage: true, hasPendingSubmission: false }),
  { action: 'resume-job', jobId: 'job-1' },
  'empty URL falls through to resume',
);

console.log('reconstruction plan PASS');
