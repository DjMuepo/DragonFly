/**
 * Decides what the Generate 3D screen does when it (re)mounts or re-runs.
 *
 * Cost-safety invariant: a NEW paid reconstruction is only ever submitted when
 * the user explicitly asked for one (`intent === 'new'`) or when an explicitly
 * started submission was interrupted mid-flight and the backend never accepted
 * it (`hasPendingSubmission` with the original idempotency key, which the
 * backend deduplicates). Navigation, refresh, back-navigation and state
 * rehydration can only show the existing model or resume an existing job.
 */

export type ReconstructionPlanInput = {
  /** Explicit user request recorded by a button press on a previous screen. */
  intent?: 'new';
  /** A completed model URL already in the store (http/https). */
  completedModelUrl?: string;
  /** Server-accepted job id (pending or completed). */
  jobId?: string;
  /** Idempotency key of a submission that may or may not have been accepted. */
  idempotencyKey?: string;
  /** Whether a source photo is available for a new submission. */
  hasImage: boolean;
  /**
   * Whether a persisted pending-submission record exists, meaning the user
   * explicitly started a generation that never reached a terminal state.
   */
  hasPendingSubmission: boolean;
};

export type ReconstructionPlan =
  | { action: 'show-existing' }
  | { action: 'resume-job'; jobId: string }
  | { action: 'lookup-key'; idempotencyKey: string; fallback: 'submit-same-key' | 'await-action' }
  | { action: 'submit-new' }
  | { action: 'await-action'; reason: 'no-image' | 'needs-user-action' };

export function planReconstruction(input: ReconstructionPlanInput): ReconstructionPlan {
  if (input.intent === 'new') {
    return input.hasImage ? { action: 'submit-new' } : { action: 'await-action', reason: 'no-image' };
  }
  if (input.completedModelUrl && /^https?:\/\//i.test(input.completedModelUrl)) {
    return { action: 'show-existing' };
  }
  if (input.jobId) {
    return { action: 'resume-job', jobId: input.jobId };
  }
  if (input.idempotencyKey) {
    return {
      action: 'lookup-key',
      idempotencyKey: input.idempotencyKey,
      fallback: input.hasPendingSubmission && input.hasImage ? 'submit-same-key' : 'await-action',
    };
  }
  return { action: 'await-action', reason: input.hasImage ? 'needs-user-action' : 'no-image' };
}
