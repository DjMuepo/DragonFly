import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Platform, Pressable, StyleSheet, Text, View } from 'react-native';
import { cleanupGeometry, fetchAnalysis, fetchCleanupPlan, fetchQualityReport, fetchSelectionPreview, orientGeometry, type CleanupPlan, type GeometryAnalysis, type QualityReport } from '../lib/intelligenceApi';
import { sameScope, snapshotCleanup, previewSelection, cleanupPayload, canConfirmPreview, type CleanupSnapshot, type GeometryScope, type PreviewStatus, type PreviewViewerStatus } from '../lib/cleanupSafety';
import { GEOMETRY_PRIORITY, geometryQueue, isAbortError, type RetryInfo } from '../lib/geometryQueue';
import { VIEWER_PICK_EVENT, componentIdFromPick, type ViewerPickDetail } from '../lib/componentPick';
import { revisionFromResult } from '../lib/revisionFromResult';
import { useSnapStore } from '../lib/useSnapStore';
import { PrecisionThicknessPanel } from './PrecisionThicknessPanel';
import { RegionEditPanel } from './RegionEditPanel';

type Props = { onPreview: (blob: Blob | null, status?: (state: PreviewViewerStatus) => void) => void };
type PendingKind = 'remove' | 'keep' | 'recommended' | 'orient' | 'standardize';
type Pending = { id: number; scope: GeometryScope; scopeKey: string; kind: PendingKind; text: string; large?: boolean; plan?: CleanupPlan; snapshot?: CleanupSnapshot; sourceUp?: string; view: 'result' | 'original'; status: PreviewStatus };
function liveScope(): GeometryScope | null {
  const state = useSnapStore.getState();
  const revisionId = state.modelHistory[state.modelHistoryIndex]?.revisionId;
  return state.projectId && state.generatedModelUrl && revisionId ? { projectId: state.projectId, modelUrl: state.generatedModelUrl, revisionId } : null;
}
type ReportStatus = 'idle' | 'loading' | 'ready' | 'error';

const CATEGORY_LABEL: Record<string, string> = {
  main_body: 'Main body', part: 'Separate part', probable_floating_debris: 'Probable floating debris',
  small_part_review: 'Small part (review)', degenerate_artifact: 'Degenerate artifact',
};

export function formatDimensions(dims: { width: number; height: number; depth: number } | null | undefined, unit: string): string | null {
  if (!dims) return null;
  return `W ${dims.width} × D ${dims.depth} × H ${dims.height} ${unit}`;
}

export function retryNoticeText(info: RetryInfo): string {
  const seconds = Math.max(1, Math.round(info.delayMs / 1000));
  return `The server is busy with another geometry task. Retrying in ${seconds} s (attempt ${info.attempt + 1})…`;
}

const errorText = (e: unknown, fallback: string): string => { const m = e && typeof e === 'object' ? (e as { message?: unknown }).message : undefined; return typeof m === 'string' && m ? m : fallback; };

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
  const [partsOpen, setPartsOpen] = useState<boolean | null>(null);
  const [analysisRecord, setAnalysis] = useState<{ scopeKey: string; value: GeometryAnalysis } | null>(null);
  const [report, setReport] = useState<QualityReport | null>(null);
  const [reportStatus, setReportStatus] = useState<ReportStatus>('idle');
  const [reportError, setReportError] = useState<string | null>(null);
  const [selected, setSelected] = useState<string[]>([]);
  const [showFlagged, setShowFlagged] = useState(true);
  const [loading, setLoading] = useState(false);
  const [retryNotice, setRetryNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const modelMutation = useSnapStore(s => s.modelMutation);
  const [highlighting, setHighlighting] = useState(false);
  const [highlightError, setHighlightError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [applied, setApplied] = useState(false);
  const [pendingState, setPendingState] = useState<Pending | null>(null);
  const pendingRef = useRef<Pending | null>(null);
  const pendingSeq = useRef(0);
  const setPending = useCallback((next: Pending | null) => { pendingRef.current = next; setPendingState(next); }, []);
  const [lastPick, setLastPick] = useState<string | null>(null);
  const abort = useRef<AbortController | null>(null);
  const loadSeq = useRef(0);
  const pendingAbort = useRef<AbortController | null>(null);
  const submitting = useRef(false);
  const revisionId = modelHistory[modelHistoryIndex]?.revisionId;
  const scopeKey = JSON.stringify([projectId, modelUrl, revisionId, authToken]);
  const analysis = analysisRecord?.scopeKey === scopeKey ? analysisRecord.value : null;
  const pending = pendingState?.scopeKey === scopeKey ? pendingState : null;
  const scopeCurrent = useCallback((scope: GeometryScope) => sameScope(scope, liveScope()) && useSnapStore.getState().authToken === authToken, [authToken]);

  // Invalidate even an in-flight plan/preview, not just the visible card.
  const invalidatePending = useCallback(() => {
    ++pendingSeq.current;
    pendingAbort.current?.abort();
    pendingAbort.current = null;
    setPending(null);
    setRetryNotice(null);
    setHighlightError(null);
    if (!submitting.current) setBusy(false);
    onPreview(null);
  }, [onPreview, setPending]);

  // Store subscriptions invalidate a pending plan immediately even if a model changes away and back before React renders.
  useEffect(() => useSnapStore.subscribe((next, previous) => {
    if (next.projectId !== previous.projectId || next.generatedModelUrl !== previous.generatedModelUrl ||
        next.authToken !== previous.authToken || next.modelHistory[next.modelHistoryIndex]?.revisionId !== previous.modelHistory[previous.modelHistoryIndex]?.revisionId) {
      ++loadSeq.current;
      abort.current?.abort();
      invalidatePending();
      setAnalysis(null);
    }
  }), [invalidatePending]);

  // Analysis first (renders as soon as it arrives); the quality report follows on its own and may fail independently.
  const load = useCallback(() => {
    if (!modelUrl || !projectId || !authToken) return;
    abort.current?.abort();
    invalidatePending();
    setAnalysis(null);
    const controller = new AbortController();
    abort.current = controller;
    const seq = ++loadSeq.current;
    const current = () => { const state = useSnapStore.getState(); return loadSeq.current === seq && !controller.signal.aborted && state.authToken === authToken && state.projectId === projectId && state.generatedModelUrl === modelUrl && state.modelHistory[state.modelHistoryIndex]?.revisionId === revisionId; };
    setLoading(true); setError(null); setRetryNotice(null); setHighlightError(null); setSelected([]); setPartsOpen(null); setLastPick(null);
    setReport(null); setReportStatus('loading'); setReportError(null);
    onPreview(null);
    const onRetry = (info: RetryInfo) => { if (current() && !controller.signal.aborted) setRetryNotice(retryNoticeText(info)); };
    void (async () => {
      try {
        const a = await geometryQueue.enqueue({ key: `analysis:${modelUrl}`, lane: 'analysis', priority: GEOMETRY_PRIORITY.analysis, signal: controller.signal, run: (signal) => fetchAnalysis(modelUrl, signal), onRetry });
        if (!current()) return;
        if (revisionId && a.revision_id !== revisionId) throw new Error('The model revision has changed. Reopen the saved project.');
        setAnalysis({ scopeKey, value: a }); setRetryNotice(null); setLoading(false);
      } catch (e) {
        if (!current()) return;
        setLoading(false); setRetryNotice(null);
        if (!isAbortError(e) && !controller.signal.aborted) setError(errorText(e, 'Analysis failed.'));
        setReportStatus('idle');
        return;
      }
      try {
        const r = await geometryQueue.enqueue({ key: `report:${modelUrl}`, lane: 'report', priority: GEOMETRY_PRIORITY.report, signal: controller.signal, run: (signal) => fetchQualityReport(modelUrl, signal) });
        if (!current()) return;
        setReport(r); setReportStatus('ready');
      } catch (e) {
        if (!current()) return;
        if (isAbortError(e) || controller.signal.aborted) { setReportStatus('idle'); return; }
        setReportStatus('error'); setReportError(errorText(e, 'The quality report could not be loaded.'));
      }
    })();
  }, [modelUrl, projectId, revisionId, authToken, scopeKey, invalidatePending, onPreview]);

  const retryReport = useCallback(() => {
    if (!modelUrl) return;
    if (!abort.current || abort.current.signal.aborted) abort.current = new AbortController();
    const controller = abort.current;
    const seq = loadSeq.current;
    setReportStatus('loading'); setReportError(null);
    geometryQueue.enqueue({ key: `report:${modelUrl}`, lane: 'report', priority: GEOMETRY_PRIORITY.report, signal: controller.signal, run: (signal) => fetchQualityReport(modelUrl, signal) })
      .then((r) => { if (loadSeq.current === seq && !controller.signal.aborted) { setReport(r); setReportStatus('ready'); } })
      .catch((e) => { if (loadSeq.current !== seq || isAbortError(e)) return; setReportStatus('error'); setReportError(errorText(e, 'The quality report could not be loaded.')); });
  }, [modelUrl]);

  const cancelLoad = () => {
    ++loadSeq.current;
    abort.current?.abort();
    setLoading(false); setRetryNotice(null);
    setReportStatus((s) => (s === 'loading' ? 'idle' : s));
  };

  useEffect(() => {
    if (open) load();
    return () => { ++loadSeq.current; ++pendingSeq.current; abort.current?.abort(); pendingAbort.current?.abort(); pendingRef.current = null; onPreview(null); };
  }, [open, load, onPreview]);

  // Overlay in the real 3D viewer: selected = yellow, flagged debris = orange. Also requested whenever the parts list
  // is open so each part has its own named node and taps in the viewer can be mapped back to a part.
  const partsVisible = partsOpen ?? ((analysis?.summary.component_count ?? 0) > 1);
  useEffect(() => {
    if (!open || !analysis || !modelUrl || pending || busy) return;
    const flagged = showFlagged && analysis.recommended_remove_ids.length > 0;
    const pickable = partsVisible && analysis.summary.component_count > 1;
    if (!selected.length && !flagged && !pickable) { onPreview(null); return; }
    const controller = new AbortController();
    const current = () => {
      const state = useSnapStore.getState();
      return !controller.signal.aborted && state.generatedModelUrl === modelUrl && state.projectId === projectId && state.authToken === authToken && state.modelHistory[state.modelHistoryIndex]?.revisionId === revisionId && !pendingRef.current;
    };
    const key = `overlay:${modelUrl}:${[...selected].sort().join(',')}:${flagged}`;
    const timer = setTimeout(() => {
      setHighlighting(true); setHighlightError(null);
      geometryQueue.enqueue({ key, lane: 'overlay', supersede: true, priority: GEOMETRY_PRIORITY.overlay, signal: controller.signal, run: (signal) => fetchSelectionPreview(modelUrl, { highlight: selected, flagged }, signal) })
        .then((blob) => { if (current()) onPreview(blob); })
        .catch((e) => { if (!controller.signal.aborted && !isAbortError(e)) setHighlightError(errorText(e, 'Highlight preview failed.')); })
        .finally(() => { if (!controller.signal.aborted) setHighlighting(false); });
    }, 250);
    return () => { clearTimeout(timer); controller.abort(); setHighlighting(false); };
  }, [open, analysis, modelUrl, projectId, authToken, revisionId, selected, showFlagged, pending, busy, partsVisible, onPreview]);

  const toggle = useCallback((id: string) => {
    if (submitting.current) return;
    invalidatePending();
    setSelected((cur) => cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]);
    setMessage(null); setApplied(false);
  }, [invalidatePending]);
  const clearSelection = () => {
    if (submitting.current) return;
    invalidatePending();
    setSelected([]); setLastPick(null);
  };

  // Direct selection by tapping a part in the viewer (web). Only parts of the current analysis are accepted.
  useEffect(() => {
    if (!open || !analysis || pending || Platform.OS !== 'web' || typeof window === 'undefined') return;
    const ids = analysis.components.map((c) => c.id);
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<ViewerPickDetail>).detail;
      const id = componentIdFromPick(detail?.name, ids);
      if (!id || submitting.current || pendingRef.current) return;
      setLastPick(id); setPartsOpen(true); toggle(id);
    };
    window.addEventListener(VIEWER_PICK_EVENT, handler);
    return () => window.removeEventListener(VIEWER_PICK_EVENT, handler);
  }, [open, analysis, pending, toggle]);

  if (!modelUrl) return null;
  if (!projectId || !authToken) {
    return <View style={styles.panel}><Text style={styles.title}>Geometry check</Text><Text style={styles.text}>Sign in and open a saved project to analyse and clean up this model.</Text></View>;
  }

  const showPendingView = async (next: Pending, view: 'result' | 'original') => {
    if (pendingRef.current?.id !== next.id || !scopeCurrent(next.scope) || submitting.current) return;
    pendingAbort.current?.abort();
    setHighlightError(null);
    onPreview(null);
    if (view === 'original' || !next.snapshot) {
      setPending({ ...next, view: 'original', status: 'original' });
      return;
    }
    const controller = new AbortController();
    pendingAbort.current = controller;
    const current = () => !controller.signal.aborted && pendingRef.current?.id === next.id && scopeCurrent(next.scope);
    const setStatus = (status: PreviewStatus) => { if (current()) setPending({ ...next, view: 'result', status }); };
    setStatus('loading');
    const snapshot = next.snapshot;
    try {
      const blob = await geometryQueue.enqueue({ key: `result:${snapshot.scope.modelUrl}:${snapshot.action}:${snapshot.componentIds.join(',')}`, lane: 'result', supersede: true, priority: GEOMETRY_PRIORITY.result, signal: controller.signal, run: (signal) => fetchSelectionPreview(snapshot.scope.modelUrl, previewSelection(snapshot), signal) });
      if (!current()) return;
      setStatus('rendering');
      // Only a load event from this exact viewer source enables Confirm.
      onPreview(blob, (status) => {
        if (!current()) return;
        setStatus(status);
        if (status === 'error') {
          setHighlightError('Could not display the removal preview. Retry it before confirming.');
          onPreview(null);
        }
      });
    } catch (e) {
      if (current() && !isAbortError(e)) {
        setStatus('error');
        setHighlightError(errorText(e, 'Removal preview failed.'));
        onPreview(null);
      }
    }
  };

  const ask = async (kind: PendingKind) => {
    if (!analysis || !modelUrl || !projectId || busy || submitting.current || useSnapStore.getState().modelMutation) return;
    if (!revisionId || revisionId !== analysis.revision_id) {
      setError('Reopen the saved project before editing this model.');
      return;
    }
    const scope: GeometryScope = { modelUrl, projectId, revisionId };
    if (!scopeCurrent(scope)) return;
    invalidatePending();
    const id = pendingSeq.current;
    setError(null); setMessage(null); setApplied(false);
    const initial = { id, scope, scopeKey, kind, view: 'original' as const, status: 'original' as const };
    if (kind === 'orient') return setPending({ ...initial, sourceUp: analysis.orientation.suggested_up, text: `Rotate so ${analysis.orientation.suggested_up} points up, centre and place on the ground? Size is not changed.` });
    if (kind === 'standardize') return setPending({ ...initial, sourceUp: '+z', text: 'Rotate the legacy Z-up axes so Z becomes up (Y), centre and place on the ground? Size and calibration are not changed; height, width and depth commands will then match the viewer.' });
    setBusy(true);
    const selectedAtRequest = [...selected];
    const selection = kind === 'recommended' ? { recommended: true } : kind === 'keep' ? { keep: selectedAtRequest } : { remove: selectedAtRequest };
    const controller = new AbortController();
    pendingAbort.current = controller;
    const current = () => !controller.signal.aborted && pendingSeq.current === id && scopeCurrent(scope);
    try {
      const plan = await geometryQueue.enqueue({ key: `plan:${modelUrl}:${JSON.stringify(selection)}`, lane: 'plan', priority: GEOMETRY_PRIORITY.plan, signal: controller.signal, run: (signal) => fetchCleanupPlan(modelUrl, selection, signal), onRetry: (info) => { if (current()) setRetryNotice(retryNoticeText(info)); } });
      if (!current()) return;
      setRetryNotice(null);
      const snapshot = snapshotCleanup(scope, kind, selectedAtRequest, plan);
      const count = snapshot.removedIds.length;
      const text = kind === 'recommended' ? `Remove ${count} probable debris piece(s)?` : kind === 'keep' ? `Keep only ${selectedAtRequest.length} selected part(s) and remove ${count} other(s)?` : `Remove ${count} selected part(s)?`;
      const next: Pending = { ...initial, kind, text, large: snapshot.allowLargeRemoval, plan, snapshot };
      setPending(next);
      void showPendingView(next, 'result');
    } catch (e) {
      if (current() && !isAbortError(e)) {
        setRetryNotice(null);
        setError(errorText(e, 'The cleanup could not be planned.'));
      }
    } finally { if (pendingSeq.current === id && scopeCurrent(scope)) setBusy(false); }
  };

  const confirm = async () => {
    const approved = pendingRef.current;
    if (!approved || busy || submitting.current || !scopeCurrent(approved.scope)) return;
    if (approved.snapshot && !canConfirmPreview(approved.snapshot, liveScope(), approved.view, approved.status)) return;
    if (!approved.snapshot && !approved.sourceUp) return;
    if (!useSnapStore.getState().beginModelMutation("cleanup")) return;
    submitting.current = true; setBusy(true); setError(null);
    try {
      // Serialize with reads but do not automatically retry mutations.
      const result = await geometryQueue.enqueue({
        key: `apply:${approved.scope.modelUrl}:${approved.scope.revisionId}:${approved.id}`, priority: GEOMETRY_PRIORITY.analysis + 1, retry: { maxAttempts: 1 },
        run: async () => {
          if (pendingRef.current !== approved || !scopeCurrent(approved.scope)) throw new Error('This preview is stale. Select parts and preview again.');
          const base = { label: label || 'Object', modelUrl: approved.scope.modelUrl, projectId: approved.scope.projectId, baseRevisionId: approved.scope.revisionId };
          return approved.snapshot ? cleanupGeometry({ label: base.label, ...cleanupPayload(approved.snapshot) }) : orientGeometry({ ...base, sourceUp: approved.sourceUp! });
        }
      });
      if (!scopeCurrent(approved.scope) || pendingRef.current !== approved) return;
      invalidatePending();
      applyModelRevision(revisionFromResult(result));
      setSelected([]);
      setApplied(true);
      const change = (result.validation as any)?.dimension_change;
      setMessage(`${result.edit_summary || 'Applied.'}${change?.changed ? '' : ' Overall measured size is unchanged.'} The previous revision is kept.`);
    } catch (e) {
      if (scopeCurrent(approved.scope) && pendingRef.current === approved) {
        invalidatePending();
        setError(errorText(e, 'The change could not be applied. Re-analyse before trying again.'));
      }
    } finally { useSnapStore.getState().endModelMutation("cleanup"); submitting.current = false; setBusy(false); }
  };

  const cancelPending = () => { if (!submitting.current) invalidatePending(); };
  const canConfirm = !!pending && !busy && !modelMutation && (pending.snapshot ? canConfirmPreview(pending.snapshot, liveScope(), pending.view, pending.status) : !!pending.sourceUp && scopeCurrent(pending.scope));
  const integrity = analysis?.summary.integrity;
  const frame = analysis?.axis_frame;
  const legacy = frame?.convention === 'legacy_z_up';
  const dims = analysis ? formatDimensions(analysis.summary.labelled_dimensions_mm ?? null, 'mm') || formatDimensions(analysis.summary.labelled_extents ?? null, 'model units') : null;
  const debrisCount = analysis?.recommended_remove_ids.length ?? 0;
  const partCount = analysis?.summary.component_count ?? 0;
  return (
    <View style={styles.panel} testID="geometry-panel">
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} disabled={submitting.current || !!modelMutation} onPress={() => { if (open) invalidatePending(); setOpen(!open); }} style={styles.header} testID="geometry-toggle">
        <Text style={styles.title}>Geometry check &amp; cleanup</Text><Text style={styles.toggle}>{open ? 'Hide' : 'Analyse'}</Text>
      </Pressable>
      {open ? (
        <View>
          {loading ? <View style={styles.row} testID="geometry-loading"><ActivityIndicator color="#18c6d1" /><Text style={styles.text}>Analysing geometry…</Text><Pressable onPress={cancelLoad} accessibilityRole="button" testID="geometry-cancel-analysis"><Text style={styles.link}>Cancel</Text></Pressable></View> : null}
          {retryNotice ? <Text style={styles.small} testID="geometry-retry-notice">{retryNotice}</Text> : null}
          {error ? <View><Text style={styles.error} accessibilityRole="alert" testID="geometry-error">{error}</Text><Pressable style={styles.btn} disabled={submitting.current || !!modelMutation} onPress={load} testID="geometry-retry"><Text style={styles.btnText}>Retry</Text></Pressable></View> : null}
          {!loading && !error && !analysis ? <Pressable style={styles.btn} onPress={load} accessibilityRole="button" testID="geometry-start"><Text style={styles.btnText}>Analyse this model</Text></Pressable> : null}
          {message ? <Text style={styles.ok} testID="geometry-message">{message}</Text> : null}
          {applied ? <View style={styles.actions}><Pressable style={styles.btn} disabled={submitting.current || !!modelMutation} onPress={() => { undoModelEdit(); setApplied(false); setMessage('Restored the previous revision.'); }} accessibilityRole="button" testID="geometry-undo"><Text style={styles.btnText}>Undo this change</Text></Pressable><Pressable style={styles.btn} disabled={submitting.current || !!modelMutation} onPress={load} accessibilityRole="button" testID="geometry-reanalyse"><Text style={styles.btnText}>Re-analyse</Text></Pressable></View> : null}
          {analysis ? (
            <View>
              <Text style={styles.text} testID="geometry-summary">{partCount} connected part(s) · {analysis.summary.faces.toLocaleString()} faces · {integrity?.watertight ? 'watertight' : 'not watertight'}</Text>
              {dims ? <Text style={styles.text} testID="geometry-dimensions">{dims}{analysis.summary.scale_status !== 'calibrated' ? ' (not calibrated)' : ''}</Text> : null}
              {frame ? <Text style={styles.small} testID="geometry-axis-frame">Axes: {legacy ? 'legacy Z-up (height = Z)' : 'standard Y-up (height = Y, as shown in the viewer)'}</Text> : null}
              {legacy ? (
                <View style={styles.card} testID="geometry-legacy-axes">
                  <Text style={styles.cardTitle}>Legacy axes</Text>
                  <Text style={styles.text}>This model was calibrated before the axes were unified, so its calibration is kept as-is with Z as height. Standardize the axes to make height, width and depth match the viewer. Nothing is rescaled.</Text>
                  <Pressable style={styles.btn} disabled={busy || !!modelMutation} onPress={() => void ask('standardize')} accessibilityRole="button" testID="geometry-standardize"><Text style={styles.btnText}>Standardize axes</Text></Pressable>
                </View>
              ) : null}
              {analysis.recommendations.map((r, i) => <Text key={i} style={styles.text}>• {r.reason}</Text>)}
              {debrisCount ? (
                <View style={styles.cardWarn} testID="geometry-debris-card">
                  <Text style={styles.cardTitle}>{debrisCount} probable debris piece(s) detected</Text>
                  <Text style={styles.text}>Shown in orange in the viewer. Nothing is removed until you preview and confirm; the original revision is always kept.</Text>
                  <Pressable style={styles.btn} disabled={busy || !!modelMutation} onPress={() => void ask('recommended')} accessibilityRole="button" testID="geometry-recommended"><Text style={styles.btnText}>Preview recommended cleanup ({debrisCount})</Text></Pressable>
                  <Pressable onPress={() => setShowFlagged(!showFlagged)} accessibilityRole="switch" accessibilityState={{ checked: showFlagged }} testID="geometry-show-flagged"><Text style={styles.link}>{showFlagged ? 'Flagged parts are shown in orange in the viewer (tap to hide)' : 'Show flagged parts in orange'}</Text></Pressable>
                </View>
              ) : null}
              {analysis.orientation.status !== 'upright' ? (
                <View style={styles.card}>
                  <Text style={styles.cardTitle}>Orientation</Text>
                  <Text style={styles.text}>{analysis.orientation.status === 'ambiguous' ? 'Orientation is ambiguous; no automatic change is suggested. ' : ''}{analysis.orientation.reason}</Text>
                  {analysis.orientation.status === 'rotation_suggested' ? <Pressable style={styles.btn} disabled={busy || !!modelMutation} onPress={() => void ask('orient')} accessibilityRole="button" testID="geometry-orient"><Text style={styles.btnText}>Review orientation fix</Text></Pressable> : null}
                </View>
              ) : null}
              <View style={styles.card} testID="geometry-parts-card">
                <Pressable onPress={() => setPartsOpen(!partsVisible)} accessibilityRole="button" accessibilityState={{ expanded: partsVisible }} testID="geometry-parts-toggle">
                  <Text style={styles.cardTitle}>Parts ({partCount}) {partsVisible ? '▾' : '▸'}</Text>
                  <Text style={styles.small}>{partsVisible ? 'Select parts to remove or keep. Selected parts turn yellow in the viewer.' : 'Show the detected parts to select, highlight and remove them individually.'}</Text>
                </Pressable>
                {partsVisible ? (
                  <View>
                    <Text style={styles.small} testID="geometry-selection-status">{highlighting ? 'Updating viewer highlight…' : selected.length ? `${selected.length} selected part(s) are highlighted in yellow in the viewer.` : partCount > 1 && Platform.OS === 'web' ? 'Tap a part in the viewer or in this list to select it.' : 'Select parts to highlight them in yellow in the viewer.'}</Text>
                    {lastPick ? <Text style={styles.small} testID="geometry-last-pick">Viewer tap selected {lastPick}.</Text> : null}
                    {highlightError ? <Text style={styles.warn} testID="geometry-highlight-error">{highlightError} Selection still works from the list.</Text> : null}
                    {analysis.components.map((c) => {
                      const on = selected.includes(c.id);
                      return (
                        <Pressable key={c.id} style={[styles.part, on && styles.partOn]} disabled={submitting.current || !!modelMutation} onPress={() => toggle(c.id)} accessibilityRole="checkbox" accessibilityState={{ checked: on }} accessibilityLabel={`${CATEGORY_LABEL[c.category] || c.category} ${c.id}`} testID={`geometry-part-${c.id}`}>
                          <Text style={styles.partTitle}>{on ? '☑' : '☐'} {CATEGORY_LABEL[c.category] || c.category} · {c.id}</Text>
                          <Text style={styles.text}>{c.faces.toLocaleString()} faces{c.area_share != null ? ` · ${(c.area_share * 100).toFixed(1)}% of surface` : ''}{c.separation != null ? ` · gap ${c.separation.toFixed(3)}` : ''}</Text>
                          {c.reasons.map((r, i) => <Text key={i} style={styles.small}>{r}</Text>)}
                        </Pressable>
                      );
                    })}
                    {analysis.components_truncated ? <Text style={styles.small}>Only the first 100 parts are listed.</Text> : null}
                    <View style={styles.actions}>
                      <Pressable style={[styles.btnWarn, !selected.length && styles.disabled]} disabled={!selected.length || busy || !!modelMutation} onPress={() => void ask('remove')} accessibilityRole="button" testID="geometry-remove-selected"><Text style={styles.btnText}>Preview removal</Text></Pressable>
                      <Pressable style={[styles.btn, !selected.length && styles.disabled]} disabled={!selected.length || busy || !!modelMutation} onPress={() => void ask('keep')} accessibilityRole="button" testID="geometry-keep-selected"><Text style={styles.btnText}>Keep only selected</Text></Pressable>
                      <Pressable style={[styles.btn, !selected.length && styles.disabled]} disabled={!selected.length || submitting.current} onPress={clearSelection} accessibilityRole="button" testID="geometry-clear-selection"><Text style={styles.btnText}>Clear selection</Text></Pressable>
                    </View>
                  </View>
                ) : null}
              </View>
              <View style={styles.card} testID="geometry-report-card">
                <Text style={styles.cardTitle}>Quality report</Text>
                {reportStatus === 'loading' ? <View style={styles.row}><ActivityIndicator color="#18c6d1" /><Text style={styles.small} testID="geometry-report-loading">Loading quality report… You can already select and clean up parts.</Text></View> : null}
                {reportStatus === 'error' ? <View><Text style={styles.warn} testID="geometry-report-error">The quality report could not be loaded: {reportError} Part selection and cleanup are unaffected.</Text><Pressable style={styles.btn} onPress={retryReport} accessibilityRole="button" testID="geometry-report-retry"><Text style={styles.btnText}>Retry report</Text></Pressable></View> : null}
                {reportStatus === 'idle' && !report ? <Pressable onPress={retryReport} accessibilityRole="button" testID="geometry-report-load"><Text style={styles.link}>Load quality report</Text></Pressable> : null}
                {report ? (
                  <View testID="geometry-report">
                    <Text style={styles.text}>Reconstruction confidence: not measured. Photo checks are heuristics only.</Text>
                    <Text style={styles.text}>Watertight is not the same as printable; the exact minimum wall thickness and dimensional fidelity are not verified.</Text>
                    {report.next_actions.map((a, i) => <Text key={i} style={styles.text}>→ {a}</Text>)}
                  </View>
                ) : null}
              </View>
              {projectId && modelUrl && revisionId && authToken ? (
                <PrecisionThicknessPanel key={scopeKey} modelUrl={modelUrl} projectId={projectId}
                  revisionId={revisionId} authToken={authToken} calibrated={analysis.summary.scale_status === 'calibrated'}
                  componentCount={analysis.summary.component_count} disabled={busy || !!pending || (!!modelMutation && modelMutation !== "repair")} />
              ) : null}
              {projectId && modelUrl && revisionId && authToken ? (
                <RegionEditPanel key={"region:" + scopeKey} modelUrl={modelUrl} projectId={projectId}
                  revisionId={revisionId} authToken={authToken} eligible={analysis.summary.scale_status === 'calibrated' && analysis.summary.component_count === 1 && analysis.summary.integrity.watertight}
                  disabled={busy || !!pending || (!!modelMutation && modelMutation !== "region")} />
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
                      <Text style={styles.small} testID="geometry-preview-status">{pending.status === 'ready' ? 'The viewer shows the result after cleanup.' : pending.status === 'original' ? 'The viewer shows the current model. Show the result preview before confirming.' : pending.status === 'error' ? 'The result preview is unavailable. Retry before confirming.' : 'Loading the result preview… Confirm will be available once it is displayed.'} The original revision stays in your history and can be restored with Undo or Reset.</Text>
                      {pending.status === 'error' ? <View><Text style={styles.warn} testID="geometry-result-preview-error">{highlightError || 'Removal preview failed.'}</Text><Pressable disabled={submitting.current || !!modelMutation} onPress={() => void showPendingView(pending, 'result')} accessibilityRole="button" testID="geometry-retry-preview"><Text style={styles.link}>Retry result preview</Text></Pressable></View> : null}
                      <Pressable disabled={submitting.current || !!modelMutation} onPress={() => void showPendingView(pending, pending.view === 'result' ? 'original' : 'result')} accessibilityRole="button" testID="geometry-pending-view"><Text style={styles.link}>{pending.view === 'result' ? 'Show current model' : 'Show result preview'}</Text></Pressable>
                    </View>
                  ) : null}
                  <View style={styles.actions}>
                    <Pressable style={[styles.btnWarn, !canConfirm && styles.disabled]} disabled={!canConfirm} accessibilityState={{ disabled: !canConfirm }} onPress={() => void confirm()} accessibilityRole="button" testID="geometry-confirm"><Text style={styles.btnText}>{submitting.current ? 'Applying…' : 'Confirm'}</Text></Pressable>
                    <Pressable style={styles.btn} disabled={submitting.current || !!modelMutation} onPress={cancelPending} accessibilityRole="button" testID="geometry-cancel"><Text style={styles.btnText}>Cancel</Text></Pressable>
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
  cardWarn: { backgroundColor: '#2b2a3f', borderColor: '#f58c28', borderWidth: 1, borderRadius: 8, padding: 10, marginTop: 10 },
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
