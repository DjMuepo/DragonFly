import assert from 'node:assert/strict';
import { cropFromCorners, cropFromDetection, describeCrop, isValidCrop, isWholePhoto, moveCrop, normalizeCrop, nudgeEdge, pointFromLayout, rectInLayout, scaleCrop, WHOLE_PHOTO } from '../src/lib/cropBox.ts';
import { describeIntelligenceError } from '../src/lib/intelligenceUtils.ts';

// corners in any order produce an ordered, clamped box
assert.deepEqual(cropFromCorners({ x: 0.7, y: 0.8 }, { x: 0.2, y: 0.1 }), [0.2, 0.1, 0.7, 0.8]);
assert.deepEqual(cropFromCorners({ x: -0.5, y: 0 }, { x: 1.5, y: 1 }), [0, 0, 1, 1]);
// degenerate selections are widened to the backend minimum (5%) so crop_invalid cannot be sent
const tiny = cropFromCorners({ x: 0.5, y: 0.5 }, { x: 0.51, y: 0.5 });
assert.ok(isValidCrop(tiny) && tiny[2] - tiny[0] >= 0.05 - 1e-9 && tiny[3] - tiny[1] >= 0.05 - 1e-9, String(tiny));
assert.ok(isValidCrop(normalizeCrop([0.98, 0.98, 1, 1])));
assert.ok(!isValidCrop([0.5, 0.5, 0.52, 0.9]));
// detection padding keeps the box inside the photo
assert.deepEqual(cropFromDetection([0.02, 0.3, 0.6, 0.98]), [0, 0.24, 0.66, 1]);
assert.equal(cropFromDetection(null), null);
// edge nudges, moves and scaling stay valid and inside 0..1
let box = cropFromDetection([0.3, 0.3, 0.6, 0.6])!;
assert.deepEqual(nudgeEdge(box, 'right', 0.05)[2], Math.round((box[2] + 0.05) * 10000) / 10000);
assert.deepEqual(moveCrop([0.9, 0.9, 1, 1], 0.5, 0.5), [0.9, 0.9, 1, 1], 'move is clamped so the box keeps its size');
assert.deepEqual(moveCrop([0.2, 0.2, 0.4, 0.4], -0.5, 0), [0, 0.2, 0.2, 0.4]);
for (let i = 0; i < 40; i += 1) box = scaleCrop(box, -0.05);
assert.ok(isValidCrop(box), 'shrinking never goes below the minimum');
assert.ok(isWholePhoto(scaleCrop([0.1, 0.1, 0.9, 0.9], 0.5)) && isWholePhoto(WHOLE_PHOTO) && !isWholePhoto([0, 0, 0.9, 1]));
// layout mapping for a `contain`-fitted image: letterboxed 4:3 photo in a 400x400 frame
const layout = { width: 400, height: 400 }, photo = { width: 800, height: 600 };
assert.deepEqual(pointFromLayout({ x: 0, y: 50 }, layout, photo), { x: 0, y: 0 });
assert.deepEqual(pointFromLayout({ x: 400, y: 350 }, layout, photo), { x: 1, y: 1 });
assert.deepEqual(pointFromLayout({ x: 200, y: 0 }, layout, photo), { x: 0.5, y: 0 }, 'taps in the letterbox clamp to the edge');
assert.deepEqual(rectInLayout([0.25, 0.5, 0.75, 1], layout, photo), { left: 100, top: 200, width: 200, height: 150 });
assert.equal(pointFromLayout({ x: 1, y: 1 }, { width: 0, height: 0 }, photo), null);
assert.match(describeCrop([0.1, 0.2, 0.6, 0.9]), /50% × 70%/);
assert.equal(describeCrop(WHOLE_PHOTO), 'Whole photo');
assert.match(describeIntelligenceError(422, { detail: { code: 'legacy_axes_require_standardization' } }), /Standardize/);
assert.match(describeIntelligenceError(409, { detail: { code: 'revision_stale' } }), /Reload/);
console.log('cropBox tests passed');
