import { describeGeometryError, parseErrorBody } from '../src/lib/geometryErrors.ts';

function check(condition: boolean, label: string) {
  if (!condition) throw new Error(label);
}

// Structured backend payloads are parsed instead of shown as raw JSON.
const parsed = parseErrorBody(JSON.stringify({ ok: false, error: 'The controlled-test paid prediction allowance is exhausted. No further paid predictions are permitted.', error_code: 'paid_test_allowance_exhausted', detail: 'x' }));
check(parsed.code === 'paid_test_allowance_exhausted', 'parses error_code');
check(!!parsed.message && !parsed.message.includes('{'), 'parses human message');
check(parseErrorBody('plain text').message === 'plain text', 'non-JSON body falls back to text');
check(parseErrorBody('').message === undefined, 'empty body yields no message');

// Paid allowance exhaustion points the user at the already-saved model.
const exhausted = describeGeometryError({ status: 429, code: 'paid_test_allowance_exhausted', hasSavedModel: true });
check(exhausted.recovery === 'open-saved-model', 'allowance exhaustion recovers via saved model');
check(exhausted.message.includes('already generated and saved'), 'allowance exhaustion explains the saved model');
check(!exhausted.message.includes('error_code'), 'no raw fields leak');

// Authentication, artifact, quality, and network classes are distinguished.
check(describeGeometryError({ status: 401 }).recovery === 'sign-in', '401 asks to sign in');
check(describeGeometryError({ code: 'paid_test_guest_forbidden' }).recovery === 'sign-in', 'guest gate asks to sign in');
check(describeGeometryError({ code: 'artifact_missing' }).recovery === 'open-saved-model', 'artifact missing checks projects first');
check(describeGeometryError({ code: 'artifact_missing' }).title.includes('preview unavailable'), 'artifact missing names the real situation');
check(describeGeometryError({ code: 'provider_outcome_unknown' }).recovery === 'open-saved-model', 'uncertain outcome checks projects first');
check(describeGeometryError({ code: 'provider_failed' }).recovery === 'retake-photo', 'provider failure suggests retake');
check(describeGeometryError({ code: 'provider_failed' }).message.toLowerCase().includes('transparent'), 'provider failure includes capture guidance');
check(describeGeometryError({ status: 0 }).recovery === 'retry', 'network interruption retries');
check(describeGeometryError({ status: 0 }).message.includes('recover the existing job'), 'network message promises no duplicate submission');
check(describeGeometryError({ code: 'daily_quota' }).title.includes('Daily limit'), 'quota error named');
check(describeGeometryError({ message: 'odd failure' }).message === 'odd failure', 'unknown errors keep their message');

console.log('geometry errors PASS');
