/** Tap-to-select mapping: material/node name -> component id, tap vs drag, viewer capability probing. */
import { OVERLAY_OTHER_NODE, componentIdFromPick, isTap, pickFromViewer } from '../src/lib/componentPick.ts';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}
const ids = ['c_body000001', 'c_debris0001'];
assert(componentIdFromPick('c_debris0001', ids) === 'c_debris0001', 'exact id resolves');
assert(componentIdFromPick(' c_debris0001 ', ids) === 'c_debris0001', 'whitespace tolerated');
assert(componentIdFromPick(OVERLAY_OTHER_NODE, ids) === null, 'grouped remainder is not selectable');
assert(componentIdFromPick('material_0', ids) === null && componentIdFromPick(null, ids) === null && componentIdFromPick('', ids) === null, 'unknown names resolve to nothing');
assert(isTap({ x: 10, y: 10 }, { x: 14, y: 7 }) && !isTap({ x: 10, y: 10 }, { x: 30, y: 10 }) && !isTap(null, { x: 0, y: 0 }), 'tap vs drag');
assert(pickFromViewer({ materialFromPoint: () => ({ name: 'c_body000001' }) }, 1, 2).name === 'c_body000001', 'material name picked');
assert(pickFromViewer({ materialFromPoint: () => null }, 1, 2).name === null, 'miss reports null');
assert(pickFromViewer({}, 1, 2).source === 'none' && pickFromViewer(null, 1, 2).source === 'none', 'viewers without picking are tolerated');
assert(pickFromViewer({ materialFromPoint: () => { throw new Error('not ready'); } }, 1, 2).name === null, 'picking errors are swallowed');
console.log('componentPick tests PASS');
