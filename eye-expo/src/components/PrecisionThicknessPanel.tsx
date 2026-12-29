import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { fetchSampledThickness, fetchThicknessPreview, fetchSampleInspection, fetchRepairPreview, applyRepair, type RepairReport, type RepairPreview, type SampledThickness, type SampleInspection } from '../lib/intelligenceApi';
import { geometryQueue, GEOMETRY_PRIORITY, isAbortError } from '../lib/geometryQueue';
import { useSnapStore } from '../lib/useSnapStore';
import { revisionFromResult } from '../lib/revisionFromResult';
import { releaseViewerObjectUrl } from '../lib/viewerObjectUrl';

type Props = {
  projectId: string; modelUrl: string; revisionId: string; authToken: string;
  calibrated: boolean; componentCount: number; disabled: boolean;
};

function displayMm(value: number | null): string {
  if (value == null || !Number.isFinite(value) || value <= 0) return 'Not measured';
  return value < 0.001 ? '<0.001 mm' : `${value.toFixed(3)} mm`;
}

// Independent viewer: it cannot replace the editable model or cleanup overlay.
function SampleMarkerViewer({ blob, testID = "thin-sample-viewer", alt = "Diagnostic mesh with red below-threshold sample markers", detail = false, onReady }: { blob: Blob; testID?: string; alt?: string; detail?: boolean; onReady?: (ready: boolean) => void }) {
  const ref = useRef<any>(null);
  const [status, setStatus] = useState('Loading diagnostic preview…');
  useEffect(() => {
    const viewer = ref.current;
    if (!viewer) return;
    const url = URL.createObjectURL(blob);
    let active = true;
    let settled = false;
    const finish = (message: string) => {
      if (!active || settled) return;
      settled = true;
      setStatus(message);
      onReady?.(!message);
    };
    const loaded = () => finish('');
    const failed = () => finish('Diagnostic preview unavailable. Hide it and try again.');
    viewer.addEventListener('load', loaded);
    viewer.addEventListener('error', failed);
    customElements.whenDefined('model-viewer').then(() => {
      if (active && !settled) viewer.setAttribute('src', url);
    });
    const timer = setTimeout(failed, 30000);
    return () => {
      active = false;
      clearTimeout(timer);
      viewer.removeEventListener('load', loaded);
      viewer.removeEventListener('error', failed);
      releaseViewerObjectUrl(url);
    };
  }, [blob, onReady]);
  return <View testID={testID}>
    <View style={styles.preview}>
      {React.createElement('model-viewer', { ref, 'camera-controls': true, loading: 'eager', exposure: '1.1', ...(detail ? { 'camera-orbit': '0deg 90deg auto', 'interaction-prompt': 'none' } : {}), style: { width: '100%', height: '100%', touchAction: 'pan-y' }, alt } as any)}
    </View>
    {status ? <Text style={styles.text}>{status}</Text> : null}
  </View>;
}

export function PrecisionThicknessPanel(props: Props) {
  const { projectId, modelUrl, revisionId, authToken, calibrated, componentCount, disabled } = props;
  const [result, setResult] = useState<SampledThickness | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const request = useRef<AbortController | null>(null);
  const [threshold, setThreshold] = useState('3');
  const [preview, setPreview] = useState<Blob | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const previewRequest = useRef<AbortController | null>(null);
  const [selectedRank, setSelectedRank] = useState(0);
  const [inspection, setInspection] = useState<SampleInspection | null>(null);
  const [inspectionBlob, setInspectionBlob] = useState<Blob | null>(null);
  const [repair, setRepair] = useState<RepairPreview | null>(null);
  const [repairBlob, setRepairBlob] = useState<Blob | null>(null);
  const [repairReady, setRepairReady] = useState(false);
  const [saving, setSaving] = useState(false);
  const savingRef = useRef(false);
  const repairRef = useRef<RepairPreview | null>(null);
  const latest = useSnapStore(s => s.modelHistoryIndex === s.modelHistory.length - 1);
  const savedReport = useSnapStore(s => s.modelHistory[s.modelHistoryIndex]?.validation?.repair_report);
  const clearPreview = () => {
    previewRequest.current?.abort();
    previewRequest.current = null;
    setPreview(null); setInspection(null); setInspectionBlob(null); setRepair(null); setRepairBlob(null); setRepairReady(false); repairRef.current = null; setPreviewLoading(false); setPreviewError(null);
  };
  const scopeMatches = () => {
    const state = useSnapStore.getState();
    return state.projectId === projectId && state.generatedModelUrl === modelUrl &&
      state.authToken === authToken && state.modelHistory[state.modelHistoryIndex]?.revisionId === revisionId;
  };
  useEffect(() => {
    const unsubscribe = useSnapStore.subscribe((next, previous) => {
      if (next.projectId !== previous.projectId || next.generatedModelUrl !== previous.generatedModelUrl ||
        next.authToken !== previous.authToken ||
        next.modelHistory[next.modelHistoryIndex]?.revisionId !== previous.modelHistory[previous.modelHistoryIndex]?.revisionId) {
        request.current?.abort();
        request.current = null;
        setResult(null); setLoading(false); setError(null); clearPreview(); setSelectedRank(0);
      }
    });
    return () => { unsubscribe(); request.current?.abort(); request.current = null; previewRequest.current?.abort(); previewRequest.current = null; };
  }, []);
  const eligible = calibrated && componentCount === 1;
  useEffect(() => {
    if (disabled || !eligible) { clearPreview(); setSelectedRank(0); }
  }, [disabled, eligible]);
  const thresholdMm = Number(threshold);
  const validThreshold = /^\d+(\.\d*)?$/.test(threshold.trim()) && Number.isFinite(thresholdMm) && thresholdMm >= 0.1 && thresholdMm <= 100;
  const samples = result?.status === 'sampled' && Array.isArray(result.samples_mm) &&
    result.samples_mm.length === result.accepted_count && result.samples_mm.every((n) => Number.isFinite(n) && n > 0) ? result.samples_mm : null;
  const ranked = samples && validThreshold ? samples.map((mm, index) => ({ mm, index }))
    .filter((item) => item.mm < thresholdMm).sort((a, b) => a.mm - b.mm || a.index - b.index) : [];
  const below = samples && validThreshold ? ranked.length : null;
  const rank = Math.min(selectedRank, Math.max(0, ranked.length - 1));
  const selected = ranked[rank];

  const inspect = async (mode: SampleInspection['mode']) => {
    if (Platform.OS !== 'web' || !selected || savingRef.current || disabled || !eligible || previewRequest.current || !scopeMatches()) return;
    clearPreview();
    const controller = new AbortController();
    previewRequest.current = controller;
    setPreviewLoading(true);
    const current = () => previewRequest.current === controller && !controller.signal.aborted && scopeMatches();
    try {
      const data = await geometryQueue.enqueue({
        key: `local-inspection:${projectId}:${revisionId}:${selected.index}:${mode}:${mode === 'thicken' ? thresholdMm : ''}`, lane: 'thickness',
        priority: GEOMETRY_PRIORITY.report, signal: controller.signal,
        run: (signal) => fetchSampleInspection(modelUrl, revisionId, selected.index, mode, signal, mode === 'thicken' ? thresholdMm : undefined),
      });
      if (!current()) return;
      if (data.revision_id !== revisionId || data.sample_index !== selected.index || data.mode !== mode ||
          !Number.isFinite(data.sample_mm) || Math.abs(data.sample_mm - selected.mm) > 0.0001) {
        throw new Error('This preview does not match the selected measurement. Measure again.');
      }
      if (mode === 'thicken' && (data.target_mm !== thresholdMm ||
          (data.status === 'preview' && (!Number.isFinite(data.chord_before_mm) ||
            !Number.isFinite(data.chord_after_mm) || Math.abs(data.chord_before_mm! - selected.mm) > 0.0001 ||
            data.chord_after_mm! <= data.chord_before_mm! || data.chord_after_mm! > thresholdMm + 0.0001 ||
            data.target_met !== (data.chord_after_mm! >= thresholdMm - 0.0001))))) {
        throw new Error('The thickness trial does not match this measurement and target.');
      }
      let blob: Blob | null = null;
      if (data.status === 'preview') {
        if (!data.preview_glb_base64 || data.preview_glb_base64.length > 16_000_000) throw new Error('The diagnostic preview was missing or too large.');
        const raw = atob(data.preview_glb_base64);
        if (raw.slice(0, 4) !== 'glTF') throw new Error('Invalid diagnostic model.');
        const bytes = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
        blob = new Blob([bytes], { type: 'model/gltf-binary' });
      } else if (data.status !== 'not_available') throw new Error('Invalid inspection result.');
      setInspection(data); setInspectionBlob(blob);
    } catch (e) {
      if (current() && !isAbortError(e)) setPreviewError(e instanceof Error ? e.message : 'Sample inspection could not be loaded.');
    } finally {
      if (current()) { previewRequest.current = null; setPreviewLoading(false); }
    }
  };

  const showPreview = async () => {
    if (Platform.OS !== 'web' || savingRef.current || disabled || !eligible || !validThreshold || !below || previewRequest.current || !scopeMatches()) return;
    clearPreview();
    const controller = new AbortController();
    previewRequest.current = controller;
    setPreview(null); setPreviewLoading(true); setPreviewError(null);
    const current = () => previewRequest.current === controller && !controller.signal.aborted && scopeMatches();
    try {
      const blob = await geometryQueue.enqueue({
        key: `thin-preview:${projectId}:${revisionId}:${thresholdMm}`, lane: 'thickness',
        priority: GEOMETRY_PRIORITY.report, signal: controller.signal,
        run: (signal) => fetchThicknessPreview(modelUrl, revisionId, thresholdMm, signal),
      });
      if (current()) setPreview(blob);
    } catch (e) {
      if (current() && !isAbortError(e)) setPreviewError(e instanceof Error ? e.message : 'Marked preview could not be loaded.');
    } finally {
      if (current()) { previewRequest.current = null; setPreviewLoading(false); }
    }
  };

  const previewRepair = async (sampleIndex: number | null) => {
    if (savingRef.current || disabled || !latest || !eligible || !validThreshold || !below || previewRequest.current || !scopeMatches()) return;
    clearPreview();
    const controller = new AbortController();
    previewRequest.current = controller;
    setPreviewLoading(true);
    const current = () => previewRequest.current === controller && !controller.signal.aborted && scopeMatches();
    try {
      const data = await geometryQueue.enqueue({
        key: `repair-preview:${projectId}:${revisionId}:${thresholdMm}:${sampleIndex}`, lane: 'thickness',
        priority: GEOMETRY_PRIORITY.report, signal: controller.signal,
        run: signal => fetchRepairPreview(modelUrl, revisionId, thresholdMm, sampleIndex, signal),
      });
      if (!current()) return;
      if (data.revision_id !== revisionId) throw new Error('Repair preview belongs to another revision.');
      if (data.status === 'not_available') throw new Error(data.reason || 'No validated repair available.');
      const report = data.report;
      if (data.status !== 'preview' || !report || data.sample_index !== sampleIndex || report.threshold_mm !== thresholdMm ||
          !/^[a-f0-9]{64}$/.test(data.preview_id || '') || !report.bounds_preserved || !report.watertight ||
          !report.adjusted?.length || !data.preview_glb_base64 || data.preview_glb_base64.length > 16_000_000) {
        throw new Error('The repair preview is incomplete or does not match the current selection.');
      }
      const raw = atob(data.preview_glb_base64);
      if (raw.slice(0, 4) !== 'glTF') throw new Error('Invalid repair preview.');
      const bytes = Uint8Array.from(raw, c => c.charCodeAt(0));
      repairRef.current = data;
      setRepair(data);
      setRepairBlob(new Blob([bytes], { type: 'model/gltf-binary' }));
    } catch (e) {
      if (current() && !isAbortError(e)) setPreviewError(e instanceof Error ? e.message : 'Repair preview unavailable.');
    } finally {
      if (current()) { previewRequest.current = null; setPreviewLoading(false); }
    }
  };
  const saveRepair = async () => {
    const approved = repairRef.current;
    if (!approved?.preview_id || !approved.report || !repairReady || savingRef.current || disabled || !latest || !scopeMatches()) return;
    if (!useSnapStore.getState().beginModelMutation("repair")) return;
    savingRef.current = true; setSaving(true); setPreviewError(null);
    try {
      const next = await geometryQueue.enqueue({
        key: `repair-apply:${projectId}:${revisionId}:${approved.preview_id}`, priority: GEOMETRY_PRIORITY.analysis + 1,
        retry: { maxAttempts: 1 },
        run: async () => {
          if (repairRef.current !== approved || !scopeMatches()) throw new Error('Preview is stale. Reopen the project.');
          return applyRepair({ modelUrl, projectId, revisionId, label: useSnapStore.getState().targetLabel,
            threshold: approved.report!.threshold_mm, sampleIndex: approved.sample_index ?? null, previewId: approved.preview_id! });
        },
      });
      if (!scopeMatches() || repairRef.current !== approved) return;
      if (next.project_id !== projectId || !next.revision_id || next.revision_id === revisionId || !next.stl_download_url || !next.validation?.repair_report) {
        throw new Error('Save result could not be verified. Reopen the project before trying again.');
      }
      useSnapStore.getState().applyModelRevision(revisionFromResult(next));
    } catch (e) {
      if (scopeMatches() && repairRef.current === approved) {
        clearPreview();
        setPreviewError((e instanceof Error ? e.message : 'Repair could not be saved.') + ' Reopen the project before retrying.');
      }
    } finally { useSnapStore.getState().endModelMutation("repair"); savingRef.current = false; setSaving(false); }
  };
  const locked = disabled || saving;
  const measure = async () => {
    if (request.current || savingRef.current || !eligible || disabled || !scopeMatches()) return;
    const controller = new AbortController();
    request.current = controller;
    clearPreview(); setSelectedRank(0);
    setResult(null); setError(null); setLoading(true);
    const current = () => request.current === controller && !controller.signal.aborted && scopeMatches();
    try {
      const data = await geometryQueue.enqueue({
        key: `sampled-thickness:${projectId}:${revisionId}`, lane: 'thickness',
        priority: GEOMETRY_PRIORITY.report, signal: controller.signal,
        run: (signal) => fetchSampledThickness(modelUrl, revisionId, signal),
      });
      if (!current()) return;
      if (data.revision_id !== revisionId) throw new Error('This measurement belongs to another revision. Reopen the model.');
      setResult(data);
    } catch (e) {
      if (current() && !isAbortError(e)) setError(e instanceof Error ? e.message : 'The measurement could not be loaded.');
    } finally {
      if (current()) { request.current = null; setLoading(false); }
    }
  };

  return (
    <View style={styles.card} testID="precision-thickness-card">
      <Text style={styles.title}>Thickness estimate</Text>
      <Text style={styles.text}>Sample solid thickness on this saved mesh. No regeneration is needed.</Text>
      {savedReport ? <View style={styles.thresholdCard} testID="saved-repair-report">
        <Text style={styles.title}>Saved repair report</Text>
        <RepairMetrics report={savedReport} />
        <Text style={styles.text}>This repair is saved as a new revision. Use Undo or Redo under Edit model. Export the current revision as STL or GLB.</Text>
      </View> : null}
      {!calibrated ? <Text style={styles.warn}>Calibrate the model with a known physical dimension first.</Text> :
       componentCount !== 1 ? <Text style={styles.warn}>Currently supported for one connected solid only. Keep legitimate separate parts.</Text> : null}
      {eligible ? <Pressable style={[styles.button, (locked || loading) && styles.disabled]} disabled={locked || loading}
        accessibilityRole="button" accessibilityState={{disabled: locked || loading}} onPress={() => void measure()} testID="precision-thickness-measure">
        <Text style={styles.buttonText}>{loading ? 'Sampling…' : result ? 'Measure again' : 'Measure thickness'}</Text>
      </Pressable> : null}
      {loading ? <View style={styles.row}><ActivityIndicator color="#18c6d1" /><Text style={styles.text}>Checking the saved revision…</Text></View> : null}
      {error ? <Text style={styles.warn} testID="precision-thickness-error">{error}</Text> : null}
      {result ? <View testID="precision-thickness-result">
        {result.status === 'sampled' ? <>
          <Text style={styles.value}>Smallest sampled thickness: {displayMm(result.minimum_sampled_mm)}</Text>
          <Text style={styles.text}>Median sampled thickness: {displayMm(result.median_sampled_mm)}</Text>
          <Text style={styles.text}>Valid samples: {result.accepted_count}/{result.sample_count}</Text>
        </> : <Text style={styles.warn}>{result.reason || 'Thickness not measured.'}</Text>}
        <Text style={styles.warn}>{result.limitation}</Text>
        {result.status === 'sampled' && samples ? <View style={styles.thresholdCard}>
          <Text style={styles.title}>Thin sample check</Text>
          <Text style={styles.text}>Choose a comparison threshold (mm). It is not a recommended print setting.</Text>
          <TextInput style={styles.input} value={threshold} onChangeText={(value) => { clearPreview(); setSelectedRank(0); setThreshold(value); }}
            keyboardType="decimal-pad" accessibilityLabel="Thin sample threshold in millimetres" testID="thin-sample-threshold" editable={!locked} />
          {!validThreshold ? <Text style={styles.warn}>Enter 0.1–100 mm.</Text> : <>
            <Text style={styles.value} testID="thin-sample-count">{below}/{samples.length} valid samples below {thresholdMm} mm</Text>
            <Text style={styles.text}>Counts are sampled points, not a percentage of the surface. Unsampled thin areas may still exist.</Text>
          </>}
          {Platform.OS === 'web' && validThreshold && !!below ? <Pressable
            style={[styles.button, (locked || previewLoading) && styles.disabled]} disabled={locked || previewLoading}
            accessibilityRole="button" onPress={() => preview ? clearPreview() : void showPreview()} testID="thin-sample-preview">
            <Text style={styles.buttonText}>{previewLoading ? 'Preparing markers…' : preview ? 'Hide marked samples' : 'Show marked samples'}</Text>
          </Pressable> : null}
          {Platform.OS === 'web' && selected && !locked && eligible ? <View style={styles.thresholdCard}>
            <Text style={styles.title}>Inspect a thin sample</Text>
            <Text style={styles.text}>Start with the smallest reading, then check each location. The trace is one measured chord, not the surrounding wall thickness.</Text>
            <Text style={styles.value} testID="local-sample-selection">Sample {rank + 1} of {ranked.length} · {displayMm(selected.mm)}</Text>
            <View style={styles.row}>
              <Pressable style={[styles.button, styles.half, rank === 0 && styles.disabled]} accessibilityRole="button" disabled={rank === 0} onPress={() => { clearPreview(); setSelectedRank(rank - 1); }} testID="local-sample-prev"><Text style={styles.buttonText}>Previous</Text></Pressable>
              <Pressable style={[styles.button, styles.half, rank === ranked.length - 1 && styles.disabled]} accessibilityRole="button" disabled={rank === ranked.length - 1} onPress={() => { clearPreview(); setSelectedRank(rank + 1); }} testID="local-sample-next"><Text style={styles.buttonText}>Next</Text></Pressable>
            </View>
            <Pressable style={[styles.button, previewLoading && styles.disabled]} accessibilityRole="button" disabled={previewLoading} onPress={() => void inspect('trace')} testID="local-sample-trace">
              <Text style={styles.buttonText}>Trace selected sample</Text>
            </Pressable>
            <Pressable style={[styles.button, previewLoading && styles.disabled]} accessibilityRole="button" disabled={previewLoading} onPress={() => void inspect('trace_detail')} testID="local-sample-detail">
              <Text style={styles.buttonText}>Show enlarged chord</Text>
            </Pressable>
            <Text style={styles.text}>Try smoothing only if the nearby surface looks rough. This does not thicken walls or repair the selected thin point.</Text>
            <Pressable style={[styles.button, previewLoading && styles.disabled]} accessibilityRole="button" disabled={previewLoading} onPress={() => void inspect('smooth')} testID="local-sample-smooth">
              <Text style={styles.buttonText}>Preview local smoothing (experimental)</Text>
            </Pressable>
            <Text style={styles.text}>Try a bounded outward adjustment toward {thresholdMm} mm. Protected or coarse regions may refuse the trial. Nothing is saved.</Text>
            <Pressable style={[styles.button, previewLoading && styles.disabled]} accessibilityRole="button" disabled={previewLoading} onPress={() => void inspect('thicken')} testID="local-sample-thicken">
              <Text style={styles.buttonText}>Preview local thickening (experimental)</Text>
            </Pressable>
            {previewLoading ? <Text style={styles.text}>Preparing diagnostic preview…</Text> : null}
            {inspection ? <View testID="local-inspection-result">
              {inspection.mode === 'thicken' ? <>
                <Text style={styles.value}>Target chord: {displayMm(inspection.target_mm ?? null)}</Text>
                {inspection.status === 'preview' ? <>
                  <Text style={styles.value} testID="local-thickening-comparison">Measured chord: {displayMm(inspection.chord_before_mm ?? null)} → {displayMm(inspection.chord_after_mm ?? null)}</Text>
                  <Text style={styles.text}>{inspection.target_met ? 'Target reached for this chord only.' : 'Partial improvement; target not reached.'}</Text>
                  <Text style={styles.text}>{inspection.moved_vertices} moved vertices · Maximum movement: {displayMm(inspection.max_displacement_mm ?? null)} · Neighborhood: {inspection.radius_mm} mm</Text>
                  <Text style={styles.text}>Cyan marks faces touching moved vertices. Compare with the original viewer.</Text>
                </> : <Text style={styles.warn}>{inspection.reason || 'No candidate available.'}</Text>}
                <Text style={styles.warn}>{inspection.limitation || 'Experimental preview only. No edit is applied.'}</Text>
              </> : inspection.mode !== 'smooth' ? <>
                <Text style={styles.value} testID="local-chord-length">Measured chord: {displayMm(inspection.sample_mm)}</Text>
                <Text style={styles.text}>Red: sample start. Cyan: opposing hit. Gold: measured chord.</Text>
                {inspection.mode === 'trace_detail' ?
                  <Text style={styles.text}>Enlarged isolated view, reoriented for display. Endpoint distance is unchanged; marker widths are illustrative. No model edit.</Text> :
                  <Text style={styles.text}>Rotate to inspect the location. The surface can hide the internal chord; use Show enlarged chord to see it without the surrounding mesh.</Text>}
              </> : <>
                {inspection.status === 'preview' ? <>
                  <Text style={styles.value}>Local trial · {inspection.moved_vertices} moved vertices</Text>
                  <Text style={styles.text}>Neighborhood: {inspection.radius_mm} mm · Maximum movement: {displayMm(inspection.max_displacement_mm ?? null)}</Text>
                  <Text style={styles.text}>Mean normal-offset roughness proxy: {displayMm(inspection.roughness_before_mm ?? null)} → {displayMm(inspection.roughness_after_mm ?? null)}</Text>
                  <Text style={styles.text}>Cyan marks faces touching moved vertices; compare with the original viewer. This is not a measured thickness improvement.</Text>
                </> : <Text style={styles.warn}>{inspection.reason || 'No candidate available.'}</Text>}
                <Text style={styles.warn}>{inspection.limitation || 'Experimental preview only. No edit is applied.'}</Text>
              </>}
              {inspectionBlob ? <SampleMarkerViewer key={`${selected.index}:${inspection.mode}`} blob={inspectionBlob} testID="local-inspection-viewer" detail={inspection.mode === 'trace_detail'} alt={inspection.mode === 'trace_detail' ? 'Isolated gold chord between red and cyan endpoints' : inspection.mode === 'trace' ? 'Measured sample chord and endpoints' : inspection.mode === 'thicken' ? 'Experimental thickness candidate with cyan changed faces' : 'Experimental smoothing candidate with cyan changed faces'} /> : null}
              <Pressable style={styles.button} accessibilityRole="button" onPress={clearPreview} testID="local-inspection-hide"><Text style={styles.buttonText}>Hide inspection</Text></Pressable>
            </View> : null}
          </View> : null}
          {Platform.OS === 'web' && validThreshold && !!below && eligible ? <View style={styles.thresholdCard}>
            <Text style={styles.title}>Intelligent geometry repair</Text>
            <Text style={styles.text}>Preview one selected location or attempt up to four of the smallest sampled chords. Protected or overlapping regions may be skipped.</Text>
            {!latest ? <Text style={styles.warn}>Redo to the latest revision before saving a repair.</Text> : <>
              <Pressable style={[styles.button, (locked || previewLoading) && styles.disabled]} disabled={locked || previewLoading} accessibilityRole="button" onPress={() => void previewRepair(selected.index)} testID="repair-single"><Text style={styles.buttonText}>Validate selected repair</Text></Pressable>
              <Pressable style={[styles.button, (locked || previewLoading) && styles.disabled]} disabled={locked || previewLoading} accessibilityRole="button" onPress={() => void previewRepair(null)} testID="repair-batch"><Text style={styles.buttonText}>Preview automatic repair</Text></Pressable>
            </>}
            {previewLoading ? <Text style={styles.text}>Preparing preview…</Text> : null}
            {repair?.report && repairBlob ? <View testID="repair-preview-result">
              <RepairMetrics report={repair.report} />
              <Text style={styles.text}>Cyan shows adjusted faces. Save only if you accept this candidate. The original revision stays available.</Text>
              <SampleMarkerViewer key={repair.preview_id} blob={repairBlob} testID="repair-viewer" alt="Validated repair preview with changed faces in cyan" onReady={setRepairReady} />
              <Pressable style={[styles.button, (!repairReady || locked || !latest) && styles.disabled]} disabled={!repairReady || locked || !latest} accessibilityRole="button" onPress={() => void saveRepair()} testID="repair-apply"><Text style={styles.buttonText}>{saving ? 'Saving validated repair…' : 'Apply repair as new revision'}</Text></Pressable>
              <Pressable style={[styles.button, saving && styles.disabled]} disabled={saving} accessibilityRole="button" onPress={clearPreview} testID="repair-cancel"><Text style={styles.buttonText}>Discard repair preview</Text></Pressable>
            </View> : null}
          </View> : null}
          {previewError ? <Text style={styles.warn} testID="repair-or-preview-error">{previewError}</Text> : null}
          {preview && !locked && eligible ? <>
            <Text style={styles.text}>Red markers show actual below-threshold sample locations. Marker size is illustrative. This preview does not edit your model.</Text>
            <SampleMarkerViewer blob={preview} />
          </> : null}
        </View> : result.status === 'sampled' ? <Text style={styles.text}>Thin sample check requires an updated geometry backend.</Text> : null}
      </View> : null}
    </View>
  );
}

function RepairMetrics({ report }: { report: RepairReport }) {
  return <View>
    <Text style={styles.value}>Paired samples below threshold: {report.total_below_before} → {report.total_below_after} of {report.valid_samples}</Text>
    <Text style={styles.text}>Smallest paired sample: {displayMm(report.minimum_before_mm)} → {displayMm(report.minimum_after_mm)}</Text>
    <Text style={styles.text}>{report.adjusted.length}/{report.attempted} attempted locations adjusted · {report.unattempted} not attempted · {report.skipped.length} skipped</Text>
    {report.adjusted.map(row => <Text key={row.sample_index} style={styles.text}>Chord: {displayMm(row.before_mm)} → {displayMm(row.after_mm)}</Text>)}
    {report.skipped.map(row => <Text key={row.sample_index} style={styles.warn}>{row.reason}</Text>)}
    <Text style={styles.text}>Watertight · Bounds preserved · Maximum movement {displayMm(report.maximum_movement_mm)}</Text>
    <Text style={styles.text}>Changed nonincident triangle contact screen passed ({report.contact_pairs_checked} candidate pairs).</Text>
    <Text style={styles.warn}>{report.limitation}</Text>
  </View>;
}

const styles = StyleSheet.create({
  card: { backgroundColor: '#1d2646', borderRadius: 8, padding: 10, marginTop: 10 },
  title: { color: '#fff', fontWeight: '800', fontSize: 16 },
  text: { color: '#c8d0e7', fontSize: 14, lineHeight: 20, marginTop: 4 },
  value: { color: '#fff', fontWeight: '700', fontSize: 16, marginTop: 8 },
  warn: { color: '#ffcf70', fontSize: 14, lineHeight: 20, marginTop: 6 },
  button: { backgroundColor: '#18c6d1', borderRadius: 10, padding: 12, minHeight: 44, marginTop: 8, justifyContent: 'center' },
  buttonText: { color: '#0b1020', fontWeight: '800' },
  disabled: { opacity: 0.45 },
  thresholdCard: { borderTopWidth: 1, borderTopColor: '#394666', marginTop: 12, paddingTop: 12 },
  input: { backgroundColor: '#121a30', borderColor: '#435578', borderWidth: 1, borderRadius: 8, color: '#fff', minHeight: 44, padding: 10, marginTop: 8, fontSize: 16 },
  preview: { height: 270, backgroundColor: '#121a30', borderRadius: 8, overflow: 'hidden', marginTop: 8 },
  half: { flex: 1 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 6 },
});
