import { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Image, Pressable, StyleSheet, Text, View, type LayoutChangeEvent } from 'react-native';
import { checkPhoto, previewIsolation, type IsolationPreview, type PhotoCheck } from '../lib/intelligenceApi';
import { cropFromCorners, cropFromDetection, describeCrop, isWholePhoto, moveCrop, nudgeEdge, pointFromLayout, rectInLayout, scaleCrop, WHOLE_PHOTO, type CropBox } from '../lib/cropBox';
import { useSnapStore } from '../lib/useSnapStore';

type Step = 'idle' | 'select' | 'preview' | 'confirmed';
const STEP = 0.05;

async function loadSource(uri: string): Promise<Blob | { uri: string }> {
  if (typeof window !== 'undefined' && typeof document !== 'undefined') {
    const res = await fetch(uri);
    return res.blob();
  }
  return { uri };
}

/**
 * Manual object isolation: the original photograph is never modified. The user selects a crop (tap two corners or
 * nudge edges), previews exactly what would be sent to the provider, then confirms, adjusts, or continues without it.
 */
export function IsolationPanel({ uri, check }: { uri: string; check: PhotoCheck | null }) {
  const isolationMode = useSnapStore((s) => s.isolationMode);
  const setIsolationMode = useSnapStore((s) => s.setIsolationMode);
  const setIsolationSelection = useSnapStore((s) => s.setIsolationSelection);
  const [step, setStep] = useState<Step>(isolationMode === 'confirmed' ? 'confirmed' : 'idle');
  const [crop, setCrop] = useState<CropBox>(WHOLE_PHOTO);
  const [maskBackground, setMaskBackground] = useState(true);
  const [firstCorner, setFirstCorner] = useState<{ x: number; y: number } | null>(null);
  const [layout, setLayout] = useState({ width: 0, height: 0 });
  const [photo, setPhoto] = useState({ width: 0, height: 0 });
  const [preview, setPreview] = useState<IsolationPreview | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [detected, setDetected] = useState<number[] | null>(check?.isolation.bbox ?? null);
  const abort = useRef<AbortController | null>(null);

  useEffect(() => {
    Image.getSize(uri, (width, height) => setPhoto({ width, height }), () => setPhoto({ width: 0, height: 0 }));
    setStep('idle'); setCrop(WHOLE_PHOTO); setPreview(null); setError(null); setFirstCorner(null);
    return () => abort.current?.abort();
  }, [uri]);
  useEffect(() => { if (check?.isolation.bbox) setDetected(check.isolation.bbox); }, [check]);

  const startSelection = async () => {
    setError(null); setPreview(null); setStep('select');
    if (!detected) {
      try {
        setLoading(true);
        const result = await checkPhoto(await loadSource(uri));
        setDetected(result.isolation.bbox ?? null);
        const suggested = cropFromDetection(result.isolation.bbox);
        if (suggested) setCrop(suggested);
      } catch {
        // Detection is optional; the user can still crop by hand.
      } finally { setLoading(false); }
    } else {
      const suggested = cropFromDetection(detected);
      if (suggested) setCrop(suggested);
    }
  };

  const onTap = (event: any) => {
    const { locationX, locationY } = event.nativeEvent || {};
    if (typeof locationX !== 'number' || typeof locationY !== 'number') return;
    const point = pointFromLayout({ x: locationX, y: locationY }, layout, photo);
    if (!point) return;
    if (!firstCorner) { setFirstCorner(point); return; }
    setCrop(cropFromCorners(firstCorner, point));
    setFirstCorner(null);
    setPreview(null);
  };

  const runPreview = async () => {
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setLoading(true); setError(null);
    try {
      const result = await previewIsolation(await loadSource(uri), { cropBox: isWholePhoto(crop) ? undefined : crop, maskBackground }, controller.signal);
      if (!controller.signal.aborted) { setPreview(result); setStep('preview'); }
    } catch (e: any) {
      if (!controller.signal.aborted) setError(e?.message || 'The isolation preview could not be produced.');
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  };

  const confirm = () => {
    setIsolationSelection(isWholePhoto(crop) ? undefined : crop, maskBackground);
    setIsolationMode('confirmed');
    setStep('confirmed');
  };

  const skip = () => { setIsolationMode('off'); setIsolationSelection(undefined, false); setStep('idle'); setPreview(null); };
  const adjust = () => { setStep('select'); setPreview(null); };
  const rect = step === 'select' || step === 'preview' ? rectInLayout(crop, layout, photo) : null;
  const update = (next: CropBox) => { setCrop(next); setPreview(null); };

  return (
    <View style={styles.panel} testID="isolation-panel">
      <Text style={styles.title}>Isolate the object (optional)</Text>
      <Text style={styles.text}>Your original photo is always kept. Isolation only changes the single image sent for 3D generation.</Text>
      {step === 'idle' ? (
        <View style={styles.actions}>
          <Pressable style={styles.btn} onPress={() => void startSelection()} accessibilityRole="button" testID="isolation-start"><Text style={styles.btnText}>Select the object</Text></Pressable>
          <Text style={styles.small}>{isolationMode === 'auto' ? 'Automatic isolation is on; generation stops if the outline is uncertain.' : 'Currently continuing without isolation.'}</Text>
        </View>
      ) : null}
      {step === 'select' || step === 'preview' ? (
        <View>
          <Text style={styles.text}>{step === 'select' ? (firstCorner ? 'Now tap the opposite corner of the object.' : 'Tap the top-left of the object, then the bottom-right. Or use the buttons to adjust the box.') : 'Review the preview below. Adjust the selection or confirm it.'}</Text>
          <Pressable onPress={step === 'select' ? onTap : undefined} onLayout={(e: LayoutChangeEvent) => setLayout({ width: e.nativeEvent.layout.width, height: e.nativeEvent.layout.height })} style={styles.frame} accessibilityRole="imagebutton" accessibilityLabel="Original photo; tap two corners to select the object" testID="isolation-photo">
            <Image source={{ uri }} style={styles.image} resizeMode="contain" />
            {rect ? <View pointerEvents="none" style={[styles.cropRect, { left: rect.left, top: rect.top, width: rect.width, height: rect.height }]} testID="isolation-crop-rect" /> : null}
            {firstCorner && rect ? <Text pointerEvents="none" style={styles.cornerHint}>Corner set</Text> : null}
          </Pressable>
          <Text style={styles.small} testID="isolation-crop-text">Selection: {describeCrop(crop)}</Text>
          {step === 'select' ? (
            <View>
              <View style={styles.actions}>
                <Pressable style={styles.btnSmall} onPress={() => update(scaleCrop(crop, STEP))} accessibilityRole="button" testID="isolation-grow"><Text style={styles.btnText}>Grow</Text></Pressable>
                <Pressable style={styles.btnSmall} onPress={() => update(scaleCrop(crop, -STEP))} accessibilityRole="button" testID="isolation-shrink"><Text style={styles.btnText}>Shrink</Text></Pressable>
                <Pressable style={styles.btnSmall} onPress={() => update(moveCrop(crop, -STEP, 0))} accessibilityRole="button" accessibilityLabel="Move left"><Text style={styles.btnText}>←</Text></Pressable>
                <Pressable style={styles.btnSmall} onPress={() => update(moveCrop(crop, STEP, 0))} accessibilityRole="button" accessibilityLabel="Move right"><Text style={styles.btnText}>→</Text></Pressable>
                <Pressable style={styles.btnSmall} onPress={() => update(moveCrop(crop, 0, -STEP))} accessibilityRole="button" accessibilityLabel="Move up"><Text style={styles.btnText}>↑</Text></Pressable>
                <Pressable style={styles.btnSmall} onPress={() => update(moveCrop(crop, 0, STEP))} accessibilityRole="button" accessibilityLabel="Move down"><Text style={styles.btnText}>↓</Text></Pressable>
                <Pressable style={styles.btnSmall} onPress={() => update(nudgeEdge(crop, 'bottom', STEP))} accessibilityRole="button" accessibilityLabel="Extend bottom"><Text style={styles.btnText}>Taller</Text></Pressable>
                <Pressable style={styles.btnSmall} onPress={() => update(nudgeEdge(crop, 'right', STEP))} accessibilityRole="button" accessibilityLabel="Extend right"><Text style={styles.btnText}>Wider</Text></Pressable>
              </View>
              <View style={styles.actions}>
                {detected ? <Pressable style={styles.btnSmall} onPress={() => { const d = cropFromDetection(detected); if (d) update(d); }} accessibilityRole="button" testID="isolation-use-detected"><Text style={styles.btnText}>Use detected outline</Text></Pressable> : null}
                <Pressable style={styles.btnSmall} onPress={() => update(WHOLE_PHOTO)} accessibilityRole="button" testID="isolation-whole"><Text style={styles.btnText}>Whole photo</Text></Pressable>
              </View>
              <Pressable onPress={() => { setMaskBackground(!maskBackground); setPreview(null); }} accessibilityRole="switch" accessibilityState={{ checked: maskBackground }} testID="isolation-mask-toggle"><Text style={styles.link}>{maskBackground ? '☑ Also neutralise the background inside the selection (when it can be separated)' : '☐ Keep the background inside the selection'}</Text></Pressable>
            </View>
          ) : null}
          {loading ? <View style={styles.row}><ActivityIndicator /><Text style={styles.text}>Preparing preview…</Text><Pressable onPress={() => { abort.current?.abort(); setLoading(false); }} accessibilityRole="button"><Text style={styles.link}>Cancel</Text></Pressable></View> : null}
          {error ? <Text style={styles.error} accessibilityRole="alert" testID="isolation-error">{error}</Text> : null}
          {preview ? (
            <View style={styles.card} testID="isolation-preview">
              <Text style={styles.cardTitle}>This is what will be reconstructed</Text>
              <Image source={{ uri: `data:image/png;base64,${preview.preview_png_base64}` }} style={styles.preview} accessibilityLabel="Isolated object preview" resizeMode="contain" />
              <Text style={styles.small}>{preview.isolation.output_dimensions[0]}×{preview.isolation.output_dimensions[1]} px · background {preview.isolation.mask_applied ? 'neutralised' : 'kept (plain crop)'}{preview.isolation.reasons.length ? ` · ${preview.isolation.reasons.join(' ')}` : ''}</Text>
              <Text style={styles.small}>{preview.note}</Text>
            </View>
          ) : null}
          <View style={styles.actions}>
            {step === 'select' ? <Pressable style={[styles.btn, loading && styles.disabled]} disabled={loading} onPress={() => void runPreview()} accessibilityRole="button" testID="isolation-preview-button"><Text style={styles.btnText}>Preview isolated object</Text></Pressable> : null}
            {step === 'preview' ? <Pressable style={styles.btnPrimary} onPress={confirm} accessibilityRole="button" testID="isolation-confirm"><Text style={styles.btnText}>Use this for 3D generation</Text></Pressable> : null}
            {step === 'preview' ? <Pressable style={styles.btnSmall} onPress={adjust} accessibilityRole="button" testID="isolation-adjust"><Text style={styles.btnText}>Adjust selection</Text></Pressable> : null}
            <Pressable style={styles.btnDark} onPress={skip} accessibilityRole="button" testID="isolation-skip"><Text style={styles.btnText}>Continue without isolation</Text></Pressable>
          </View>
        </View>
      ) : null}
      {step === 'confirmed' ? (
        <View style={styles.card} testID="isolation-confirmed">
          <Text style={styles.cardTitle}>Isolation confirmed</Text>
          <Text style={styles.text}>{isWholePhoto(crop) ? 'The detected outline will be used.' : `Selection: ${describeCrop(crop)}.`} {maskBackground ? 'Background will be neutralised where it can be separated.' : 'Background inside the selection is kept.'} Your original photo stays saved with the project.</Text>
          <View style={styles.actions}>
            <Pressable style={styles.btnSmall} onPress={adjust} accessibilityRole="button" testID="isolation-retry"><Text style={styles.btnText}>Change selection</Text></Pressable>
            <Pressable style={styles.btnDark} onPress={skip} accessibilityRole="button" testID="isolation-skip-confirmed"><Text style={styles.btnText}>Continue without isolation</Text></Pressable>
          </View>
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { backgroundColor: '#f1f3fa', borderRadius: 8, padding: 12, marginBottom: 14 },
  title: { fontWeight: '800', color: '#111', fontSize: 16 },
  text: { color: '#333', marginTop: 4, lineHeight: 20 },
  small: { color: '#666', fontSize: 12, marginTop: 4, lineHeight: 17 },
  error: { color: '#b00020', marginTop: 6 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 6 },
  link: { color: '#0a6c74', fontWeight: '700', paddingVertical: 10 },
  frame: { width: '100%', aspectRatio: 4 / 3, backgroundColor: '#ddd', borderRadius: 6, marginTop: 8, overflow: 'hidden' },
  image: { width: '100%', height: '100%' },
  cropRect: { position: 'absolute', borderWidth: 2, borderColor: '#22c55e', backgroundColor: 'rgba(34,197,94,0.12)' },
  cornerHint: { position: 'absolute', top: 6, left: 6, color: '#fff', backgroundColor: 'rgba(0,0,0,0.6)', paddingHorizontal: 6, borderRadius: 4, fontSize: 12 },
  card: { backgroundColor: '#fff', borderRadius: 8, padding: 10, marginTop: 10, borderWidth: 1, borderColor: '#dde1ee' },
  cardTitle: { fontWeight: '800', color: '#111' },
  preview: { width: '100%', height: 180, marginTop: 8, backgroundColor: '#ddd', borderRadius: 6 },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 8 },
  btn: { backgroundColor: '#5b5f97', paddingVertical: 12, paddingHorizontal: 12, borderRadius: 10, minHeight: 44, justifyContent: 'center' },
  btnPrimary: { backgroundColor: '#0a8f6a', paddingVertical: 12, paddingHorizontal: 12, borderRadius: 10, minHeight: 44, justifyContent: 'center' },
  btnSmall: { backgroundColor: '#5b5f97', paddingVertical: 10, paddingHorizontal: 12, borderRadius: 10, minHeight: 44, justifyContent: 'center' },
  btnDark: { backgroundColor: '#444', paddingVertical: 12, paddingHorizontal: 12, borderRadius: 10, minHeight: 44, justifyContent: 'center' },
  btnText: { color: '#fff', fontWeight: '800' },
  disabled: { opacity: 0.5 },
});
