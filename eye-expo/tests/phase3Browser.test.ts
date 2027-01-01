/**
 * Phase 3.1 browser regression suite (WebKit / iPhone profile) against the production web build served by the
 * real Node server (scripts/serve-web.mjs). All backend traffic is mocked in-process; no provider is ever called
 * and the paid `generate-from-image` endpoint is asserted to receive zero requests.
 *
 * Covers: account/viewer refresh, auth persistence, saved-project recovery, geometry analysis, component
 * highlighting in the 3D viewer, removal preview + confirm + undo, orientation followed by calibration/editing,
 * undo/redo/reset, GLB/STL downloads, mobile layout, error recovery, and the manual isolation (crop) flow.
 *
 * Usage: npm run test:browser   (EYE_E2E_REUSE_DIST=1 reuses dist-e2e from a previous run)
 */
import { join } from 'node:path';
import { webkit, devices, type BrowserContext, type Page, type Route } from 'playwright-core';
import { API_BASE, PNG_1X1, ROOT, assert, buildExport, ensureWebkit, persistedState, startServeWeb, waitForText } from './e2eSupport.ts';

const DIST = join(ROOT, 'dist-e2e');
const user = { id: 'u1', email: 'tester@example.com', name: 'Tester' };
const modelUrl = (name: string) => `${API_BASE}/v1/projects/p1/models/${name}`;

type Dims = { width: number; height: number; depth: number };
type Rev = { id: string; seq: number; kind: string; provider_kind: string; change_kind?: string; scale_status: 'unknown' | 'calibrated'; model_name: string; calibration?: any; validation: any; summary?: string };

function validation(dims: Dims, scale: 'unknown' | 'calibrated', extra: Record<string, unknown> = {}) {
  const dimensions = { width: dims.width, depth: dims.depth, height: dims.height };
  return {
    watertight: true, mesh_integrity: { winding_consistent: true, body_count: 1, vertices: 100, faces: 200 }, scale_status: scale,
    dimensions_mm: scale === 'calibrated' ? dimensions : null, dimensions_model_units: scale === 'calibrated' ? null : dimensions,
    minimum_feature_thickness_mm: null, minimum_feature_thickness_status: 'not_measured', axis_convention: 'y_up', up_axis: 'y', warnings: [], ...extra,
  };
}

/** Stateful in-memory backend: revisions, cursor, jobs. Mirrors the response shapes of the FastAPI service. */
class MockBackend {
  revisions: Rev[] = [{ id: 'r0', seq: 0, kind: 'generate', provider_kind: 'ai', scale_status: 'unknown', model_name: 'bottle.glb', validation: validation({ width: 2.24, height: 2.1, depth: 0.7 }, 'unknown') }];
  cursor = 0;
  calls: { method: string; path: string; query: Record<string, string>; body?: any }[] = [];
  failNextAnalysisWith: number | null = null;
  failNextResultPreview = false;
  paidCalls = 0;
  nextIsolationPreviewGate: Promise<void> | null = null;
  cursorPuts: number[] = [];

  revisionView(r: Rev) {
    return { ...r, job_id: `job-${r.id}`, model_url: modelUrl(r.model_name), stl_url: modelUrl(r.model_name.replace(/\.glb$/, '.stl')), available: true, created_at: 1760000000 + r.seq };
  }
  project() {
    return { id: 'p1', name: 'Bottle', label: 'bottle', updated_at: 1760000000, cursor_index: this.cursor, revision_count: this.revisions.length, has_source_image: true, revisions: this.revisions.map((r) => this.revisionView(r)) };
  }
  current() { return this.revisions.find((r) => r.id === this.currentIdForModel) || this.revisions[this.cursor]; }
  currentIdForModel = '';

  analysis(name: string) {
    const cleaned = /cleaned|oriented|edited|calibrated|repaired|region/.test(name);
    const rev = this.revisions.find((r) => r.model_name === name)!;
    const dims = rev.validation.dimensions_mm || rev.validation.dimensions_model_units;
    const components = cleaned
      ? [{ id: 'c_body000001', category: 'main_body', reasons: ['Largest connected part.'], faces: 180, vertices: 90, area_share: 1, separation: null }]
      : [
        { id: 'c_body000001', category: 'main_body', reasons: ['Largest connected part.'], faces: 180, vertices: 90, area_share: 0.97, separation: null },
        { id: 'c_debris0001', category: 'probable_floating_debris', reasons: ['Detached from the main body (gap 0.85 of the model size).', 'Tiny surface share (1.5%).'], faces: 10, vertices: 5, area_share: 0.015, separation: 0.85 },
        { id: 'c_debris0002', category: 'probable_floating_debris', reasons: ['Detached from the main body.'], faces: 10, vertices: 5, area_share: 0.015, separation: 0.6 },
      ];
    const upright = /oriented|edited|calibrated|repaired|region/.test(name);
    return {
      ok: true, revision_id: rev.id, revision_seq: rev.seq,
      summary: { component_count: components.length, vertices: 100, faces: 200, scale_status: rev.scale_status, integrity: { watertight: true, boundary_edges: 0, nonmanifold_edges: 0, degenerate_faces: 0 }, dimensions_mm: null, labelled_extents: { width: dims.width, height: dims.height, depth: dims.depth }, labelled_dimensions_mm: rev.scale_status === 'calibrated' ? { width: dims.width, height: dims.height, depth: dims.depth } : null, axis_frame: { convention: 'y_up', up_axis: 'y', width_axis: 'x', depth_axis: 'z', height_axis: 'y' } },
      components, components_truncated: 0,
      recommendations: cleaned ? [] : [{ action: 'remove_components', kind: 'probable_floating_debris', component_ids: ['c_debris0001', 'c_debris0002'], count: 2, reason: 'Small pieces that are detached from the main body. Nothing is removed until you confirm.' }],
      recommended_remove_ids: cleaned ? [] : ['c_debris0001', 'c_debris0002'],
      orientation: upright ? { status: 'upright', suggested_up: '+y', current_up: '+y', reason: 'A flat base faces down.', requires_confirmation: true } : { status: 'rotation_suggested', suggested_up: '+x', current_up: '+y', reason: 'The largest flat base is on the +X side, which suggests the object is lying on its side. Confirm before applying.', requires_confirmation: true },
      up_axis_confirmed: 'y', axis_frame: { convention: 'y_up', up_axis: 'y', width_axis: 'x', depth_axis: 'z', height_axis: 'y' }, processing_ms: 12,
    };
  }
  qualityReport(name: string) {
    const a = this.analysis(name);
    return { ok: true, revision_id: a.revision_id, revision_seq: a.revision_seq, reconstruction_confidence: 'not_measured', next_actions: a.recommended_remove_ids.length ? ['Review 2 probable floating piece(s) and remove them if they are not part of your object.'] : ['No issues were detected by the automated checks.'], geometry: {}, physical_scale: {}, printability: {}, orientation: {}, additional_photos: { improves_current_provider: false } };
  }
  plan(name: string, removeIds: string[]) {
    const rev = this.revisions.find((r) => r.model_name === name)!;
    const before = rev.validation.dimensions_mm || rev.validation.dimensions_model_units;
    const after = { width: 0.7, height: 2.1, depth: 0.7 };
    const unit = rev.scale_status === 'calibrated' ? 'mm' : 'model units';
    return { ok: true, revision_id: rev.id, action: 'remove', removed_component_ids: removeIds, removed_faces: 10 * removeIds.length, removed_face_share: 0.015 * removeIds.length, kept_faces: 200 - 10 * removeIds.length, requires_large_removal_confirmation: removeIds.includes('c_body000001'), dimension_change: { unit, before: { width: before.width, height: before.height, depth: before.depth }, after, relative_change: { width: -0.68, height: 0, depth: 0 }, changed: true, warning: `Removing these parts changes the measured overall size: width ${before.width} → 0.7 ${unit}.` }, scale_status: rev.scale_status, axis_frame: { convention: 'y_up' }, original_recoverable: true };
  }
  addRevision(kind: string, providerKind: string, name: string, dims: Dims, scale: 'unknown' | 'calibrated', summary: string, extra: Partial<Rev> = {}) {
    const seq = this.revisions.length;
    const rev: Rev = { id: `r${seq}`, seq, kind, provider_kind: providerKind, change_kind: 'geometry', scale_status: scale, model_name: name, validation: validation(dims, scale, extra.validation || {}), summary, calibration: extra.calibration };
    this.revisions.push(rev); this.cursor = seq;
    return rev;
  }
  jobResult(rev: Rev, extra: Record<string, unknown> = {}) {
    return { job_id: `job-${rev.id}`, status: 'done', progress: 100, provider: 'deterministic-mesh-editor', provider_kind: rev.provider_kind, project_id: 'p1', result: { ok: true, job_id: `job-${rev.id}`, engine: 'deterministic-mesh-editor', provider_kind: rev.provider_kind, status: 'done', label: 'bottle', detected_family: 'bottle', model_name: rev.model_name, model_url: modelUrl(rev.model_name), download_url: modelUrl(rev.model_name), stl_download_url: modelUrl(rev.model_name.replace(/\.glb$/, '.stl')), created_at: 1760000000, notes: rev.summary || '', change_kind: 'geometry', edit_summary: rev.summary, operations: [], validation: rev.validation, scale_status: rev.scale_status, calibration: rev.calibration, axis_convention: 'y_up', up_axis: 'y', project_id: 'p1', revision_id: rev.id, revision_seq: rev.seq, ...extra } };
  }

  repairReport(threshold: number, sample: number | null) {
    const adjusted = (sample === null ? [0, 1, 2, 3] : [sample]).map(sample_index => ({ sample_index, before_mm: 2, after_mm: threshold }));
    return { threshold_mm: threshold, valid_samples: 120, attempted: adjusted.length, total_below_before: 10, total_below_after: 10 - adjusted.length, minimum_before_mm: 2, minimum_after_mm: 2, adjusted, skipped: [], unattempted: 10 - adjusted.length, maximum_movement_mm: .4, moved_vertices: 8, contact_pairs_checked: 20, watertight: true, bounds_preserved: true, limitation: 'Sampled checks only; printability is not verified.' };
  }

  regionReport(spec: any) {
    return {operation:spec.operation,radius_mm:spec.radius_mm,amount_mm:spec.amount_mm,minimum_mm:spec.minimum_mm,moved_vertices:14,maximum_movement_mm:.1,bounds_preserved:true,bounds_before_mm:[40,120,40],bounds_after_mm:[40,120,40],selected_before_mm:3,selected_after_mm:3.1,sampled_before_mm:2,sampled_after_mm:2,valid_samples:120,contact_pairs_checked:20,roughness_before_mm:null,roughness_after_mm:null,watertight:true,limitation:'Sampled checks only.'};
  }
  async handle(route: Route) {
    const request = route.request();
    const url = new URL(request.url());
    const query = Object.fromEntries(url.searchParams.entries());
    const method = request.method();
    let body: any;
    const contentType = request.headers()['content-type'] || '';
    if (method !== 'GET' && contentType.includes('application/json')) { try { body = JSON.parse(request.postData() || '{}'); } catch { body = {}; } }
    this.calls.push({ method, path: url.pathname, query, body });
    const json = (payload: unknown, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(payload) });
    const p = url.pathname;
    if (p === '/v1/auth/me') return json({ ok: true, user, session_expires_at: Date.now() / 1000 + 3600 });
    if (p === '/v1/projects' && method === 'GET') return json({ ok: true, projects: [{ ...this.project(), revisions: undefined }] });
    if (p === '/v1/projects/p1' && method === 'GET') return json({ ok: true, project: this.project() });
    if (p === '/v1/projects/p1/cursor' && method === 'PUT') { this.cursor = body.index; this.cursorPuts.push(body.index); return json({ ok: true, project: { ...this.project(), revisions: undefined } }); }
    if (p === '/v1/geometry/generate-from-image') { this.paidCalls += 1; return json({ detail: 'paid endpoint must not be hit by these flows' }, 500); }
    if (p === '/v1/geometry/photo-check') return json({ quality: { kind: 'image_heuristic', disclaimer: 'These are simple photo checks.', findings: [{ code: 'multiple_objects', level: 'warn', message: 'More than one object is in the frame.', action: 'Crop to the one you want.' }], ready: false }, isolation: { status: 'uncertain', reasons: ['2 separate objects were found. Confirm which one to reconstruct.'], objects: 2, coverage: 0.2, bbox: [0.3, 0.25, 0.7, 0.85], preview_png_base64: PNG_1X1.toString('base64') }, provider: { max_source_images: 1, multi_view_inference: false, background: 'neutral_gray' }, processing_ms: 5 });
    if (p === '/v1/geometry/isolation-preview') {
      const data = request.postData() || '';
      const crop = data.match(/name="crop_box"\r?\n\r?\n([^\r\n]+)/)?.[1] || null;
      const mask = /name="mask_background"\r?\n\r?\n(true)/.test(data);
      const gate = this.nextIsolationPreviewGate;
      this.nextIsolationPreviewGate = null;
      if (gate) await gate;
      const result = json({ ok: true, isolation: { mode: 'confirmed', segmentation_status: 'uncertain', crop_segmentation_status: 'ok', reasons: [], crop_box: crop ? crop.split(',').map(Number) : null, mask_applied: mask, output_dimensions: [256, 300], original_preserved: true }, preview_png_base64: PNG_1X1.toString('base64'), submission_bytes: 12000, original_preserved: true, note: 'This previews the isolated photo before normal resizing.', processing_ms: 7 });
      // On web the delayed preview must finish; the app discards its stale result.
      return result;
    }
    const model = p.match(/^\/v1\/projects\/p1\/models\/([^/]+)(?:\/(.*))?$/);
    if (model) {
      const [, name, sub] = model;
      if (!sub) return route.fulfill({ status: 200, contentType: name.endsWith('.stl') ? 'model/stl' : 'model/gltf-binary', body: `glTF-${name}` });
      if (sub === 'analysis') {
        if (this.failNextAnalysisWith) { const status = this.failNextAnalysisWith; this.failNextAnalysisWith = null; return json({ detail: { code: 'busy', message: 'The server is processing another geometry task.' } }, status); }
        return json(this.analysis(name));
      }
      if (sub === 'quality-report') return json(this.qualityReport(name));
      if (sub === 'sampled-thickness') {
        const revision = this.revisions.find((r) => r.model_name === name);
        if (!revision || revision.id !== query.revision_id) return json({ detail: { code: 'revision_stale', message: 'Revision changed.' } }, 409);
        return json({ revision_id: revision.id, revision_seq: revision.seq, status: 'sampled', reason: null, sample_count: 128, accepted_count: 120, minimum_sampled_mm: 2, p10_sampled_mm: 4, median_sampled_mm: 4, samples_mm: [...Array(10).fill(2), ...Array(110).fill(4)], limitation: 'Sampled estimate; not a printability guarantee.' });
      }
      if (sub === 'sampled-thickness-preview.glb') {
        const revision = this.revisions.find((r) => r.model_name === name);
        if (!revision || revision.id !== query.revision_id) return json({ detail: { code: 'revision_stale', message: 'Revision changed.' } }, 409);
        return route.fulfill({ status: 200, contentType: 'model/gltf-binary', body: 'glTF-thin-samples' });
      }
      if (sub === 'region-preview') {
        const revision = this.revisions[this.cursor];
        if (revision.id !== body.revision_id || revision.model_name !== name) return json({detail:'Revision changed.'},409);
        return json({status:'preview',revision_id:revision.id,spec:body.spec,preview_id:'b'.repeat(64),report:this.regionReport(body.spec),preview_glb_base64:Buffer.from('glTF-region-preview').toString('base64')});
      }
      if (sub === 'repair-preview') {
        const revision = this.revisions[this.cursor];
        if (revision.id !== query.revision_id || revision.model_name !== name) return json({ detail: { code: 'revision_stale', message: 'Revision changed.' } }, 409);
        const sample = query.sample_index == null ? null : Number(query.sample_index);
        return json({ status: 'preview', revision_id: revision.id, preview_id: 'a'.repeat(64), sample_index: sample, report: this.repairReport(Number(query.threshold_mm), sample), preview_glb_base64: Buffer.from('glTF-repair-preview').toString('base64') });
      }
      if (sub === 'sample-inspection') {
        const revision = this.revisions.find((r) => r.model_name === name);
        if (!revision || revision.id !== query.revision_id) return json({ detail: { code: 'revision_stale', message: 'Revision changed.' } }, 409);
        const index = Number(query.sample_index);
        const mode = query.mode;
        const candidate = !['smooth', 'thicken'].includes(mode) || index === 0;
        return json({ revision_id: revision.id, sample_index: index, sample_mm: index < 10 ? 2 : 4, mode,
          status: candidate ? 'preview' : 'not_available', reason: candidate ? null : 'Sharp edge protected.',
          preview_glb_base64: candidate ? Buffer.from('glTF-local-' + mode).toString('base64') : null,
          radius_mm: 5, moved_vertices: 8, max_displacement_mm: mode === 'thicken' ? .4 : .1, roughness_before_mm: .08, roughness_after_mm: .06,
          ...(mode === 'thicken' ? {target_mm: Number(query.target_mm), chord_before_mm: 2, chord_after_mm: 2.3, target_met: false} : {}),
          limitation: 'Experimental preview only. No saved model is changed.' });
      }
      if (sub === 'components/preview.glb') {
        if (query.mode === 'result') {
          if (this.failNextResultPreview) { this.failNextResultPreview = false; return json({ detail: 'Preview intentionally failed.' }, 500); }
        }
        return route.fulfill({ status: 200, contentType: 'model/gltf-binary', body: `glTF-preview-${query.mode || 'overlay'}-${query.highlight || ''}-${query.remove || query.keep || ''}` });
      }
      if (sub === 'components/plan') {
        const keep = (query.keep || '').split(',').filter(Boolean);
        const remove = keep.length ? this.analysis(name).components.map((c) => c.id).filter((id) => !keep.includes(id)) : query.recommended === 'true' ? ['c_debris0001', 'c_debris0002'] : (query.remove || '').split(',').filter(Boolean);
        return json({ ...this.plan(name, remove), action: keep.length ? 'keep' : 'remove' });
      }
    }
    if (p === '/v1/geometry/cleanup' && method === 'POST') {
      if (!body.confirm) return json({ detail: { code: 'confirmation_required', message: 'Confirm the cleanup before it is applied.' } }, 422);
      const base = this.revisions.find((r) => r.id === body.base_revision_id);
      if (!base) return json({ detail: { code: 'revision_stale', message: 'This model changed since you loaded it.' } }, 409);
      const ids: string[] = body.recommended ? ['c_debris0001', 'c_debris0002'] : body.component_ids;
      const warning = 'Removing these parts changes the measured overall size: width 2.24 → 0.7 model units.';
      const rev = this.addRevision('edit', 'deterministic_edit', 'bottle-cleaned.glb', { width: 0.7, height: 2.1, depth: 0.7 }, 'unknown', `Removed ${ids.length} part(s) (${ids.length * 10} faces). Original mesh, textures and scale kept; previous revision is available via Undo. ${warning}`, { validation: { warnings: [warning], dimension_change: { changed: true, warning } } });
      return json(this.jobResult(rev), 202);
    }
    if (p === '/v1/geometry/orient' && method === 'POST') {
      if (!body.confirm) return json({ detail: { code: 'confirmation_required', message: 'Confirm first.' } }, 422);
      const rev = this.addRevision('edit', 'deterministic_edit', 'bottle-oriented.glb', { width: 0.7, height: 2.1, depth: 0.7 }, 'unknown', `Orientation updated: rotated so ${body.source_up} faces up, centred, placed on ground. Dimensions unchanged.`);
      return json(this.jobResult(rev), 202);
    }
    if (p === '/v1/geometry/calibrate' && method === 'POST') {
      const value = Number((body.measurement.match(/(\d+(?:\.\d+)?)/) || [])[1] || 100);
      const rev = this.addRevision('calibration', 'calibration', 'bottle-calibrated.glb', { width: Math.round(value / 3 * 100) / 100, height: value, depth: Math.round(value / 3 * 100) / 100 }, 'calibrated', `Calibrated height to ${value} mm.`, { calibration: { axis: 'height', value_mm: value, source_measurement: body.measurement } });
      return json(this.jobResult(rev), 202);
    }
    if (p === '/v1/geometry/region-edit' && method === 'POST') {
      const source = this.revisions[this.cursor];
      if (!body.confirm || body.preview_id !== 'b'.repeat(64) || body.base_revision_id !== source.id || this.cursor !== this.revisions.length - 1) return json({detail:'Preview invalid.'},409);
      const rev = this.addRevision('edit','deterministic_edit','bottle-region.glb',source.validation.dimensions_mm,'calibrated','Local edit; original kept.',{calibration:source.calibration,validation:{region_report:this.regionReport(body.spec)}});
      return json(this.jobResult(rev),202);
    }
    if (p === '/v1/geometry/repair' && method === 'POST') {
      const source = this.revisions[this.cursor];
      if (!body.confirm || body.preview_id !== 'a'.repeat(64) || body.base_revision_id !== source.id || this.cursor !== this.revisions.length - 1) return json({ detail: { code: 'revision_stale', message: 'Preview invalid.' } }, 409);
      const rev = this.addRevision('edit', 'deterministic_edit', 'bottle-repaired.glb', source.validation.dimensions_mm, 'calibrated', 'Validated repair; original kept.', { calibration: source.calibration, validation: { repair_report: this.repairReport(body.threshold_mm, body.sample_index ?? null) } });
      return json(this.jobResult(rev), 202);
    }
    if (p === '/v1/geometry/edit' && method === 'POST') {
      const prompt: string = body.prompt.toLowerCase();
      if (/\btaller\b/.test(prompt) && !/\d/.test(prompt)) return json({ job_id: 'job-err', status: 'error', progress: 100, provider: 'deterministic-mesh-editor', provider_kind: 'deterministic_edit', error: 'How much should I change the height? Enter a percentage or an exact dimension in mm.', project_id: 'p1' }, 202);
      const source = this.revisions.find((r) => modelUrl(r.model_name) === body.model_url.split('?')[0]) || this.revisions[this.cursor];
      const dims = { ...(source.validation.dimensions_mm || source.validation.dimensions_model_units) } as Dims;
      const m = prompt.match(/(\d+(?:\.\d+)?)\s*mm\s*(wide|tall|deep)/);
      if (m) dims[({ wide: 'width', tall: 'height', deep: 'depth' } as const)[m[2] as 'wide' | 'tall' | 'deep']] = Number(m[1]);
      const rev = this.addRevision('edit', 'deterministic_edit', `bottle-edited-${this.revisions.length}.glb`, dims, source.scale_status, `Set ${m ? m[2] : 'size'} per instruction.`, { calibration: source.calibration });
      return json(this.jobResult(rev), 202);
    }
    return json({ error: `unmocked path ${method} ${p}` }, 404);
  }
}

async function installMocks(context: BrowserContext, backend: MockBackend) {
  // Fake model-viewer lifecycle only: the backend regression validates real GLB content, while this suite verifies UI gating.
  await context.route('https://unpkg.com/**', (route) => route.fulfill({ status: 200, contentType: 'application/javascript', body: `
    class MockViewer extends HTMLElement {
      static get observedAttributes() { return ['src']; }
      loaded = false;
      version = 0;
      positionAndNormalFromPoint() { return {position:{x:.01,y:.02,z:.03},normal:{x:1,y:0,z:0}}; }
      attributeChangedCallback(name, oldValue, source) {
        const version = ++this.version;
        this.loaded = false;
        if (!source) return;
        setTimeout(async () => {
          if (this.version !== version || !this.isConnected) return;
          let result = false;
          try { result = (await (await fetch(source)).text()).startsWith('glTF-preview-result-'); } catch {}
          if (this.version !== version || !this.isConnected) return;
          if (result && window.__failNextResultViewer) {
            window.__failNextResultViewer = false;
            this.dispatchEvent(new Event('error')); return;
          }
          this.loaded = true;
          this.dispatchEvent(new Event('load'));
        }, window.__viewerDelayMs || 30);
      }
    }
    if (!customElements.get('model-viewer')) customElements.define('model-viewer', MockViewer);
  ` }));
  await context.route(`${API_BASE}/**`, (route) => backend.handle(route));
  await context.addInitScript(() => {
    if (!window.sessionStorage.getItem('dragonfly.session-token')) window.sessionStorage.setItem('dragonfly.session-token', 'tok_phase3');
    (window as any).__downloads = [];
    const click = HTMLAnchorElement.prototype.click;
    HTMLAnchorElement.prototype.click = function () { if (this.download) { (window as any).__downloads.push({ name: this.download, href: this.href }); return; } return click.call(this); };
  });
}

const viewerSrc = (page: Page) => page.evaluate(() => document.querySelector('model-viewer')?.getAttribute('src') || null);
const byId = (page: Page, id: string) => page.getByTestId(id);
async function loadedViewerSrc(page: Page, previous: string | null = null): Promise<string> {
  const handle = await page.waitForFunction((prev) => {
    const viewer = document.querySelector('model-viewer') as any;
    const src = viewer?.getAttribute('src');
    return viewer?.loaded && src?.startsWith('blob:') && src !== prev ? src : false;
  }, previous, { timeout: 15000 });
  const src = await handle.jsonValue();
  assert(typeof src === 'string', 'expected a loaded model viewer URL');
  return src;
}
// A viewer loader may still start a local read after its old element is removed.
// Model the late read deterministically instead of relying on a WebKit timing race.
async function assertRetiredModelReadable(page: Page, source: string | null, prefix: string) {
  assert(source?.startsWith('blob:'), 'expected a local viewer object URL');
  const bytes = await page.evaluate(async (url) => {
    try {
      const res = await fetch(url!);
      return res.ok ? await res.text() : '';
    } catch { return ''; }
  }, source);
  assert(bytes.startsWith(prefix), 'retired viewer URL must remain readable briefly for pending model reads');
}

async function waitForCall(backend: MockBackend, predicate: (c: MockBackend['calls'][number]) => boolean, label: string, timeout = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const hit = backend.calls.find(predicate);
    if (hit) return hit;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`expected backend call: ${label}`);
}
async function noHorizontalOverflow(page: Page, label: string) {
  const { scrollWidth, innerWidth } = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, innerWidth: window.innerWidth }));
  assert(scrollWidth <= innerWidth + 1, `${label}: page must not overflow horizontally on a phone (scrollWidth ${scrollWidth} > ${innerWidth})`);
}

async function run() {
  buildExport(DIST, API_BASE);
  ensureWebkit();
  const { port, child } = await startServeWeb('dist-e2e');
  const base = `http://127.0.0.1:${port}`;
  const browser = await webkit.launch();
  const context = await browser.newContext({ ...devices['iPhone 13'], userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/126.0.6478.54 Mobile/15E148 Safari/604.1' });
  const backend = new MockBackend();
  await installMocks(context, backend);
  const results: string[] = [];
  const pass = (m: string) => { results.push(m); console.log(`PASS ${m}`); };
  try {
    const page = await context.newPage();
    const pageErrors: string[] = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));

    // 1. Account refresh + auth persistence + saved project recovery through serve-web
    await page.goto(`${base}/account`, { waitUntil: 'networkidle' });
    await waitForText(page, 'Signed in as'); await waitForText(page, 'Bottle');
    await page.reload({ waitUntil: 'networkidle' });
    await waitForText(page, 'Signed in as'); await waitForText(page, 'Bottle');
    assert(await page.evaluate(() => window.sessionStorage.getItem('dragonfly.session-token')) === 'tok_phase3', 'session token must survive refresh');
    await noHorizontalOverflow(page, '/account');
    pass('account refresh keeps session and project list (serve-web, iPhone WebKit)');

    await page.getByText('Open', { exact: true }).click();
    await page.waitForURL('**/snap/viewer', { timeout: 20000 });
    await waitForText(page, '3D Preview');
    await page.waitForFunction(() => document.querySelector('model-viewer')?.getAttribute('src')?.startsWith('blob:'), undefined, { timeout: 20000 });
    let state = await persistedState(page);
    assert(state.projectId === 'p1' && state.modelHistory.length === 1, 'saved project must load into the viewer');
    pass('saved project recovered and model loaded into the viewer');

    // 2. Viewer refresh
    await page.reload({ waitUntil: 'networkidle' });
    await waitForText(page, '3D Preview');
    await page.waitForFunction(() => document.querySelector('model-viewer')?.getAttribute('src')?.startsWith('blob:'), undefined, { timeout: 20000 });
    state = await persistedState(page);
    assert(new URL(page.url()).pathname === '/snap/viewer' && state.projectId === 'p1', 'viewer refresh must keep route and project');
    const baseSrc = await loadedViewerSrc(page);
    await noHorizontalOverflow(page, '/snap/viewer');
    pass('viewer refresh keeps route, session and model');

    // 3. Error recovery: first analysis is 429 busy, automatic retry succeeds
    backend.failNextAnalysisWith = 429;
    await byId(page, 'geometry-toggle').click();
    await byId(page, 'geometry-retry-notice').waitFor({ timeout: 15000 });
    assert((await byId(page, 'geometry-retry-notice').innerText()).includes('busy'), 'busy retry must be explained');
    await byId(page, 'geometry-summary').waitFor({ timeout: 15000 });
    assert(backend.calls.filter((c) => c.path.endsWith('/analysis')).length >= 2, 'analysis must retry automatically');
    assert((await byId(page, 'geometry-summary').innerText()).includes('3 connected part(s)'), 'analysis summary after retry');
    assert((await byId(page, 'geometry-dimensions').innerText()).includes('W 2.24 × D 0.7 × H 2.1'), 'labelled W×D×H dimensions shown');
    assert((await byId(page, 'geometry-axis-frame').innerText()).includes('Y-up'), 'axis frame shown');
    await byId(page, 'precision-thickness-card').waitFor({ timeout: 10000 });
    assert(!(await byId(page, 'precision-thickness-measure').isVisible()), 'uncalibrated mesh must not offer thickness measurement');
    pass('geometry analysis: 429 busy -> automatic retry -> results with labelled dimensions');

    // 4. Component highlighting in the real viewer (flagged = orange overlay, selection = yellow)
    await page.waitForFunction((prev) => { const s = document.querySelector('model-viewer')?.getAttribute('src'); return s && s.startsWith('blob:') && s !== prev; }, baseSrc, { timeout: 15000 });
    await waitForCall(backend, (c) => c.path.endsWith('components/preview.glb') && c.query.flagged === 'true', 'flagged overlay preview');
    const flaggedSrc = await loadedViewerSrc(page, baseSrc);
    if (!(await byId(page, 'geometry-part-c_debris0001').isVisible())) await byId(page, 'geometry-parts-toggle').click();
    await byId(page, 'geometry-part-c_debris0001').click();
    await waitForCall(backend, (c) => c.path.endsWith('components/preview.glb') && c.query.highlight === 'c_debris0001', 'highlight preview for selected part');
    await page.waitForFunction((prev) => { const s = document.querySelector('model-viewer')?.getAttribute('src'); return s && s.startsWith('blob:') && s !== prev; }, flaggedSrc, { timeout: 15000 });
    assert((await byId(page, 'geometry-part-c_debris0001').innerText()).includes('☑'), 'part row reflects selection');
    await assertRetiredModelReadable(page, flaggedSrc, 'glTF-preview-overlay-');
    pass('selected component is highlighted in the 3D viewer (overlay GLB swapped in)');

    // 5a. An HTTP failure must block confirmation. Retrying must also wait for the viewer load event.
    backend.failNextResultPreview = true;
    await byId(page, 'geometry-remove-selected').click();
    await byId(page, 'geometry-result-preview-error').waitFor({ timeout: 15000 });
    assert(await byId(page, 'geometry-confirm').isDisabled(), 'failed HTTP preview cannot be confirmed');
    await page.evaluate(() => { (window as any).__failNextResultViewer = true; });
    await byId(page, 'geometry-retry-preview').click();
    await byId(page, 'geometry-result-preview-error').waitFor({ timeout: 15000 });
    assert(await byId(page, 'geometry-confirm').isDisabled(), 'failed viewer preview cannot be confirmed');
    await page.evaluate(() => { (window as any).__viewerDelayMs = 1500; });
    await byId(page, 'geometry-retry-preview').click();
    await byId(page, 'geometry-preview-status').waitFor({ timeout: 15000 });
    assert(await byId(page, 'geometry-confirm').isDisabled(), 'confirmation disabled during result rendering');
    await page.waitForFunction(() => document.querySelector('[data-testid="geometry-preview-status"]')?.textContent?.includes('viewer shows the result'), undefined, { timeout: 15000 });
    await byId(page, 'geometry-part-c_debris0002').click();
    await byId(page, 'geometry-confirm').waitFor({ state: 'hidden', timeout: 5000 });
    assert(!backend.calls.some((c) => c.path === '/v1/geometry/cleanup'), 'failed and invalidated previews cause no edits');
    await byId(page, 'geometry-part-c_debris0002').click();
    await page.evaluate(() => { (window as any).__viewerDelayMs = 30; });
    await page.evaluate(() => { (window as any).__viewerDelayMs = 1200; });
    await byId(page, 'geometry-remove-selected').click();
    await byId(page, 'geometry-pending').waitFor({ timeout: 15000 });
    assert(await byId(page, 'geometry-confirm').isDisabled(), 'in-flight result cannot be approved');
    await byId(page, 'geometry-clear-selection').click();
    await byId(page, 'geometry-confirm').waitFor({ state: 'hidden', timeout: 5000 });
    await page.waitForTimeout(1500);
    assert(!(await byId(page, 'geometry-confirm').isVisible()), 'late preview cannot re-enable confirmation after cancellation');
    await page.evaluate(() => { (window as any).__viewerDelayMs = 30; });
    await byId(page, 'geometry-part-c_debris0001').click();
    pass('failed HTTP/viewer previews and changed or cancelled selections cannot be confirmed');

    // 5b. Removal preview -> dimension warning -> confirm -> undo
    await byId(page, 'geometry-remove-selected').click();
    await byId(page, 'geometry-pending').waitFor({ timeout: 15000 });
    await page.waitForFunction(() => document.querySelector('[data-testid="geometry-preview-status"]')?.textContent?.includes('viewer shows the result'), undefined, { timeout: 15000 });
    await waitForCall(backend, (c) => c.path.endsWith('components/plan') && c.query.remove === 'c_debris0001', 'cleanup plan');
    await waitForCall(backend, (c) => c.path.endsWith('components/preview.glb') && c.query.mode === 'result' && c.query.remove === 'c_debris0001', 'result preview');
    const pendingText = await byId(page, 'geometry-pending').innerText();
    assert(pendingText.includes('Size before') && pendingText.includes('Size after') && pendingText.includes('can be restored'), 'pending card shows before/after and recoverability');
    assert((await byId(page, 'geometry-dimension-warning').innerText()).includes('changes the measured overall size'), 'dimension change warning before confirm');
    await byId(page, 'geometry-pending-view').click();
    await page.waitForFunction(() => document.body.innerText.includes('Show result preview'), undefined, { timeout: 5000 });
    assert(await byId(page, 'geometry-confirm').isDisabled(), 'showing the original blocks approval');
    await byId(page, 'geometry-pending-view').click();
    await page.waitForFunction(() => document.querySelector('[data-testid="geometry-preview-status"]')?.textContent?.includes('viewer shows the result'), undefined, { timeout: 15000 });
    await byId(page, 'geometry-confirm').click();
    const cleanup = await waitForCall(backend, (c) => c.path === '/v1/geometry/cleanup', 'cleanup POST');
    assert(cleanup.body.confirm === true && cleanup.body.base_revision_id === 'r0' && cleanup.body.component_ids[0] === 'c_debris0001' && cleanup.body.action === 'remove', `cleanup payload ${JSON.stringify(cleanup.body)}`);
    await byId(page, 'geometry-message').waitFor({ timeout: 15000 });
    assert((await byId(page, 'geometry-message').innerText()).includes('previous revision is kept'), 'post-cleanup message says original is recoverable');
    await page.waitForFunction(() => document.querySelector('[data-testid="geometry-summary"]')?.textContent?.includes('1 connected part'), undefined, { timeout: 15000 });
    state = await persistedState(page);
    assert(state.modelHistory.length === 2 && state.modelHistoryIndex === 1, 'cleanup appended an immutable revision');
    assert(state.modelHistory[1].validation.warnings[0].includes('changes the measured overall size'), 'dimension warning stored with the revision');
    await byId(page, 'geometry-undo').click();
    await page.waitForFunction(() => { const raw = window.localStorage.getItem('dragonfly-alpha-result'); return raw && JSON.parse(raw).state.modelHistoryIndex === 0; }, undefined, { timeout: 10000 });
    await waitForCall(backend, (c) => c.path === '/v1/projects/p1/cursor' && c.body?.index === 0, 'cursor PUT 0 after undo');
    await page.waitForFunction(() => document.querySelector('[data-testid="geometry-summary"]')?.textContent?.includes('3 connected part'), undefined, { timeout: 15000 });
    pass('removal preview, dimension-change warning, confirm, and undo back to the original');
    await byId(page, 'geometry-part-c_debris0001').click();
    await byId(page, 'geometry-remove-selected').click();
    await page.waitForFunction(() => document.querySelector('[data-testid="geometry-preview-status"]')?.textContent?.includes('viewer shows the result'), undefined, { timeout: 15000 });
    await byId(page, 'editor-redo').click();
    await byId(page, 'geometry-confirm').waitFor({ state: 'hidden', timeout: 10000 });
    assert(backend.calls.filter((c) => c.path === '/v1/geometry/cleanup').length === 1, 'revision change invalidates approval without another edit');
    await page.waitForFunction(() => { const raw = window.localStorage.getItem('dragonfly-alpha-result'); return raw && JSON.parse(raw).state.modelHistoryIndex === 1; }, undefined, { timeout: 10000 });
    pass('redo restores the cleaned revision');

    // 6. Orientation followed by calibration and editing; undo/redo/reset
    await page.waitForFunction(() => document.querySelector('[data-testid="geometry-summary"]')?.textContent?.includes('1 connected part'), undefined, { timeout: 15000 });
    await byId(page, 'geometry-orient').click();
    await byId(page, 'geometry-pending').waitFor({ timeout: 10000 });
    await byId(page, 'geometry-confirm').click();
    const orient = await waitForCall(backend, (c) => c.path === '/v1/geometry/orient', 'orient POST');
    assert(orient.body.confirm === true && orient.body.source_up === '+x' && orient.body.base_revision_id === 'r1', `orient payload ${JSON.stringify(orient.body)}`);
    await page.waitForFunction(() => { const raw = window.localStorage.getItem('dragonfly-alpha-result'); return raw && JSON.parse(raw).state.modelHistoryIndex === 2; }, undefined, { timeout: 15000 });
    await byId(page, 'editor-measurement').fill('This bottle is 100 mm tall');
    await byId(page, 'editor-calibrate').click();
    await waitForCall(backend, (c) => c.path === '/v1/geometry/calibrate', 'calibrate POST');
    await page.waitForFunction(() => document.querySelector('[data-testid="editor-dimensions"]')?.textContent?.includes('H 100 mm'), undefined, { timeout: 15000 });
    assert((await byId(page, 'editor-axes').innerText()).includes('up direction (Y)'), 'editor explains the axis convention');
    await byId(page, 'precision-thickness-measure').waitFor({ timeout: 15000 });
    assert(!backend.calls.some((c) => c.path.endsWith('/sampled-thickness')), 'thickness measurement must be on demand');
    const beforeThickness = await persistedState(page);
    await byId(page, 'precision-thickness-measure').click();
    const thicknessCall = await waitForCall(backend, (c) => c.path.endsWith('/sampled-thickness'), 'thickness GET');
    assert(thicknessCall.method === 'GET' && thicknessCall.query.revision_id === 'r3', 'measurement is read-only and revision scoped');
    await byId(page, 'precision-thickness-result').waitFor({ timeout: 15000 });
    const thicknessText = await byId(page, 'precision-thickness-result').innerText();
    assert(thicknessText.includes('2.000 mm') && thicknessText.includes('120/128') && thicknessText.includes('not a printability guarantee'), 'sample count, units and limitation visible');
    assert((await byId(page, 'thin-sample-count').innerText()).includes('10/120'), 'default 3 mm reports actual sample count');
    await byId(page, 'thin-sample-threshold').fill('2');
    assert((await byId(page, 'thin-sample-count').innerText()).includes('0/120'), 'threshold equality is excluded');
    assert(!(await byId(page, 'thin-sample-preview').count()), 'no markers requested for zero hits');
    await byId(page, 'thin-sample-threshold').fill('3');
    const mainBeforeMarkers = await loadedViewerSrc(page);
    await byId(page, 'thin-sample-preview').click();
    const markerCall = await waitForCall(backend, (c) => c.path.endsWith('/sampled-thickness-preview.glb'), 'marker GET');
    assert(markerCall.method === 'GET' && markerCall.query.revision_id === 'r3' && markerCall.query.threshold_mm === '3', 'markers scoped to measured revision and selected threshold');
    await byId(page, 'thin-sample-viewer').waitFor({ timeout: 15000 });
    await page.waitForFunction(() => (document.querySelector('[data-testid="thin-sample-viewer"] model-viewer') as any)?.loaded === true, undefined, { timeout: 15000 });
    assert(await viewerSrc(page) === mainBeforeMarkers, 'diagnostic preview cannot replace main viewer');
    const markerSrc = await byId(page, 'thin-sample-viewer').locator('model-viewer').getAttribute('src');
    await byId(page, 'thin-sample-threshold').fill('5');
    await byId(page, 'thin-sample-viewer').waitFor({ state: 'hidden', timeout: 10000 });
    assert((await byId(page, 'thin-sample-count').innerText()).includes('120/120'), 'threshold change updates count and clears old markers');
    await assertRetiredModelReadable(page, markerSrc, 'glTF-thin-samples');
    assert(await viewerSrc(page) === mainBeforeMarkers, 'retired marker cannot replace main viewer');
    pass('threshold markers are read-only and independent of the main viewer');
    await byId(page, 'thin-sample-threshold').fill('3');
    assert((await byId(page, 'local-sample-selection').innerText()).includes('Sample 1 of 10'), 'sample list sorted and scoped to threshold');
    await byId(page, 'local-sample-trace').click();
    const traceCall = await waitForCall(backend, (c) => c.path.endsWith('/sample-inspection') && c.query.mode === 'trace', 'local trace GET');
    assert(traceCall.method === 'GET' && traceCall.query.revision_id === 'r3' && traceCall.query.sample_index === '0', 'trace scoped to accepted index and revision');
    await byId(page, 'local-inspection-viewer').waitFor({ timeout: 15000 });
    await page.waitForFunction(() => (document.querySelector('[data-testid="local-inspection-viewer"] model-viewer') as any)?.loaded === true);
    assert(await viewerSrc(page) === mainBeforeMarkers, 'trace cannot replace editable model');
    const traceSrc = await byId(page, 'local-inspection-viewer').locator('model-viewer').getAttribute('src');
    await byId(page, 'local-sample-detail').click();
    const detailCall = await waitForCall(backend, (c) => c.path.endsWith('/sample-inspection') && c.query.mode === 'trace_detail', 'isolated chord GET');
    assert(detailCall.method === 'GET' && detailCall.query.revision_id === 'r3' && detailCall.query.sample_index === '0', 'detail scoped to selected sample and revision');
    await waitForText(page, 'Enlarged isolated view');
    await page.waitForFunction(() => (document.querySelector('[data-testid="local-inspection-viewer"] model-viewer') as any)?.loaded === true);
    assert((await byId(page, 'local-chord-length').innerText()).includes('2.000 mm'), 'detail preserves selected sample length');
    assert(await viewerSrc(page) === mainBeforeMarkers, 'detail cannot replace editable model');
    const detailSrc = await byId(page, 'local-inspection-viewer').locator('model-viewer').getAttribute('src');
    await assertRetiredModelReadable(page, traceSrc, 'glTF-local-trace');
    await byId(page, 'local-sample-smooth').click();
    await waitForCall(backend, (c) => c.path.endsWith('/sample-inspection') && c.query.mode === 'smooth', 'smoothing GET');
    await waitForText(page, '8 moved vertices');
    await page.waitForFunction(() => (document.querySelector('[data-testid="local-inspection-viewer"] model-viewer') as any)?.loaded === true);
    await assertRetiredModelReadable(page, detailSrc, 'glTF-local-trace_detail');
    await byId(page, 'local-sample-thicken').click();
    const trialCall = await waitForCall(backend, (c) => c.path.endsWith('/sample-inspection') && c.query.mode === 'thicken', 'thickening GET');
    assert(trialCall.method === 'GET' && trialCall.query.revision_id === 'r3' && trialCall.query.sample_index === '0' && trialCall.query.target_mm === '3', 'trial is scoped to current sample and target');
    await waitForText(page, 'Partial improvement; target not reached.');
    assert((await byId(page, 'local-thickening-comparison').innerText()).includes('2.000 mm → 2.300 mm'), 'paired chord comparison');
    await byId(page, 'local-inspection-viewer').waitFor({ timeout: 15000 });
    assert(await viewerSrc(page) === mainBeforeMarkers, 'trial cannot replace editable model');
    pass('bounded thickness trial is read-only, revision scoped and reports partial improvement');
    await byId(page, 'local-sample-next').click();
    await byId(page, 'local-inspection-viewer').waitFor({ state: 'hidden' });
    assert((await byId(page, 'local-sample-selection').innerText()).includes('Sample 2 of 10'), 'next sample clears old diagnostic');
    await byId(page, 'local-sample-smooth').click();
    await waitForText(page, 'Sharp edge protected.');
    assert(!(await byId(page, 'local-inspection-viewer').count()), 'refused trial never displays candidate');
    await byId(page, 'thin-sample-threshold').fill('2');
    await byId(page, 'local-inspection-result').waitFor({ state: 'hidden' });
    assert(!(await byId(page, 'local-sample-trace').count()), 'zero hits clears inspection');
    assert(await viewerSrc(page) === mainBeforeMarkers, 'inspection never replaces saved model');
    pass('local chord and smoothing trials are revision scoped, read-only and clear on selection/threshold changes');
    const afterThickness = await persistedState(page);
    assert(afterThickness.modelHistory.length === beforeThickness.modelHistory.length && afterThickness.modelHistoryIndex === beforeThickness.modelHistoryIndex, 'measurement does not change history');
    pass('explicit thickness estimate is revision scoped and creates no edits');
    await byId(page, 'editor-prompt').fill('Make it 60 mm wide');
    await byId(page, 'editor-apply').click();
    const edit = await waitForCall(backend, (c) => c.path === '/v1/geometry/edit' && /60 mm wide/i.test(c.body?.prompt || ''), 'edit POST');
    assert(edit.body.model_url.includes('bottle-calibrated.glb') && edit.body.project_id === 'p1', 'edit targets the current calibrated revision');
    await page.waitForFunction(() => document.querySelector('[data-testid="editor-dimensions"]')?.textContent?.includes('W 60 ×'), undefined, { timeout: 15000 });
    assert((await byId(page, 'editor-dimensions').innerText()).includes('H 100 mm'), 'width edit must not change height');
    await byId(page, 'precision-thickness-result').waitFor({ state: 'hidden', timeout: 10000 });
    await page.waitForFunction((prev) => {
      const src = document.querySelector('model-viewer')?.getAttribute('src');
      return src?.startsWith('blob:') && src !== prev;
    }, mainBeforeMarkers, { timeout: 15000 });
    await assertRetiredModelReadable(page, mainBeforeMarkers, 'glTF-bottle-calibrated.glb');
    await byId(page, 'editor-undo').click();
    await page.waitForFunction(() => document.querySelector('[data-testid="editor-dimensions"]')?.textContent?.includes('W 33.33 ×'), undefined, { timeout: 10000 });
    await byId(page, 'editor-redo').click();
    await page.waitForFunction(() => document.querySelector('[data-testid="editor-dimensions"]')?.textContent?.includes('W 60 ×'), undefined, { timeout: 10000 });
    state = await persistedState(page);
    assert(state.modelHistory.length === 5 && state.modelHistoryIndex === 4, `history after orient+calibrate+edit: ${state.modelHistory.length}/${state.modelHistoryIndex}`);
    pass('orientation -> calibrate 100 mm tall -> set width 60 mm -> undo/redo with correct labelled dimensions');

    // 7. Error recovery in the editor: ambiguous instruction gets a clarification, history unchanged
    await byId(page, 'editor-prompt').fill('Make it taller');
    await byId(page, 'editor-apply').click();
    await page.waitForFunction(() => document.querySelector('[data-testid="editor-message"]')?.textContent?.includes('How much'), undefined, { timeout: 15000 });
    state = await persistedState(page);
    assert(state.modelHistory.length === 5 && state.modelHistoryIndex === 4, 'failed edit must not add a revision');
    pass('editor error recovery: clarification shown, history unchanged');

    // 8. GLB and STL downloads (private project artifacts fetched with auth, delivered as named downloads)
    await byId(page, 'viewer-download-glb').click();
    await page.waitForFunction(() => (window as any).__downloads.some((d: any) => d.name.endsWith('.glb')), undefined, { timeout: 15000 });
    await byId(page, 'editor-export-stl').click();
    await page.waitForFunction(() => (window as any).__downloads.some((d: any) => d.name.endsWith('.stl')), undefined, { timeout: 15000 });
    const downloads = await page.evaluate(() => (window as any).__downloads);
    assert(downloads.every((d: any) => d.href.startsWith('blob:')), 'downloads are served from fetched blobs');
    const stlFetch = backend.calls.find((c) => c.path.endsWith('.stl') && c.method === 'GET');
    assert(stlFetch, 'STL artifact must be fetched from the project artifact route');
    pass('GLB and STL downloads trigger named file downloads');

    // Phase 3.4: preview remains read-only; confirmation creates a separate revision.
    await byId(page, 'precision-thickness-measure').click();
    await byId(page, 'thin-sample-threshold').fill('3');
    await byId(page, 'repair-single').click();
    await byId(page, 'repair-preview-result').waitFor({ timeout: 15000 });
    const repairPreview = await waitForCall(backend, c => c.path.endsWith('/repair-preview'), 'selected repair preview');
    assert(repairPreview.query.revision_id === 'r4' && repairPreview.query.sample_index === '0', 'selected preview scoped to saved revision and chosen sample');
    assert((await persistedState(page)).modelHistory.length === 5, 'repair preview has no saved revision');
    await byId(page, 'thin-sample-threshold').fill('4');
    await byId(page, 'repair-preview-result').waitFor({ state: 'hidden' });
    assert(!backend.calls.some(c => c.path === '/v1/geometry/repair'), 'threshold change invalidates preview');
    await byId(page, 'thin-sample-threshold').fill('3');
    await byId(page, 'repair-batch').click();
    await byId(page, 'repair-preview-result').waitFor({ timeout: 15000 });
    await byId(page, 'repair-cancel').click();
    await byId(page, 'repair-preview-result').waitFor({ state: 'hidden' });
    await byId(page, 'repair-batch').click();
    await byId(page, 'repair-preview-result').waitFor({ timeout: 15000 });
    await byId(page, 'repair-apply').click({ timeout: 15000 });
    const applied = await waitForCall(backend, c => c.path === '/v1/geometry/repair', 'repair POST');
    assert(applied.body.confirm === true && applied.body.base_revision_id === 'r4' && applied.body.sample_index == null, 'only confirmed batch is saved');
    await byId(page, 'saved-repair-report').waitFor({ timeout: 15000 });
    assert((await persistedState(page)).modelHistory.length === 6, 'repair appends a revision');
    await byId(page, 'editor-undo').click();
    await byId(page, 'saved-repair-report').waitFor({ state: 'hidden' });
    await byId(page, 'editor-redo').click();
    await byId(page, 'saved-repair-report').waitFor({ timeout: 15000 });
    pass('validated repair preview/cancel/confirm, persistent report and undo/redo');

    // Phase 3.5: tap, interpret a bounded command, preview, invalidate, save, and undo.
    await byId(page,'region-open').click();
    await page.waitForFunction(() => (document.querySelector('[data-testid="region-selection-viewer"] model-viewer') as any)?.loaded === true);
    assert(await byId(page,'region-preview').isDisabled(),'local edit requires selection');
    await byId(page,'region-selection-viewer').locator('model-viewer').evaluate(el => {
      for (const type of ['pointerdown','pointerup']) el.dispatchEvent(new PointerEvent(type,{isPrimary:true,pointerId:1,clientX:50,clientY:50,bubbles:true}));
    });
    await waitForText(page,'Surface selected');
    const command = byId(page,'region-command');
    const commandFeedback = byId(page,'region-command-feedback');
    const regionCallCount = () => backend.calls.filter(c => c.path.endsWith('/region-preview')).length;
    const countBeforeInstruction = regionCallCount();
    await byId(page,'region-op-push_out').tap();
    await command.fill('Push out this by 0.2 mm');
    await byId(page,'region-command-use').tap();
    await waitForText(page, 'Instruction applied: Push out · 0.2 mm maximum movement');
    assert((await byId(page,'region-amount').inputValue()) === '0.2', 'same settings still acknowledge the instruction');
    await command.fill('Make the whole model larger');
    await byId(page,'region-command-use').tap();
    await waitForText(page, 'Instruction not recognized');
    assert((await byId(page,'region-active-edit').innerText()).includes('Push out') && (await byId(page,'region-amount').inputValue()) === '0.2', 'unsupported command does not change active settings');
    await command.fill('Push out by 0.1 mm');
    await command.press('Enter');
    await waitForText(page, 'Instruction applied: Push out · 0.1 mm maximum movement');
    assert((await commandFeedback.innerText()).includes('Preview local edit'), 'instruction reports next step');
    assert(regionCallCount() === countBeforeInstruction, 'instruction submission never previews automatically');
    await byId(page,'region-preview').click();
    await byId(page,'region-preview-result').waitFor({timeout:15000});
    const region = await waitForCall(backend,c=>c.path.endsWith('/region-preview'),'region preview');
    assert(region.body.revision_id==='r5' && region.body.spec.operation==='push_out' && region.body.spec.amount_mm===.1,'selected region and parsed instruction');
    assert((await persistedState(page)).modelHistory.length===6,'preview remains read-only');
    await byId(page,'region-amount').fill('0.2');
    await byId(page,'region-preview-result').waitFor({state:'hidden'});
    await byId(page,'region-preview').click();
    await byId(page,'region-preview-result').waitFor({timeout:15000});
    await byId(page,'region-apply').click({timeout:15000});
    await byId(page,'region-saved').waitFor({timeout:15000});
    assert((await persistedState(page)).modelHistory.length===7,'new region revision');
    await byId(page,'editor-undo').click();
    await byId(page,'region-saved').waitFor({state:'hidden'});
    await byId(page,'editor-redo').click();
    await byId(page,'region-saved').waitFor({timeout:15000});
    pass('local editor selection, command, preview invalidation, save and undo/redo');

    // 9. Reset returns to the original generation
    await byId(page, 'editor-reset').click();
    await page.waitForFunction(() => { const raw = window.localStorage.getItem('dragonfly-alpha-result'); return raw && JSON.parse(raw).state.modelHistoryIndex === 0; }, undefined, { timeout: 10000 });
    await waitForCall(backend, (c) => c.path === '/v1/projects/p1/cursor' && c.body?.index === 0, 'cursor PUT 0 after reset');
    pass('reset returns to the original revision and persists the cursor');

    // 10. Mobile layout: touch targets and no overflow on the viewer with all panels open
    await noHorizontalOverflow(page, '/snap/viewer with panels open');
    for (const id of ['geometry-toggle', 'editor-apply', 'editor-undo', 'viewer-download-glb']) {
      const box = await byId(page, id).boundingBox();
      assert(box && box.height >= 44, `${id} must be at least 44px tall on a phone (got ${box?.height})`);
    }
    pass('mobile viewport: no horizontal overflow, 44px touch targets');

    // 11. Manual isolation flow: original photo kept, select/crop, preview, confirm, retry, skip
    await page.goto(`${base}/snap/camera`, { waitUntil: 'networkidle' });
    const chooser = page.waitForEvent('filechooser', { timeout: 20000 });
    await page.getByText('Upload Photo').first().click();
    await (await chooser).setFiles({ name: 'object.png', mimeType: 'image/png', buffer: PNG_1X1 });
    await page.waitForURL('**/snap/cutout', { timeout: 20000 });
    await byId(page, 'cutout-original').waitFor({ timeout: 15000 });
    await noHorizontalOverflow(page, '/snap/cutout');
    await byId(page, 'photo-check-run').click();
    await byId(page, 'photo-check-result').waitFor({ timeout: 15000 });
    assert((await byId(page, 'photo-check-result').innerText()).includes('More than one object'), 'photo check findings shown');
    assert(await byId(page, 'photo-check-auto-isolation').isDisabled(), 'uncertain outline cannot enable automatic isolation');
    await byId(page, 'isolation-start').click();
    await byId(page, 'isolation-crop-rect').waitFor({ timeout: 15000 });
    const cropFromDetection = await byId(page, 'isolation-crop-text').innerText();
    assert(cropFromDetection.includes('Whole photo'), 'uncertain outline never preselects only the largest region');
    const photoBox = (await byId(page, 'isolation-photo').boundingBox())!;
    await byId(page, 'isolation-photo').click({ position: { x: photoBox.width * 0.1, y: photoBox.height * 0.1 } });
    await byId(page, 'isolation-photo').click({ position: { x: photoBox.width * 0.9, y: photoBox.height * 0.9 } });
    await byId(page, 'isolation-shrink').click();
    const adjusted = await byId(page, 'isolation-crop-text').innerText();
    assert(adjusted !== cropFromDetection, 'taps and nudges adjust the selection');
    assert((await byId(page, 'isolation-mask-toggle').innerText()).includes('Keep the background'), 'manual masking is opt-in');
    let releasePreview!: () => void;
    backend.nextIsolationPreviewGate = new Promise<void>((resolve) => { releasePreview = resolve; });
    await byId(page, 'isolation-preview-button').click();
    await waitForCall(backend, (c) => c.path === '/v1/geometry/isolation-preview', 'delayed preview POST');
    await byId(page, 'isolation-grow').click();
    const staleResponse = page.waitForResponse((response) => response.url().endsWith('/v1/geometry/isolation-preview') && response.status() === 200);
    releasePreview();
    await (await staleResponse).finished();
    await page.waitForTimeout(500);
    assert(!(await byId(page, 'isolation-confirm').isVisible()), 'late preview cannot approve a different crop');
    await byId(page, 'isolation-mask-toggle').click();
    await byId(page, 'isolation-preview-button').click();
    await byId(page, 'isolation-preview').waitFor({ timeout: 15000 });
    const previewCall = await waitForCall(backend, (c) => c.path === '/v1/geometry/isolation-preview', 'isolation preview POST');
    assert(previewCall.method === 'POST', 'preview is a POST');
    assert((await byId(page, 'isolation-preview').innerText()).includes('background neutralised'), 'preview explains masking');
    await byId(page, 'isolation-adjust').click();
    await byId(page, 'isolation-preview-button').waitFor({ timeout: 5000 });
    await byId(page, 'isolation-preview-button').click();
    await byId(page, 'isolation-confirm').waitFor({ timeout: 15000 });
    await byId(page, 'isolation-confirm').click();
    await byId(page, 'isolation-confirmed').waitFor({ timeout: 5000 });
    assert((await byId(page, 'cutout-continue').innerText()).includes('isolated object'), 'continue button reflects confirmed isolation');
    await byId(page, 'isolation-skip-confirmed').click();
    await byId(page, 'isolation-start').waitFor({ timeout: 5000 });
    assert((await byId(page, 'cutout-continue').innerText()) === 'Continue', 'continuing without isolation resets the mode');
    assert(await page.evaluate(() => !!document.querySelector('[data-testid="cutout-original"]')), 'original photo stays on screen');
    pass('manual isolation: select, crop, preview, confirm, adjust, continue without');

    assert(backend.paidCalls === 0, 'no paid generate-from-image request may be made by these flows');
    const fatal = pageErrors.filter((e) => !/ResizeObserver/.test(e));
    assert(fatal.length === 0, `page errors: ${fatal.join('; ')}`);
    pass('no paid reconstruction requests and no page errors');
  } finally {
    await browser.close();
    child.kill();
  }
  console.log(`phase3 browser regression PASS (${results.length} checks)`);
}

run().catch((error) => { console.error(error); process.exit(1); });
