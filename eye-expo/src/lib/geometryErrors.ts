/** Maps backend error payloads to clear, actionable user-facing messages. */

export type GeometryErrorRecovery = 'open-saved-model' | 'sign-in' | 'retry' | 'retake-photo' | 'none';

export type GeometryErrorDescription = {
  title: string;
  message: string;
  recovery: GeometryErrorRecovery;
};

export type GeometryErrorInput = {
  status?: number;
  code?: string;
  message?: string;
  hasSavedModel?: boolean;
};

export function parseErrorBody(raw: string): { message?: string; code?: string } {
  try {
    const data = JSON.parse(raw);
    const detail = data?.detail && typeof data.detail === 'object' ? data.detail : undefined;
    const message = data?.error || (typeof data?.detail === 'string' ? data.detail : detail?.message);
    return { message, code: data?.error_code || detail?.code };
  } catch {
    return { message: raw || undefined };
  }
}

export function describeGeometryError(input: GeometryErrorInput): GeometryErrorDescription {
  const { status, code, hasSavedModel } = input;
  switch (code) {
    case 'paid_test_allowance_exhausted':
      return {
        title: 'Paid AI allowance used up',
        message: hasSavedModel
          ? 'The controlled paid-test allowance is exhausted, but your model was already generated and saved. Open the saved model instead of regenerating.'
          : 'The controlled paid-test allowance is exhausted. No further paid AI reconstructions are permitted. If a model was generated earlier, open it from My Projects.',
        recovery: 'open-saved-model',
      };
    case 'paid_test_guest_forbidden':
      return {
        title: 'Sign in required',
        message: 'AI reconstruction is limited to the authorized test account right now. Sign in to continue.',
        recovery: 'sign-in',
      };
    case 'paid_test_unauthorized_user':
      return {
        title: 'Account not authorized',
        message: 'This account is not authorized for the controlled AI test. No charge was made.',
        recovery: 'none',
      };
    case 'isolation_uncertain':
      return {
        title: 'Could not isolate the object',
        message: 'The object could not be separated from the background with confidence. Nothing was sent for paid generation. Retake the photo on a plain background, or turn off object isolation and try again.',
        recovery: 'retry',
      };
    case 'crop_invalid':
      return { title: 'Invalid crop', message: 'The selected crop area is invalid. Adjust it and try again.', recovery: 'retry' };
    case 'daily_quota':
      return {
        title: 'Daily limit reached',
        message: 'The daily reconstruction limit has been reached. Your existing models are unaffected; try again after 24 hours.',
        recovery: hasSavedModel ? 'open-saved-model' : 'none',
      };
    case 'active_job_limit':
      return {
        title: 'Reconstruction already running',
        message: 'A reconstruction is already in progress. Wait for it to finish before starting another.',
        recovery: 'none',
      };
    case 'artifact_missing':
      return {
        title: 'Model generated but preview unavailable',
        message: 'The model was generated, but its file could not be retrieved from storage. Do not regenerate yet — check My Projects first; the model may still be saved there.',
        recovery: 'open-saved-model',
      };
    case 'provider_outcome_unknown':
      return {
        title: 'Provider outcome uncertain',
        message: 'The AI provider result is uncertain and may have completed. Check your saved projects before starting another paid attempt.',
        recovery: 'open-saved-model',
      };
    case 'interrupted':
      return {
        title: 'Service restarted',
        message: 'The service restarted before this job finished. It was not re-run automatically. Check your saved projects, then start a new attempt only if needed.',
        recovery: hasSavedModel ? 'open-saved-model' : 'retry',
      };
    case 'provider_failed':
      return {
        title: 'Reconstruction failed',
        message: 'The AI provider could not reconstruct this photo. Check lighting and framing, then try again. Transparent and reflective objects are the hardest to reconstruct.',
        recovery: 'retake-photo',
      };
    default:
      break;
  }
  if (status === 401) {
    return {
      title: 'Sign in required',
      message: 'Your session expired or you are not signed in. Sign in again to continue — your saved projects are unaffected.',
      recovery: 'sign-in',
    };
  }
  if (status === 0) {
    return {
      title: 'Connection problem',
      message: 'The network connection was interrupted. Your request was not necessarily lost — reconnect and this screen will recover the existing job instead of starting a new one.',
      recovery: 'retry',
    };
  }
  return {
    title: 'Something went wrong',
    message: input.message || 'The reconstruction service returned an unexpected error. Try again later.',
    recovery: 'retry',
  };
}
