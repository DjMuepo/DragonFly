// A model-viewer load may still have queued local reads when React replaces
// its element. Revoking a blob: URL immediately can produce a WebKit
// access-control page error even though the old viewer is already gone.
// Retire the source from UI/state immediately, but keep its bytes readable
// for one bounded grace period (longer than the viewer's 30s load timeout).
// Only call this for object URLs owned by the viewer, never remote URLs.
export function releaseViewerObjectUrl(url: string): void {
  if (!url.startsWith('blob:')) return;
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}
