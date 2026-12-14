import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { cleanupGeometry, fetchAnalysis, fetchQualityReport, fetchSelectionPreview, orientGeometry, type GeometryAnalysis, type QualityReport } from '../lib/intelligenceApi';
import { revisionFromResult } from '../lib/revisionFromResult';
import { useSnapStore } from '../lib/useSnapStore';

type Props = { onPreview: (blob: Blob | null) => void };
type Pending = null | { kind: 'remove' | 'keep' | 'recommended' | 'orient'; text: string; large?: boolean };

const CATEGORY_LABEL: Record<string, string> = {
  main_body: 'Main body', part: 'Separate part', probable_floating_debris: 'Probable floating debris',
  small_part_review: 'Small part (review)', degenerate_artifact: 'Degenerate artifact',
};

export function GeometryPanel({ onPreview }: Props) {
  const modelUrl = useSnapStore((s) => s.generatedModelUrl);
  const projectId = useSnapStore((s) => s.projectId);
  const authToken = useSnapStore((s) => s.authToken);
  const label = useSnapStore((s) => s.targetLabel);
  const modelHistory = useSnapStore((s) => s.modelHistory);
  const modelHistoryIndex = useSnapStore((s) => s.modelHistoryIndex);
  const applyModelRevision = useSnapStore((s) => s.applyModelRevision);
  const [open, setOpen] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [analysis, setAnalysis] = useState<GeometryAnalysis | null>(null);
  const [report, setReport] = useState<QualityReport | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [pending, setPending] = useState<Pending>(null);
  const abort = useRef<AbortController | null>(null);
  const submitting = useRef(false);
  const revisionId = modelHistory[modelHistoryIndex]?.revisionId;

  const load = useCallback(async () => {
    if (!modelUrl || !projectId || !authToken) return;
    abort.current?.abort();
    const controller = new AbortController();
    abort.current = controller;
    setLoading(true); setError(null); setSelected([]); setPending(null); onPreview(null);
    try {
      const [a, r] = await Promise.all([fetchAnalysis(modelUrl, controller.signal), fetchQualityReport(modelUrl, controller.signal)]);
      if (controller.signal.aborted) return;
      setAnalysis(a); setReport(r);
    } catch (e: any) {
      if (!controller.signal.aborted) setError(e?.message || 'Analysis failed.');
    } finally {
      if (!controller.signal.aborted) setLoading(false);
    }
  }, [modelUrl, projectId, authToken, onPreview]);

  useEffect(() => {
    if (open) void load();
    return () => abort.current?.abort();
  }, [open, load]);

  if (!modelUrl) return null;
  if (!projectId || !authToken) {
    return <View style={styles.panel}><Text style={styles.title}>Geometry check</Text><Text style={styles.text}>Sign in and open a saved project to analyse and clean up this model.</Text></View>;
  }

  const toggle = (id: string) => { setSelected((cur) => cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]); setPending(null); };

  const preview = async () => {
    if (!modelUrl || !selected.length) return;
    setBusy(true); setError(null);
    try { onPreview(await fetchSelectionPreview(modelUrl, { highlight: selected })); setMessage('Selected parts are highlighted in yellow.'); }
    catch (e: any) { setError(e?.message || 'Preview failed.'); }
    finally { setBusy(false); }
  };

  const confirm = async () => {
    if (!pending || !modelUrl || !projectId || submitting.current) return;
    submitting.current = true; setBusy(true); setError(null);
    try {
      const base = { label: label || 'Object', modelUrl, projectId, baseRevisionId: revisionId };
      const result = pending.kind === 'orient' && analysis
        ? await orientGeometry({ ...base, sourceUp: analysis.orientation.suggested_up })
        : await cleanupGeometry({ ...base, recommended: pending.kind === 'recommended', componentIds: pending.kind === 'recommended' ? [] : selected, action: pending.kind === 'keep' ? 'keep' : 'remove', allowLargeRemoval: !!pending.large });
      applyModelRevision(revisionFromResult(result));
      onPreview(null);
      setMessage(`${result.edit_summary || 'Applied.'} Use Undo in Edit model to revert.`);
    } catch (e: any) {
      setError(e?.message || 'The change could not be applied.');
    } finally { submitting.current = false; setBusy(false); setPending(null); }
  };

  const ask = (kind: 'remove' | 'keep' | 'recommended' | 'orient') => {
    if (!analysis) return;
    if (kind === 'recommended') return setPending({ kind, text: `Remove ${analysis.recommended_remove_ids.length} probable debris piece(s)? The original stays in your revision history.` });
    if (kind === 'orient') return setPending({ kind, text: `Rotate so ${analysis.orientation.suggested_up} points up, centre and place on the ground? Size is not changed.` });
    const share = analysis.components.filter((c) => selected.includes(c.id)).reduce((a, c) => a + (c.area_share || 0), 0);
    const removedShare = kind === 'remove' ? share : 1 - share;
    const large = removedShare > 0.5 || analysis.components.some((c) => selected.includes(c.id) && c.category === 'main_body' && kind === 'remove');
    setPending({ kind, large, text: `${kind === 'remove' ? 'Remove' : 'Keep only'} ${selected.length} selected part(s)?${large ? ' This affects most of the model.' : ''} You can undo it.` });
  };

  const integrity = analysis?.summary.integrity;
  return (
    <View style={styles.panel}>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={() => setOpen(!open)} style={styles.header}>
        <Text style={styles.title}>Geometry check &amp; cleanup</Text><Text style={styles.toggle}>{open ? 'Hide' : 'Analyse'}</Text>
      </Pressable>
      {open ? (
        <View>
          {loading ? <View style={styles.row}><ActivityIndicator color="#18c6d1" /><Text style={styles.text}>Analysing geometry…</Text><Pressable onPress={() => abort.current?.abort()} accessibilityRole="button"><Text style={styles.link}>Cancel</Text></Pressable></View> : null}
          {error ? <View><Text style={styles.error} accessibilityRole="alert">{error}</Text><Pressable style={styles.btn} onPress={() => void load()}><Text style={styles.btnText}>Retry</Text></Pressable></View> : null}
          {message ? <Text style={styles.ok}>{message}</Text> : null}
          {analysis ? (
            <View>
              <Text style={styles.text}>{analysis.summary.component_count} connected part(s) · {analysis.summary.faces.toLocaleString()} faces · {integrity?.watertight ? 'watertight' : 'not watertight'}</Text>
              {analysis.recommendations.map((r, i) => <Text key={i} style={styles.text}>• {r.reason}</Text>)}
              {report ? (
                <View style={styles.card}>
                  <Text style={styles.cardTitle}>Quality report</Text>
                  <Text style={styles.text}>Reconstruction confidence: not measured. Photo checks are heuristics only.</Text>
                  <Text style={styles.text}>Watertight is not the same as printable; wall thickness and dimensional fidelity are not measured.</Text>
                  {report.next_actions.map((a, i) => <Text key={i} style={styles.text}>→ {a}</Text>)}
                </View>
              ) : null}
              {analysis.recommended_remove_ids.length ? <Pressable style={styles.btn} disabled={busy} onPress={() => ask('recommended')} accessibilityRole="button"><Text style={styles.btnText}>Recommended cleanup ({analysis.recommended_remove_ids.length})</Text></Pressable> : null}
              {analysis.orientation.status !== 'upright' ? (
                <View style={styles.card}>
                  <Text style={styles.cardTitle}>Orientation</Text>
                  <Text style={styles.text}>{analysis.orientation.status === 'ambiguous' ? 'Orientation is ambiguous; no automatic change is suggested. ' : ''}{analysis.orientation.reason}</Text>
                  {analysis.orientation.status === 'rotation_suggested' ? <Pressable style={styles.btn} disabled={busy} onPress={() => ask('orient')} accessibilityRole="button"><Text style={styles.btnText}>Review orientation fix</Text></Pressable> : null}
                </View>
              ) : null}
              <Pressable onPress={() => setAdvanced(!advanced)} accessibilityRole="button" accessibilityState={{ expanded: advanced }}><Text style={styles.link}>{advanced ? 'Hide parts' : 'Show parts & details'}</Text></Pressable>
              {advanced ? (
                <View>
                  {analysis.components.map((c) => {
                    const on = selected.includes(c.id);
                    return (
                      <Pressable key={c.id} style={[styles.part, on && styles.partOn]} onPress={() => toggle(c.id)} accessibilityRole="checkbox" accessibilityState={{ checked: on }} accessibilityLabel={`${CATEGORY_LABEL[c.category] || c.category} ${c.id}`}>
                        <Text style={styles.partTitle}>{on ? '☑' : '☐'} {CATEGORY_LABEL[c.category] || c.category} · {c.id}</Text>
                        <Text style={styles.text}>{c.faces.toLocaleString()} faces{c.area_share != null ? ` · ${(c.area_share * 100).toFixed(1)}% of surface` : ''}{c.separation != null ? ` · gap ${c.separation.toFixed(3)}` : ''}</Text>
                        {c.reasons.map((r, i) => <Text key={i} style={styles.small}>{r}</Text>)}
                      </Pressable>
                    );
                  })}
                  {analysis.components_truncated ? <Text style={styles.small}>Only the first 100 parts are listed.</Text> : null}
                  <View style={styles.actions}>
                    <Pressable style={[styles.btn, !selected.length && styles.disabled]} disabled={!selected.length || busy} onPress={() => void preview()} accessibilityRole="button"><Text style={styles.btnText}>Highlight</Text></Pressable>
                    <Pressable style={[styles.btnWarn, !selected.length && styles.disabled]} disabled={!selected.length || busy} onPress={() => ask('remove')} accessibilityRole="button"><Text style={styles.btnText}>Remove selected</Text></Pressable>
                    <Pressable style={[styles.btn, !selected.length && styles.disabled]} disabled={!selected.length || busy} onPress={() => ask('keep')} accessibilityRole="button"><Text style={styles.btnText}>Keep only selected</Text></Pressable>
                  </View>
                </View>
              ) : null}
              {pending ? (
                <View style={styles.card} accessibilityRole="alert">
                  <Text style={styles.text}>{pending.text}</Text>
                  <View style={styles.actions}>
                    <Pressable style={styles.btnWarn} disabled={busy} onPress={() => void confirm()} accessibilityRole="button"><Text style={styles.btnText}>{busy ? 'Applying…' : 'Confirm'}</Text></Pressable>
                    <Pressable style={styles.btn} disabled={busy} onPress={() => setPending(null)} accessibilityRole="button"><Text style={styles.btnText}>Cancel</Text></Pressable>
                  </View>
                </View>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  panel: { width: '100%', maxWidth: 420, backgroundColor: '#141b34', borderRadius: 8, padding: 14, marginTop: 16 },
  header: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', minHeight: 44 },
  title: { color: '#fff', fontSize: 18, fontWeight: '800' },
  toggle: { color: '#18c6d1', fontWeight: '800' },
  text: { color: '#c8d0e7', fontSize: 14, lineHeight: 20, marginTop: 4 },
  small: { color: '#9aa4c4', fontSize: 13, lineHeight: 18 },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, marginTop: 8 },
  link: { color: '#18c6d1', fontWeight: '700', paddingVertical: 12 },
  error: { color: '#ff9a9a', marginTop: 8 },
  ok: { color: '#8be8a8', marginTop: 8 },
  card: { backgroundColor: '#1d2646', borderRadius: 8, padding: 10, marginTop: 10 },
  cardTitle: { color: '#fff', fontWeight: '800' },
  part: { borderWidth: 1, borderColor: '#2c3760', borderRadius: 8, padding: 10, marginTop: 8, minHeight: 44 },
  partOn: { borderColor: '#f5d442', backgroundColor: '#242b4c' },
  partTitle: { color: '#fff', fontWeight: '700' },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8, marginTop: 10 },
  btn: { backgroundColor: '#18c6d1', paddingVertical: 12, paddingHorizontal: 14, borderRadius: 10, marginTop: 8, minHeight: 44, justifyContent: 'center' },
  btnWarn: { backgroundColor: '#c2453d', paddingVertical: 12, paddingHorizontal: 14, borderRadius: 10, marginTop: 8, minHeight: 44, justifyContent: 'center' },
  btnText: { color: '#fff', fontWeight: '800' },
  disabled: { opacity: 0.45 },
});
