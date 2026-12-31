import { describeIntelligenceError, modelPath } from './intelligenceUtils';
import { authHeaders, getGeometryApiBase, GeometryRequestError, newIdempotencyKey, timedFetch, waitForGeometryJob, type GeometryResponse } from './geometryApi';
import { parseRetryAfter } from './geometryQueue';

export type PhotoFinding = { code: string; level: 'info' | 'warn'; message: string; action: string };
export type PhotoCheck = {
  quality: { kind: 'image_heuristic'; disclaimer: string; findings: PhotoFinding[]; ready: boolean };
  isolation: { status: 'ok' | 'uncertain' | 'failed'; reasons: string[]; objects: number; bbox?: number[]; preview_png_base64?: string };
  provider: { max_source_images: number; multi_view_inference: boolean };
  processing_ms: number;
};
export type ComponentInfo = {
  id: string; category: string; reasons: string[]; faces: number; vertices: number; area_share?: number; relative_size?: number;
  surface_area?: number; separation?: number | null; watertight?: boolean; bbox?: { min: number[]; max: number[] };
};
export type AxisFrame = { convention: 'y_up' | 'legacy_z_up'; up_axis: 'y' | 'z'; width_axis: string; depth_axis: string; height_axis: string };
export type LabelledDimensions = { width: number; height: number; depth: number };
export type GeometryAnalysis = {
  revision_id: string; revision_seq: number;
  summary: { component_count: number; vertices: number; faces: number; scale_status: string; integrity: Record<string, any>; dimensions_mm?: Record<string, number> | null; labelled_extents?: LabelledDimensions; labelled_dimensions_mm?: LabelledDimensions | null; axis_frame?: AxisFrame };
  components: ComponentInfo[]; components_truncated?: boolean; recommended_remove_ids: string[]; recommendations: { kind: string; reason: string }[];
  orientation: { status: 'upright' | 'rotation_suggested' | 'ambiguous'; suggested_up: string; current_up: string; reason: string; requires_confirmation: boolean };
  up_axis_confirmed?: string | null;
  axis_frame: AxisFrame;
};
export type DimensionChange = { unit: string; before: LabelledDimensions; after: LabelledDimensions; relative_change: LabelledDimensions; changed: boolean; warning: string | null };
export type CleanupPlan = {
  revision_id: string; action: 'remove' | 'keep'; removed_component_ids: string[]; removed_faces: number; removed_face_share: number; kept_faces: number;
  requires_large_removal_confirmation: boolean; dimension_change: DimensionChange; scale_status: string; axis_frame: AxisFrame; original_recoverable: boolean;
};
export type QualityReport = {
  reconstruction_confidence: string; next_actions: string[];
  source_image?: any; geometry: Record<string, any>; physical_scale: Record<string, any>; printability: Record<string, any>;
  orientation: Record<string, any>; additional_photos: { improves_current_provider: boolean; message?: string };
};

async function parse(res: Response) {
  if (res.ok) return res;
  const body = await res.json().catch(() => ({}));
  const code = typeof body?.detail === 'object' ? body.detail?.code : undefined;
  const retryAfterMs = res.status === 429 || code === 'busy' ? parseRetryAfter(res.headers.get('Retry-After'), body) : undefined;
  throw new GeometryRequestError(describeIntelligenceError(res.status, body), res.status, code, retryAfterMs);
}

export async function checkPhoto(source: Blob | { uri: string }, signal?: AbortSignal): Promise<PhotoCheck> {
  const form = new FormData();
  if (typeof Blob !== 'undefined' && source instanceof Blob) form.append('image', source, 'photo.jpg');
  else form.append('image', { uri: (source as { uri: string }).uri, name: 'photo.jpg', type: 'image/jpeg' } as any);
  const res = await parse(await fetch(`${getGeometryApiBase()}/v1/geometry/photo-check`, { method: 'POST', headers: authHeaders(), body: form, signal }));
  return (await res.json()) as PhotoCheck;
}

export type IsolationPreview = {
  ok: boolean;
  isolation: { mode: string; segmentation_status: string; crop_segmentation_status?: string; reasons: string[]; crop_box: number[] | null; mask_applied: boolean; output_dimensions: [number, number]; original_preserved: boolean };
  preview_png_base64: string; submission_bytes: number; original_preserved: boolean; note: string; processing_ms: number;
};

/** Preview the isolated photo before normalization. Never starts a job or calls a provider. */
export async function previewIsolation(source: Blob | { uri: string }, options: { cropBox?: [number, number, number, number]; maskBackground?: boolean }, signal?: AbortSignal): Promise<IsolationPreview> {
  const form = new FormData();
  if (typeof Blob !== 'undefined' && source instanceof Blob) form.append('image', source, 'photo.jpg');
  else form.append('image', { uri: (source as { uri: string }).uri, name: 'photo.jpg', type: 'image/jpeg' } as any);
  if (options.cropBox) form.append('crop_box', options.cropBox.map((v) => v.toFixed(4)).join(','));
  if (options.maskBackground) form.append('mask_background', 'true');
  const res = await parse(await fetch(`${getGeometryApiBase()}/v1/geometry/isolation-preview`, { method: 'POST', headers: authHeaders(), body: form, signal }));
  return (await res.json()) as IsolationPreview;
}

export async function fetchAnalysis(modelUrl: string, signal?: AbortSignal): Promise<GeometryAnalysis> {
  const res = await parse(await fetch(`${modelPath(modelUrl)}/analysis`, { headers: authHeaders(), signal }));
  return (await res.json()) as GeometryAnalysis;
}

export async function fetchQualityReport(modelUrl: string, signal?: AbortSignal): Promise<QualityReport> {
  const res = await parse(await fetch(`${modelPath(modelUrl)}/quality-report`, { headers: authHeaders(), signal }));
  return (await res.json()) as QualityReport;
}

export type SampledThickness = {
  revision_id: string; revision_seq: number;
  status: 'sampled' | 'not_measured'; reason: string | null;
  sample_count: number; accepted_count: number;
  minimum_sampled_mm: number | null; p10_sampled_mm: number | null; median_sampled_mm: number | null;
  limitation: string;
  samples_mm?: number[];
};

/** Explicit measurement of one saved revision. Does not regenerate or edit the model. */
export async function fetchSampledThickness(modelUrl: string, revisionId: string, signal?: AbortSignal): Promise<SampledThickness> {
  const params = new URLSearchParams({ revision_id: revisionId });
  const res = await parse(await fetch(`${modelPath(modelUrl)}/sampled-thickness?${params}`, { headers: authHeaders(), signal, cache: 'no-store' }));
  return (await res.json()) as SampledThickness;
}

/** Read-only sample markers in an independent diagnostic scene. */
export async function fetchThicknessPreview(modelUrl: string, revisionId: string, thresholdMm: number, signal?: AbortSignal): Promise<Blob> {
  const params = new URLSearchParams({ revision_id: revisionId, threshold_mm: String(thresholdMm) });
  const res = await parse(await fetch(`${modelPath(modelUrl)}/sampled-thickness-preview.glb?${params}`, { headers: authHeaders(), signal, cache: 'no-store' }));
  return res.blob();
}

export type SampleInspection = {
  status: 'preview' | 'not_available'; reason: string | null;
  revision_id: string; sample_index: number; sample_mm: number; mode: 'trace' | 'trace_detail' | 'smooth' | 'thicken';
  preview_glb_base64: string | null; radius_mm?: number; moved_vertices?: number;
  max_displacement_mm?: number; roughness_before_mm?: number; roughness_after_mm?: number; limitation?: string;
  target_mm?: number; chord_before_mm?: number; chord_after_mm?: number; target_met?: boolean;
};

/** Trace one accepted sample, or trial a local smoothing or thickness candidate. No edit job. */
export async function fetchSampleInspection(modelUrl: string, revisionId: string, sampleIndex: number, mode: SampleInspection['mode'], signal?: AbortSignal, targetMm?: number): Promise<SampleInspection> {
  const params = new URLSearchParams({ revision_id: revisionId, sample_index: String(sampleIndex), mode });
  if (mode === 'thicken' && targetMm !== undefined) params.set('target_mm', String(targetMm));
  const res = await parse(await fetch(`${modelPath(modelUrl)}/sample-inspection?${params}`, { headers: authHeaders(), signal, cache: 'no-store' }));
  return (await res.json()) as SampleInspection;
}

export type PreviewSelection = { highlight?: string[]; remove?: string[]; keep?: string[]; flagged?: boolean; mode?: 'overlay' | 'result' };

/** Overlay: yellow = selected, red = pending removal, orange = flagged. Result: only what would remain after cleanup. Never persisted. */
export async function fetchSelectionPreview(modelUrl: string, selection: PreviewSelection, signal?: AbortSignal): Promise<Blob> {
  const params = new URLSearchParams();
  if (selection.highlight?.length) params.set('highlight', selection.highlight.join(','));
  if (selection.remove?.length) params.set('remove', selection.remove.join(','));
  if (selection.keep?.length) params.set('keep', selection.keep.join(','));
  if (selection.flagged) params.set('flagged', 'true');
  if (selection.mode) params.set('mode', selection.mode);
  const res = await parse(await fetch(`${modelPath(modelUrl)}/components/preview.glb?${params}`, { headers: authHeaders(), signal }));
  return res.blob();
}

/** Dry run: what a cleanup would remove and whether the measured overall size changes. Nothing is written. */
export async function fetchCleanupPlan(modelUrl: string, selection: { remove?: string[]; keep?: string[]; recommended?: boolean }, signal?: AbortSignal): Promise<CleanupPlan> {
  const params = new URLSearchParams();
  if (selection.remove?.length) params.set('remove', selection.remove.join(','));
  if (selection.keep?.length) params.set('keep', selection.keep.join(','));
  if (selection.recommended) params.set('recommended', 'true');
  const res = await parse(await fetch(`${modelPath(modelUrl)}/components/plan?${params}`, { headers: authHeaders(), signal }));
  return (await res.json()) as CleanupPlan;
}

async function postJob(path: string, body: Record<string, unknown>): Promise<GeometryResponse> {
  const res = await parse(await timedFetch(`${getGeometryApiBase()}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...authHeaders(), 'Idempotency-Key': newIdempotencyKey() },
    body: JSON.stringify(body),
  }));
  return waitForGeometryJob(await res.json());
}

export type CleanupParams = { label?: string; modelUrl: string; projectId: string; baseRevisionId?: string; componentIds?: string[]; action?: 'remove' | 'keep'; recommended?: boolean; allowLargeRemoval?: boolean };

export const cleanupGeometry = (p: CleanupParams) => postJob('/v1/geometry/cleanup', {
  label: p.label || 'Object', model_url: p.modelUrl, project_id: p.projectId, base_revision_id: p.baseRevisionId,
  component_ids: p.componentIds || [], action: p.action || 'remove', recommended: !!p.recommended, confirm: true, allow_large_removal: !!p.allowLargeRemoval,
});

export const orientGeometry = (p: { label?: string; modelUrl: string; projectId: string; baseRevisionId?: string; sourceUp: string; center?: boolean; ground?: boolean }) => postJob('/v1/geometry/orient', {
  label: p.label || 'Object', model_url: p.modelUrl, project_id: p.projectId, base_revision_id: p.baseRevisionId,
  source_up: p.sourceUp, center: p.center !== false, ground: p.ground !== false, confirm: true,
});

export type RepairReport = {
  threshold_mm: number; valid_samples: number; attempted: number;
  total_below_before: number; total_below_after: number; minimum_before_mm: number; minimum_after_mm: number;
  adjusted: { sample_index: number; before_mm: number; after_mm: number }[];
  skipped: { sample_index: number; reason: string }[]; unattempted: number;
  maximum_movement_mm: number; moved_vertices: number; contact_pairs_checked: number;
  watertight: boolean; bounds_preserved: boolean; limitation: string;
};
export type RepairPreview = {
  status: 'preview' | 'not_available'; revision_id: string; reason?: string;
  preview_id?: string; sample_index?: number | null; report?: RepairReport; preview_glb_base64?: string;
};
export async function fetchRepairPreview(modelUrl: string, revisionId: string, threshold: number, sampleIndex: number | null, signal?: AbortSignal): Promise<RepairPreview> {
  const params = new URLSearchParams({ revision_id: revisionId, threshold_mm: String(threshold) });
  if (sampleIndex !== null) params.set('sample_index', String(sampleIndex));
  const res = await parse(await fetch(`${modelPath(modelUrl)}/repair-preview?${params}`, { headers: authHeaders(), signal, cache: 'no-store' }));
  return await res.json();
}
export const applyRepair = (p: { modelUrl: string; projectId: string; revisionId: string; label?: string; threshold: number; sampleIndex: number | null; previewId: string }) => postJob('/v1/geometry/repair', {
  model_url: p.modelUrl, project_id: p.projectId, base_revision_id: p.revisionId, label: p.label || 'Object',
  threshold_mm: p.threshold, sample_index: p.sampleIndex, preview_id: p.previewId, confirm: true,
});

export type RegionOperation = 'smooth' | 'reduce_bump' | 'push_out' | 'push_in' | 'thicken';
export type RegionSpec = {
  operation: RegionOperation; point: [number, number, number]; normal: [number, number, number];
  radius_mm: number; amount_mm: number; minimum_mm: number;
};
export type RegionReport = {
  operation: RegionOperation; radius_mm: number; amount_mm: number; minimum_mm: number;
  moved_vertices: number; maximum_movement_mm: number; bounds_preserved: boolean;
  bounds_before_mm: number[]; bounds_after_mm: number[];
  selected_before_mm: number; selected_after_mm: number; sampled_before_mm: number; sampled_after_mm: number;
  valid_samples: number; contact_pairs_checked: number; roughness_before_mm: number | null;
  roughness_after_mm: number | null; watertight: boolean; limitation: string;
};
export type RegionPreview = {
  status: 'preview' | 'not_available'; revision_id: string; reason?: string;
  preview_id?: string; spec?: RegionSpec; report?: RegionReport; preview_glb_base64?: string;
};
export async function fetchRegionPreview(modelUrl: string, revisionId: string, spec: RegionSpec, signal?: AbortSignal): Promise<RegionPreview> {
  const res = await parse(await fetch(`${modelPath(modelUrl)}/region-preview`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...authHeaders() },
    body: JSON.stringify({ revision_id: revisionId, spec }), signal, cache: 'no-store',
  }));
  return res.json();
}
export const applyRegionEdit = (p: { modelUrl: string; projectId: string; revisionId: string; label?: string; spec: RegionSpec; previewId: string }) => postJob('/v1/geometry/region-edit', {
  model_url: p.modelUrl, project_id: p.projectId, base_revision_id: p.revisionId, label: p.label || 'Object',
  spec: p.spec, preview_id: p.previewId, confirm: true,
});
