/** A cleanup confirmation is bound to the exact server plan and immutable model revision. */
export type GeometryScope = Readonly<{ projectId: string; modelUrl: string; revisionId: string }>;
export type CleanupKind = 'remove' | 'keep' | 'recommended';
export type PreviewStatus = 'original' | 'loading' | 'rendering' | 'ready' | 'error';
export type PreviewViewerStatus = 'ready' | 'error';
export type CleanupSnapshot = Readonly<{
  scope: GeometryScope; action: 'remove' | 'keep'; componentIds: readonly string[];
  removedIds: readonly string[]; allowLargeRemoval: boolean;
}>;
export function sameScope(a: GeometryScope | null | undefined, b: GeometryScope | null | undefined): boolean {
  return !!a && !!b && a.projectId === b.projectId && a.modelUrl === b.modelUrl && a.revisionId === b.revisionId;
}
type Plan = { revision_id: string; action: 'remove' | 'keep'; removed_component_ids: string[]; requires_large_removal_confirmation: boolean };

/** Keep uses its exact keep IDs for preview and commit (the removed list may exceed the API cap).
 * Recommended cleanup uses the exact removed IDs from the plan, never a fresh recommendation at commit time. */
export function snapshotCleanup(scope: GeometryScope, kind: CleanupKind, selection: readonly string[], plan: Plan): CleanupSnapshot {
  if (plan.revision_id !== scope.revisionId) throw new Error('The model changed before the preview was prepared. Re-analyse it.');
  const action = kind === 'keep' ? 'keep' : 'remove';
  if (plan.action !== action) throw new Error('The removal plan does not match this action. Try again.');
  const removedIds = [...new Set(plan.removed_component_ids)];
  const selected = [...new Set(selection)];
  if (!removedIds.length || removedIds.some((id) => !id)) throw new Error('No parts would be removed.');
  if (kind === 'remove' && (removedIds.length !== selected.length || removedIds.some((id) => !selected.includes(id)))) throw new Error('The removal plan does not match the selected parts. Try again.');
  if (kind === 'keep' && (!selected.length || removedIds.some((id) => selected.includes(id)))) throw new Error('The keep plan does not match the selected parts. Try again.');
  return Object.freeze({ scope: Object.freeze({...scope}), action, componentIds: Object.freeze(kind === 'keep' ? selected : removedIds.slice()), removedIds: Object.freeze(removedIds), allowLargeRemoval: plan.requires_large_removal_confirmation === true });
}
export function previewSelection(snapshot: CleanupSnapshot): { mode: 'result'; remove?: string[]; keep?: string[] } {
  const ids = [...snapshot.componentIds];
  return snapshot.action === 'keep' ? { mode: 'result', keep: ids } : { mode: 'result', remove: ids };
}
export function cleanupPayload(snapshot: CleanupSnapshot) {
  return { modelUrl: snapshot.scope.modelUrl, projectId: snapshot.scope.projectId, baseRevisionId: snapshot.scope.revisionId, action: snapshot.action, componentIds: [...snapshot.componentIds], recommended: false, allowLargeRemoval: snapshot.allowLargeRemoval };
}
export function canConfirmPreview(snapshot: CleanupSnapshot, current: GeometryScope | null, view: 'original' | 'result', status: PreviewStatus): boolean {
  return sameScope(snapshot.scope, current) && view === 'result' && status === 'ready';
}
