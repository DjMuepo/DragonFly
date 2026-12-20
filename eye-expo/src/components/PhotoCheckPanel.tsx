import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Image, Pressable, StyleSheet, Text, View } from 'react-native';
import { checkPhoto, type PhotoCheck } from '../lib/intelligenceApi';
import { multiPhotoDisclosure, suggestViews } from '../lib/captureGuidance';
import { useSnapStore } from '../lib/useSnapStore';

export function PhotoCheckPanel({ uri, onResult }: { uri: string; onResult?: (check: PhotoCheck | null) => void }) {
  const isolationMode = useSnapStore((s) => s.isolationMode);
  const setIsolationMode = useSnapStore((s) => s.setIsolationMode);
  const [result, setResult] = useState<PhotoCheck | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [guide, setGuide] = useState(false);
  const abort = useRef<AbortController | null>(null);

  const run = async () => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setLoading(true); setError(null);
    try {
      let source: Blob | { uri: string };
      if (typeof window !== 'undefined' && typeof document !== 'undefined') {
        // Browser blob reads are not abortable safely on every WebKit version.
        // Invalidation below still prevents stale checks from changing state.
        const res = await fetch(uri);
        if (!res.ok) throw new Error('The original photo could not be read.');
        source = await res.blob();
      } else source = { uri };
      if (controller.signal.aborted) return;
      const signal = typeof document === 'undefined' ? controller.signal : undefined;
      const check = await checkPhoto(source, signal);
      if (!controller.signal.aborted) { setResult(check); onResult?.(check); }
    } catch (e: any) {
      if (!controller.signal.aborted) setError(e?.message || 'The photo check could not run. You can still continue.');
    } finally {
      if (abort.current === controller) abort.current = null;
      if (!controller.signal.aborted) setLoading(false);
    }
  };

  useEffect(() => () => abort.current?.abort(), []);
  useEffect(() => { abort.current?.abort(); setLoading(false); setResult(null); setError(null); onResult?.(null); return () => abort.current?.abort(); }, [uri]);

  const views = suggestViews({ shape: 'unknown', captured: ['front'], multiViewInference: !!result && result.provider.multi_view_inference });
  return (
    <View style={styles.panel}>
      <Text style={styles.title}>Photo check (optional)</Text>
      {!result && !loading ? <Pressable style={styles.btn} onPress={() => void run()} accessibilityRole="button" testID="photo-check-run"><Text style={styles.btnText}>Check photo quality</Text></Pressable> : null}
      {loading ? <View style={styles.row}><ActivityIndicator /><Text style={styles.text}>Checking…</Text><Pressable onPress={() => { abort.current?.abort(); setLoading(false); }} accessibilityRole="button"><Text style={styles.link}>Cancel</Text></Pressable></View> : null}
      {error ? <View><Text style={styles.error} accessibilityRole="alert">{error}</Text><Pressable style={styles.btn} onPress={() => void run()}><Text style={styles.btnText}>Retry</Text></Pressable></View> : null}
      {result ? (
        <View testID="photo-check-result">
          <Text style={styles.text}>{result.quality.ready ? 'No major photo problems found.' : 'Some photo problems may reduce quality:'}</Text>
          {result.quality.findings.map((f) => <Text key={f.code} style={f.level === 'warn' ? styles.warn : styles.text}>• {f.message} {f.action}</Text>)}
          <Text style={styles.small}>{result.quality.disclaimer}</Text>
          {result.isolation.preview_png_base64 ? <Image source={{ uri: `data:image/png;base64,${result.isolation.preview_png_base64}` }} style={styles.preview} accessibilityLabel="Object outline preview" /> : null}
          <Text style={styles.text}>Object outline: {result.isolation.status === 'ok' ? 'found' : result.isolation.status === 'uncertain' ? 'uncertain' : 'not found'}. {result.isolation.reasons.join(' ')}</Text>
          {isolationMode === 'confirmed' ? <Text style={styles.text}>Isolation: a confirmed selection will be used (see below).</Text> : (
            <Pressable style={[styles.btn, isolationMode === 'auto' && styles.btnOn]} disabled={result.isolation.status !== 'ok' && isolationMode !== 'auto'} onPress={() => setIsolationMode(isolationMode === 'auto' ? 'off' : 'auto')} accessibilityRole="switch" accessibilityState={{ checked: isolationMode === 'auto' }} testID="photo-check-auto-isolation">
              <Text style={styles.btnText}>{isolationMode === 'auto' ? 'Automatic isolation: ON (tap to turn off)' : 'Automatic isolation (uses the detected outline)'}</Text>
            </Pressable>
          )}
          {result.isolation.status !== 'ok' ? <Text style={styles.warn}>The outline is uncertain; automatic isolation will not guess. Select the object manually below, retake on a plain background, or turn isolation off.</Text> : null}
          <Pressable onPress={() => setGuide(!guide)} accessibilityRole="button" accessibilityState={{ expanded: guide }}><Text style={styles.link}>{guide ? 'Hide extra-angle tips' : 'Extra-angle tips'}</Text></Pressable>
          {guide ? <View>
            <Text style={styles.text}>{multiPhotoDisclosure(result.provider.multi_view_inference)}</Text>
            {views.map((v) => <Text key={v.view} style={styles.text}>• Optional {v.view}: {v.why}</Text>)}
          </View> : null}
          <Pressable onPress={() => void run()}><Text style={styles.link}>Re-run check</Text></Pressable>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { backgroundColor: '#f1f3fa', borderRadius: 8, padding: 12, marginBottom: 14 },
  title: { fontWeight: '800', color: '#111', fontSize: 16 },
  text: { color: '#333', marginTop: 4, lineHeight: 20 },
  small: { color: '#666', fontSize: 12, marginTop: 4 },
  warn: { color: '#9a5b00', marginTop: 4, lineHeight: 20 },
  error: { color: '#b00020', marginTop: 6 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  link: { color: '#0a6c74', fontWeight: '700', paddingVertical: 10 },
  preview: { width: '100%', height: 160, resizeMode: 'contain', marginTop: 8, backgroundColor: '#ddd', borderRadius: 6 },
  btn: { backgroundColor: '#5b5f97', paddingVertical: 12, paddingHorizontal: 12, borderRadius: 10, marginTop: 8, minHeight: 44, justifyContent: 'center' },
  btnOn: { backgroundColor: '#0a8f6a' },
  btnText: { color: '#fff', fontWeight: '800' },
});
