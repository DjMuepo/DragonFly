import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, View } from 'react-native';
import { cleanupGeometry, fetchAnalysis, fetchCleanupPlan, fetchQualityReport, fetchSelectionPreview, orientGeometry, type CleanupPlan, type GeometryAnalysis, type QualityReport } from '../lib/intelligenceApi';
import { revisionFromResult } from '../lib/revisionFromResult';
import { useSnapStore } from '../lib/useSnapStore';

type Props = { onPreview: (blob: Blob | null) => void };
type PendingKind = 'remove' | 'keep' | 'recommended' | 'orient' | 'standardize';
type Pending = { kind: PendingKind; text: string; large?: boolean; plan?: CleanupPlan; view: 'result' | 'original' };

const CATEGORY_LABEL: Record<string, string> = {
  main_body: 'Main body', part: 'Separate part', probable_floating_debris: 'Probable floating debris',
  small_part_review: 'Small part (review)', degenerate_artifact: 'Degenerate artifact',
};

export function formatDimensions(dims: { width: number; height: number; depth: number } | null | undefined, unit: string): string | null {
  if (!dims) return null;
  return `W ${dims.width} × D ${dims.depth} × H ${dims.height} ${unit}`;
}

export function GeometryPanel({ onPreview }: Props) {
  const modelUrl = useSnapStore((s) => s.generatedModelUrl);
  const projectId = useSnapStore((s) => s.projectId);
  const authToken = useSnapStore((s) => s.authToken);
  const label = useSnapStore((s) => s.targetLabel);
  const modelHistory = useSnapStore((s) => s.modelHistory);
  const modelHistoryIndex = useSnapStore((s) => s.modelHistoryIndex);
  const applyModelRevision = useSnapStore((s) => s.applyModelRevision);
  const undoModelEdit = useSnapStore((s) => s.undoModelEdit);
  const [open, setOpen] = useState(false);
  const [advanced, setAdvanced] = useState(false);
  const [analysis, setAnalysis] = useState<GeometryAnalysis | null>(null);
  const [report, setReport] = useState<QualityReport | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [showFlagged, setShowFlagged] = useState(true);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [highlighting, setHighlighting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [applied, setApplied] = useState(false);
  const [pending, setPending] = useState<Pending | null>(null);
  const abort = useRef<AbortController | null>(null);
  const highlightAbort = useRef<AbortController | null>(null);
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
    return () => { abort.current?.abort(); highlightAbort.current?.abort(); };
  }, [open, load]);

  // Selected parts (yellow) and flagged debris (orange) are painted in the real 3D viewer, not only in the list.
  useEffect(() => {
    if (!open || !analysis || !modelUrl || pending) return;
    const flagged = showFlagged && analysis.recommended_remove_ids.length > 0;
    if (!selected.length && !flagged) { onPreview(null); return; }
    highlightAbort.current?.abort();
    const controller = new AbortController();
    highlightAbort.current = controller;
    const timer = setTimeout(async () => {
      setHighlighting(true);
      try {
        const blob = await fetchSelectionPreview(modelUrl, { highlight: selected, flagged }, controller.signal);
        if (!controller.signal.aborted) onPreview(blob);
      } catch (e: any) {
        if (!controller.signal.aborted) setError(e?.message || 'Highlight preview failed.');
      } finally {
        if (!controller.signal.aborted) setHighlighting(false);
      }
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); };
  }, [open, analysis, modelUrl, selected, showFlagged, pending, onPreview]);

  if (!modelUrl) return null;
  if (!projectId || !authToken) {
    return <View style={styles.panel}><Text style={styles.title}>Geometry check</Text><Text style={styles.text}>Sign in and open a saved project to analyse and clean up this model.</Text></View>;
  }

  const toggle = (id: string) => { setSelected((cur) => cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]); setPending(null); setMessage(null); setApplied(false); };

  const showPendingView = async (next: Pending, view: 'result' | 'original') => {
    if (!modelUrl) return;
    setPending({ ...next, view });
    if (view === 'original' || !next.plan) { onPreview(null); return; }
    try {
      const removeIds = next.plan.removed_component_ids;
      onPreview(await fetchSelectionPreview(modelUrl, { mode: 'result', remove: removeIds }));
    } catch (e: any) { setError(e?.message || 'Removal preview failed.'); }
  };

  const ask = async (kind: PendingKind) => {
    if (!analysis || !modelUrl) return;
    setError(null); setMessage(null); setApplied(false);
    if (kind === 'orient') return setPending({ kind, view: 'original', text: `Rotate so ${analysis.orientation.suggested_up} points up, centre and place on the ground? Size is not changed.` });
    if (kind === 'standardize') return setPending({ kind, view: 'original', text: 'Rotate the legacy Z-up axes so Z becomes up (Y), centre and place on the ground? Size and calibration are not changed; height, width and depth commands will then match the viewer.' });
    setBusy(true);
    try {
      const plan = await fetchCleanupPlan(modelUrl, kind === 'recommended' ? { recommended: true } : kind === 'keep' ? { keep: selected } : { remove: selected });
      const count = plan.removed_component_ids.length;
      const text = kind === 'recommended' ? `Remove ${count} probable debris piece(s)?` : kind === 'keep' ? `Keep only ${selected.length} selected part(s) and remove ${count} other(s)?` : `Remove ${count} selected part(s)?`;
      await showPendingView({ kind, text, large: plan.requires_large_removal_confirmation, plan, view: 'result' }, 'result');
    } catch (e: any) {
      setError(e?.message || 'The cleanup could not be planned.');
    } finally { setBusy(false); }
  };

  const confirm = async () => {
    if (!pending || !modelUrl || !projectId || submitting.current) return;
    submitting.current = true; setBusy(true); setError(null);
    try {
      const base = { label: label || 'Object', modelUrl, projectId, baseRevisionId: revisionId };
      const result = pending.kind === 'orient' && analysis
        ? await orientGeometry({ ...base, sourceUp: analysis.orientation.suggested_up })
        : pending.kind === 'standardize'
          ? await orientGeometry({ ...base, sourceUp: '+z' })
          : await cleanupGeometry({ ...base, recommended: pending.kind === 'recommended', componentIds: pending.kind === 'recommended' ? [] : selected, action: pending.kind === 'keep' ? 'keep' : 'remove', allowLargeRemoval: !!pending.large });
      applyModelRevision(revisionFromResult(result));
      onPreview(null);
      setSelected([]);
      setApplied(true);
      const change = (result.validation as any)?.dimension_change;
      setMessage(`${result.edit_summary || 'Applied.'}${change?.changed ? '' : ' Overall measured size is unchanged.'} The previous revision is kept.`);
    } catch (e: any) {
      setError(e?.message || 'The change could not be applied.');
    } finally { submitting.current = false; setBusy(false); setPending(null); }
  };

  const cancelPending = () => { setPending(null); onPreview(null); };
  const integrity = analysis?.summary.integrity;
  const frame = analysis?.axis_frame;
  const legacy = frame?.convention === 'legacy_z_up';
  const dims = analysis ? formatDimensions(analysis.summary.labelled_dimensions_mm ?? null, 'mm') || formatDimensions(analysis.summary.labelled_extents ?? null, 'model units') : null;
  return (
    <View style={styles.panel} testID="geometry-panel">
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={() => setOpen(!open)} style={styles.header} testID="geometry-toggle">
        <Text style={styles.title}>Geometry check &amp; cleanup</Text><Text style={styles.toggle}>{open ? 'Hide' : 'Analyse'}</Text>
      </Pressable>
      {open ? (
        <View>
          {loading ? <View style={styles.row}><ActivityIndicator color="#18c6d1" /><Text style={styles.text}>Analysing geometry…</Text><Pressable onPress={() => abort.current?.abort()} accessibilityRole="button"><Text style={styles.link}>Cancel</Text></Pressable></View> : null}
          {error ? <View><Text style={styles.error} accessibilityRole="alert" testID="geometry-error">{error}</Text><Pressable style={styles.btn} onPress={() => void load()} testID="geometry-retry"><Text style={styles.btnText}>Retry</Text></Pressable></View> : null}
          {message ? <Text style={styles.ok} testID="geometry-message">{message}</Text> : null}
          {applied ? <View style={styles.actions}><Pressable style={styles.btn} onPress={() => { undoModelEdit(); setApplied(false); setMessage('Restored the previous revision.'); }} accessibilityRole="button" testID="geometry-undo"><Text style={styles.btnText}>Undo this change</Text></Pressable><Pressable style={styles.btn} onPress={() => void load()} accessibilityRole="button" testID="geometry-reanalyse"><Text style={styles.btnText}>Re-analyse</Text></Pressable></View> : null}
          {analysis ? (
            <View>
              <Text style={styles.text} testID="geometry-summary">{analysis.summary.component_count} connected part(s) · {analysis.summary.faces.toLocaleString()} faces · {integrity?.watertight ? 'watertight' : 'not watertight'}</Text>
              {dims ? <Text style={styles.text} testID="geometry-dimensions">{dims}{analysis.summary.scale_status !== 'calibrated' ? ' (not calibrated)' : ''}</Text> : null}
              {frame ? <Text style={styles.small} testID="geometry-axis-frame">Axes: {legacy ? 'legacy Z-up (height = Z)' : 'standard Y-up (height = Y, as shown in the viewer)'}</Text> : null}
              {legacy ? (
                <View style={styles.card} testID="geometry-legacy-axes">
                  <Text style={styles.cardTitle}>Legacy axes</Text>
                  <Text style={styles.text}>This model was calibrated before the axes were unified, so its calibration is kept as-is with Z as height. Standardize the axes to make height, width and depth match the viewer. Nothing is rescaled.</Text>
                  <Pressable style={styles.btn} disabled={busy} onPress={() => void ask('standardize')} accessibilityRole="button" testID="geometry-standardize"><Text style={styles.btnText}>Standardize axes</Text></Pressable>
                </View>
              ) : null}
              {analysis.recommendations.map((r, i) => <Text key={i} style={styles.text}>• {r.reason}</Text>)}
              {report ? (
                <View style={styles.card}>
                  <Text style={styles.cardTitle}>Quality report</Text>
                  <Text style={styles.text}>Reconstruction confidence: not measured. Photo checks are heuristics only.</Text>
                  <Text style={styles.text}>Watertight is not the same as printable; wall thickness and dimensional fidelity are not measured.</Text>
                  {report.next_actions.map((a, i) => <Text key={i} style={styles.text}>→ {a}</Text>)}
                </View>
              ) : null}
              {analysis.recommended_remove_ids.length ? (
                <View>
                  <Pressable style={styles.btn} disabled={busy} onPress={() => void ask('recommended')} accessibilityRole="button" testID="geometry-recommended"><Text style={styles.btnText}>Preview recommended cleanup ({analysis.recommended_remove_ids.length})</Text></Pressable>
                  <Pressable onPress={() => setShowFlagged(!showFlagged)} accessibilityRole="switch" accessibilityState={{ checked: showFlagged }} testID="geometry-show-flagged"><Text style={styles.link}>{showFlagged ? 'Flagged parts are shown in orange in the viewer (tap to hide)' : 'Show flagged parts in orange'}</Text></Pressable>
                </View>
              ) : null}
              {analysis.orientation.status !== 'upright' ? (
                <View style={styles.card}>
                  <Text style={styles.cardTitle}>Orientation</Text>
                  <Text style={styles.text}>{analysis.orientation.status === 'ambiguous' ? 'Orientation is ambiguous; no automatic change is suggested. ' : ''}{analysis.orientation.reason}</Text>
                  {analysis.orientation.status === 'rotation_suggested' ? <Pressable style={styles.btn} disabled={busy} onPress={() => void ask('orient')} accessibilityRole="button" testID="geometry-orient"><Text style={styles.btnText}>Review orientation fix</Text></Pressable> : null}
                </View>
              ) : null}
              <Pressable onPress={() => setAdvanced(!advanced)} accessibilityRole="button" accessibilityState={{ expanded: advanced }} testID="geometry-parts-toggle"><Text style={styles.link}>{advanced ? 'Hide parts' : 'Show parts & details'}</Text></Pressable>
              {advanced ? (
                <View>
                  <Text style={styles.small}>{highlighting ? 'Updating viewer highlight…' : selected.length ? `${selected.length} selected part(s) are highlighted in yellow in the viewer.` : 'Select parts to highlight them in yellow in the viewer.'}</Text>
                  {analysis.components.map((c) => {
                    const on = selected.includes(c.id);
                    return (
                      <Pressable key={c.id} style={[styles.part, on && styles.partOn]} onPress={() => toggle(c.id)} accessibilityRole="checkbox" accessibilityState={{ checked: on }} accessibilityLabel={`${CATEGORY_LABEL[c.category] || c.category} ${c.id}`} testID={`geometry-part-${c.id}`}>
                        <Text style={styles.partTitle}>{on ? '☑' : '☐'} {CATEGORY_LABEL[c.category] || c.category} · {c.id}</Text>
                        <Text style={styles.text}>{c.faces.toLocaleString()} faces{c.area_share != null ? ` · ${(c.area_share * 100).toFixed(1)}% of surface` : ''}{c.separation != null ? ` · gap ${c.separation.toFixed(3)}` : ''}</Text>
                        {c.reasons.map((r, i) => <Text key={i} style={styles.small}>{r}</Text>)}
                      </Pressable>
                    );
                  })}
                  {analysis.components_truncated ? <Text style={styles.small}>Only the first 100 parts are listed.</Text> : null}
                  <View style={styles.actions}>
                    <Pressable style={[styles.btnWarn, !selected.length && styles.disabled]} disabled={!selected.length || busy} onPress={() => void ask('remove')} accessibilityRole="button" testID="geometry-remove-selected"><Text style={styles.btnText}>Preview removal</Text></Pressable>
                    <Pressable style={[styles.btn, !selected.length && styles.disabled]} disabled={!selected.length || busy} onPress={() => void ask('keep')} accessibilityRole="button" testID="geometry-keep-selected"><Text style={styles.btnText}>Keep only selected</Text></Pressable>
                    <Pressable style={[styles.btn, !selected.length && styles.disabled]} disabled={!selected.length} onPress={() => setSelected([])} accessibilityRole="button" testID="geometry-clear-selection"><Text style={styles.btnText}>Clear selection</Text></Pressable>
                  </View>
                </View>
              ) : null}
              {pending ? (
                <View style={styles.card} accessibilityRole="alert" testID="geometry-pending">
                  <Text style={styles.text}>{pending.text}</Text>
                  {pending.plan ? (
                    <View>
                      <Text style={styles.small}>{pending.plan.removed_faces.toLocaleString()} faces ({(pending.plan.removed_face_share * 100).toFixed(1)}% of the surface) would be removed; {pending.plan.kept_faces.toLocaleString()} faces stay.</Text>
                      <Text style={styles.small}>Size before: {formatDimensions(pending.plan.dimension_change.before, pending.plan.dimension_change.unit)}</Text>
                      <Text style={styles.small}>Size after: {formatDimensions(pending.plan.dimension_change.after, pending.plan.dimension_change.unit)}</Text>
                      {pending.plan.dimension_change.warning ? <Text style={styles.warn} testID="geometry-dimension-warning">⚠ {pending.plan.dimension_change.warning}</Text> : <Text style={styles.small}>Overall measured size does not change.</Text>}
                      {pending.large ? <Text style={styles.warn}>⚠ This removes the main body or more than half of the model.</Text> : null}
                      <Text style={styles.small}>The viewer shows {pending.view === 'result' ? 'the result after cleanup' : 'the current model'}. The original revision stays in your history and can be restored with Undo or Reset.</Text>
                      <Pressable onPress={() => void showPendingView(pending, pending.view === 'result' ? 'original' : 'result')} accessibilityRole="button" testID="geometry-pending-view"><Text style={styles.link}>{pending.view === 'result' ? 'Show current model' : 'Show result preview'}</Text></Pressable>
                    </View>
                  ) : null}
                  <View style={styles.actions}>
                    <Pressable style={styles.btnWarn} disabled={busy} onPress={() => void confirm()} accessibilityRole="button" testID="geometry-confirm"><Text style={styles.btnText}>{busy ? 'Applying…' : 'Confirm'}</Text></Pressable>
                    <Pressable style={styles.btn} disabled={busy} onPress={cancelPending} accessibilityRole="button" testID="geometry-cancel"><Text style={styles.btnText}>Cancel</Text></Pressable>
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
  small: { color: '#9aa4c4', fontSize: 13, lineHeight: 18, marginTop: 2 },
  warn: { color: '#ffcf70', fontSize: 14, lineHeight: 20, marginTop: 6 },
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
