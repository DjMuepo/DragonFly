import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { fetchSampledThickness, fetchThicknessPreview, type SampledThickness } from '../lib/intelligenceApi';
import { geometryQueue, GEOMETRY_PRIORITY, isAbortError } from '../lib/geometryQueue';
import { useSnapStore } from '../lib/useSnapStore';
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
function SampleMarkerViewer({ blob }: { blob: Blob }) {
  const ref = useRef<any>(null);
  const [status, setStatus] = useState('Loading marked samples…');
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
    };
    const loaded = () => finish('');
    const failed = () => finish('Marked preview unavailable. Hide it and try again.');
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
  }, [blob]);
  return <View testID="thin-sample-viewer">
    <View style={styles.preview}>
      {React.createElement('model-viewer', { ref, 'camera-controls': true, loading: 'eager', exposure: '1.1', style: { width: '100%', height: '100%', touchAction: 'pan-y' }, alt: 'Diagnostic mesh with red below-threshold sample markers' } as any)}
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
  const clearPreview = () => {
    previewRequest.current?.abort();
    previewRequest.current = null;
    setPreview(null); setPreviewLoading(false); setPreviewError(null);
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
        setResult(null); setLoading(false); setError(null); clearPreview();
      }
    });
    return () => { unsubscribe(); request.current?.abort(); request.current = null; previewRequest.current?.abort(); previewRequest.current = null; };
  }, []);
  const eligible = calibrated && componentCount === 1;
  useEffect(() => {
    if (disabled || !eligible) clearPreview();
  }, [disabled, eligible]);
  const thresholdMm = Number(threshold);
  const validThreshold = /^\d+(\.\d*)?$/.test(threshold.trim()) && Number.isFinite(thresholdMm) && thresholdMm >= 0.1 && thresholdMm <= 100;
  const samples = result?.status === 'sampled' && Array.isArray(result.samples_mm) &&
    result.samples_mm.length === result.accepted_count && result.samples_mm.every((n) => Number.isFinite(n) && n > 0) ? result.samples_mm : null;
  const below = samples && validThreshold ? samples.filter((n) => n < thresholdMm).length : null;

  const showPreview = async () => {
    if (Platform.OS !== 'web' || disabled || !eligible || !validThreshold || !below || previewRequest.current || !scopeMatches()) return;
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

  const measure = async () => {
    if (request.current || !eligible || disabled || !scopeMatches()) return;
    const controller = new AbortController();
    request.current = controller;
    clearPreview();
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
      <Text style={styles.text}>Sample solid thickness on this saved mesh. No regeneration or edits.</Text>
      {!calibrated ? <Text style={styles.warn}>Calibrate the model with a known physical dimension first.</Text> :
       componentCount !== 1 ? <Text style={styles.warn}>Currently supported for one connected solid only. Keep legitimate separate parts.</Text> : null}
      {eligible ? <Pressable style={[styles.button, (disabled || loading) && styles.disabled]} disabled={disabled || loading}
        accessibilityRole="button" accessibilityState={{disabled: disabled || loading}} onPress={() => void measure()} testID="precision-thickness-measure">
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
          <TextInput style={styles.input} value={threshold} onChangeText={(value) => { clearPreview(); setThreshold(value); }}
            keyboardType="decimal-pad" accessibilityLabel="Thin sample threshold in millimetres" testID="thin-sample-threshold" editable={!disabled} />
          {!validThreshold ? <Text style={styles.warn}>Enter 0.1–100 mm.</Text> : <>
            <Text style={styles.value} testID="thin-sample-count">{below}/{samples.length} valid samples below {thresholdMm} mm</Text>
            <Text style={styles.text}>Counts are sampled points, not a percentage of the surface. Unsampled thin areas may still exist.</Text>
          </>}
          {Platform.OS === 'web' && validThreshold && !!below ? <Pressable
            style={[styles.button, (disabled || previewLoading) && styles.disabled]} disabled={disabled || previewLoading}
            accessibilityRole="button" onPress={() => preview ? clearPreview() : void showPreview()} testID="thin-sample-preview">
            <Text style={styles.buttonText}>{previewLoading ? 'Preparing markers…' : preview ? 'Hide marked samples' : 'Show marked samples'}</Text>
          </Pressable> : null}
          {previewError ? <Text style={styles.warn}>{previewError}</Text> : null}
          {preview && !disabled && eligible ? <>
            <Text style={styles.text}>Red markers show actual below-threshold sample locations. Marker size is illustrative. This preview does not edit your model.</Text>
            <SampleMarkerViewer blob={preview} />
          </> : null}
        </View> : result.status === 'sampled' ? <Text style={styles.text}>Thin sample check requires an updated geometry backend.</Text> : null}
      </View> : null}
    </View>
  );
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
  row: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 6 },
});
