import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { fetchSampledThickness, type SampledThickness } from '../lib/intelligenceApi';
import { geometryQueue, GEOMETRY_PRIORITY, isAbortError } from '../lib/geometryQueue';
import { useSnapStore } from '../lib/useSnapStore';

type Props = {
  projectId: string; modelUrl: string; revisionId: string; authToken: string;
  calibrated: boolean; componentCount: number; disabled: boolean;
};

function displayMm(value: number | null): string {
  if (value == null || !Number.isFinite(value) || value <= 0) return 'Not measured';
  return value < 0.001 ? '<0.001 mm' : `${value.toFixed(3)} mm`;
}

export function PrecisionThicknessPanel(props: Props) {
  const { projectId, modelUrl, revisionId, authToken, calibrated, componentCount, disabled } = props;
  const [result, setResult] = useState<SampledThickness | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const request = useRef<AbortController | null>(null);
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
        setResult(null); setLoading(false); setError(null);
      }
    });
    return () => { unsubscribe(); request.current?.abort(); request.current = null; };
  }, []);
  const eligible = calibrated && componentCount === 1;

  const measure = async () => {
    if (request.current || !eligible || disabled || !scopeMatches()) return;
    const controller = new AbortController();
    request.current = controller;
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
  row: { flexDirection: 'row', alignItems: 'center', gap: 8, marginTop: 6 },
});
