import { snapshotCleanup, previewSelection, cleanupPayload, canConfirmPreview, type GeometryScope } from '../src/lib/cleanupSafety.ts';

function assert(condition: unknown, message: string): asserts condition { if (!condition) throw new Error(message); }
function rejects(run: () => unknown, label: string) { let failed = false; try { run(); } catch { failed = true; } assert(failed, label); }
const scope: GeometryScope = { projectId: 'p1', modelUrl: 'https://mock/model.glb', revisionId: 'r0' };
const selected = ['debris1'];
const plan = { revision_id: 'r0', action: 'remove' as const, removed_component_ids: ['debris1'], requires_large_removal_confirmation: false };
const remove = snapshotCleanup(scope, 'remove', selected, plan);
selected.push('body'); plan.removed_component_ids.push('body');
assert(previewSelection(remove).remove?.join() === 'debris1', 'preview uses frozen component IDs');
assert(cleanupPayload(remove).componentIds.join() === 'debris1', 'confirmation uses the previewed IDs even if selection or plan changes');
assert(cleanupPayload(remove).baseRevisionId === 'r0', 'confirmation uses exact revision');
assert(!cleanupPayload(remove).recommended, 'confirmation cannot recalculate recommended removal');
for (const stage of ['loading', 'rendering', 'error', 'original'] as const) assert(!canConfirmPreview(remove, scope, 'result', stage), 'non-ready preview blocks confirmation');
assert(!canConfirmPreview(remove, scope, 'original', 'ready'), 'original view blocks confirmation');
assert(canConfirmPreview(remove, scope, 'result', 'ready'), 'ready result can be approved');
assert(!canConfirmPreview(remove, { ...scope, revisionId: 'r1' }, 'result', 'ready'), 'new revision blocks stale confirmation');
assert(!canConfirmPreview(remove, { ...scope, modelUrl: 'https://mock/another.glb' }, 'result', 'ready'), 'new model blocks stale confirmation');
assert(!canConfirmPreview(remove, { ...scope, projectId: 'p2' }, 'result', 'ready'), 'new project blocks stale confirmation');
assert(!canConfirmPreview(remove, null, 'result', 'ready'), 'unavailable revision blocks confirmation');
rejects(() => snapshotCleanup(scope, 'remove', ['debris1'], { ...plan, revision_id: 'r1' }), 'mismatched server revision rejected');
rejects(() => snapshotCleanup(scope, 'remove', ['debris1'], plan), 'mismatched removal set rejected');
rejects(() => snapshotCleanup(scope, 'keep', ['debris1'], { ...plan, action: 'keep' }), 'plan removing selected keep part rejected');
const keep = snapshotCleanup(scope, 'keep', ['body'], { ...plan, action: 'keep', removed_component_ids: Array.from({ length: 225 }, (_, i) => 'debris' + i), requires_large_removal_confirmation: true });
assert(previewSelection(keep).keep?.join() === 'body' && cleanupPayload(keep).action === 'keep' && cleanupPayload(keep).componentIds.join() === 'body', 'keep preview and edit use same keep IDs without truncating large removed sets');
assert(cleanupPayload(keep).allowLargeRemoval, 'large-removal warning preserved from plan');
const recommended = snapshotCleanup(scope, 'recommended', [], { ...plan, removed_component_ids: ['debris1', 'debris2'] });
assert(previewSelection(recommended).remove?.join() === 'debris1,debris2' && cleanupPayload(recommended).componentIds.join() === 'debris1,debris2' && !cleanupPayload(recommended).recommended, 'recommended preview matches explicit edit IDs');
console.log('cleanupSafety tests PASS');
