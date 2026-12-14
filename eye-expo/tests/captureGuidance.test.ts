import assert from 'node:assert/strict';
import { multiPhotoDisclosure, suggestViews } from '../src/lib/captureGuidance.ts';
import { describeIntelligenceError, modelPath } from '../src/lib/intelligenceUtils.ts';

assert.deepEqual(suggestViews({ shape: 'simple', captured: [], multiViewInference: false }).map((s) => s.view), ['front', 'top']);
assert.equal(suggestViews({ shape: 'complex', captured: ['front', 'left'], multiViewInference: false }).length, 3);
assert.ok(suggestViews({ shape: 'complex', captured: [], multiViewInference: false }).every((s) => s.required === false));
assert.match(multiPhotoDisclosure(false), /one photo/);
assert.doesNotMatch(multiPhotoDisclosure(false), /improve the reconstruction/);
assert.equal(modelPath('https://x/v1/projects/p/models/a.glb?sig=1'), 'https://x/v1/projects/p/models/a.glb');
assert.match(describeIntelligenceError(409, { detail: { code: 'components_stale', message: 'x' } }), /changed/);
assert.match(describeIntelligenceError(422, { detail: { code: 'would_empty_model' } }), /whole model/);
console.log('captureGuidance tests passed');
