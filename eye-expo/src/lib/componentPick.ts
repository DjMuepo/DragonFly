/**
 * Tap-to-select plumbing between the 3D viewer and the geometry panel.
 *
 * The overlay GLB served by `components/preview.glb` names one node and one material per listed component (the name is
 * the component id). On web, `<model-viewer>` can report the material under a pixel (`materialFromPoint`), so a tap on
 * the overlay resolves to a component id without any coordinate mapping. The viewer broadcasts the picked name as a
 * DOM event; the panel maps it back to a component. Taps on the plain model (no overlay) or on the grouped
 * `other_parts` node resolve to nothing, and the labelled parts list remains the fallback.
 */

export const VIEWER_PICK_EVENT = 'dragonfly:viewer-pick';
export const OVERLAY_OTHER_NODE = 'other_parts';
/** Pointer travel (CSS px) beyond which a pointer-up is a camera drag, not a tap. */
export const TAP_SLOP_PX = 8;

export type ViewerPickDetail = { name: string | null; source: 'material' | 'node' | 'none' };

export function isTap(start: { x: number; y: number } | null, end: { x: number; y: number }, slop = TAP_SLOP_PX): boolean {
  if (!start) return false;
  return Math.abs(end.x - start.x) <= slop && Math.abs(end.y - start.y) <= slop;
}

/** Resolve a picked material/node name to a listed component id, or null when the tap did not hit a selectable part. */
export function componentIdFromPick(name: string | null | undefined, componentIds: readonly string[]): string | null {
  if (!name || name === OVERLAY_OTHER_NODE) return null;
  const trimmed = name.trim();
  return componentIds.includes(trimmed) ? trimmed : null;
}

/** Ask a `<model-viewer>` element what sits under a client-space point. Returns null when picking is unsupported. */
export function pickFromViewer(viewer: any, clientX: number, clientY: number): ViewerPickDetail {
  try {
    if (viewer && typeof viewer.materialFromPoint === 'function') {
      const material = viewer.materialFromPoint(clientX, clientY);
      if (material && typeof material.name === 'string') return { name: material.name, source: 'material' };
      return { name: null, source: 'none' };
    }
  } catch {
    // Picking is best-effort; the parts list always works.
  }
  return { name: null, source: 'none' };
}

export function dispatchViewerPick(detail: ViewerPickDetail) {
  if (typeof window === 'undefined' || typeof CustomEvent === 'undefined') return;
  window.dispatchEvent(new CustomEvent(VIEWER_PICK_EVENT, { detail }));
}
