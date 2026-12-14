import { describeIntelligenceError, modelPath } from './intelligenceUtils';
import { authHeaders, getGeometryApiBase, GeometryRequestError, newIdempotencyKey, timedFetch, waitForGeometryJob, type GeometryResponse } from './geometryApi';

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
export type GeometryAnalysis = {
  revision_id: string; revision_seq: number;
  summary: { component_count: number; vertices: number; faces: number; scale_status: string; integrity: Record<string, any>; dimensions_mm?: Record<string, number> };
  components: ComponentInfo[]; components_truncated?: boolean; recommended_remove_ids: string[]; recommendations: { kind: string; reason: string }[];
  orientation: { status: 'upright' | 'rotation_suggested' | 'ambiguous'; suggested_up: string; current_up: string; reason: string; requires_confirmation: boolean };
  up_axis_confirmed?: string | null;
};
export type QualityReport = {
  reconstruction_confidence: string; next_actions: string[];
  source_image?: any; geometry: Record<string, any>; physical_scale: Record<string, any>; printability: Record<string, any>;
  orientation: Record<string, any>; additional_photos: { improves_current_provider: boolean; message?: string };
};

async function parse(res: Response) {
  if (res.ok) return res;
  const body = await res.json().catch(() => ({}));
  throw new GeometryRequestError(describeIntelligenceError(res.status, body), res.status, typeof body?.detail === 'object' ? body.detail?.code : undefined);
}

export async function checkPhoto(source: Blob | { uri: string }, signal?: AbortSignal): Promise<PhotoCheck> {
  const form = new FormData();
  if (typeof Blob !== 'undefined' && source instanceof Blob) form.append('image', source, 'photo.jpg');
  else form.append('image', { uri: (source as { uri: string }).uri, name: 'photo.jpg', type: 'image/jpeg' } as any);
  const res = await parse(await fetch(`${getGeometryApiBase()}/v1/geometry/photo-check`, { method: 'POST', headers: authHeaders(), body: form, signal }));
  return (await res.json()) as PhotoCheck;
}

export async function fetchAnalysis(modelUrl: string, signal?: AbortSignal): Promise<GeometryAnalysis> {
  const res = await parse(await fetch(`${modelPath(modelUrl)}/analysis`, { headers: authHeaders(), signal }));
  return (await res.json()) as GeometryAnalysis;
}

export async function fetchQualityReport(modelUrl: string, signal?: AbortSignal): Promise<QualityReport> {
  const res = await parse(await fetch(`${modelPath(modelUrl)}/quality-report`, { headers: authHeaders(), signal }));
  return (await res.json()) as QualityReport;
}

export async function fetchSelectionPreview(modelUrl: string, selection: { highlight?: string[]; remove?: string[]; flagged?: boolean }, signal?: AbortSignal): Promise<Blob> {
  const params = new URLSearchParams();
  if (selection.highlight?.length) params.set('highlight', selection.highlight.join(','));
  if (selection.remove?.length) params.set('remove', selection.remove.join(','));
  if (selection.flagged) params.set('flagged', 'true');
  const res = await parse(await fetch(`${modelPath(modelUrl)}/components/preview.glb?${params}`, { headers: authHeaders(), signal }));
  return res.blob();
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
