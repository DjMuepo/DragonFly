import React, { useEffect, useRef, useState } from 'react';
import { ActivityIndicator, Keyboard, Platform, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { fetchProjectArtifact } from '../lib/artifactClient';
import { applyRegionEdit, fetchRegionPreview, type RegionOperation, type RegionPreview, type RegionSpec } from '../lib/intelligenceApi';
import { readSurfacePick, parseRegionCommand, type SurfacePick } from '../lib/regionCommands';
import { isTap } from '../lib/componentPick';
import { releaseViewerObjectUrl } from '../lib/viewerObjectUrl';
import { geometryQueue, GEOMETRY_PRIORITY } from '../lib/geometryQueue';
import { useSnapStore } from '../lib/useSnapStore';
import { revisionFromResult } from '../lib/revisionFromResult';

type Props = { projectId: string; revisionId: string; modelUrl: string; authToken: string; eligible: boolean; disabled: boolean };
const choices: { id: RegionOperation; label: string }[] = [
  { id: 'smooth', label: 'Smooth' }, { id: 'reduce_bump', label: 'Reduce bump' },
  { id: 'push_out', label: 'Push out' }, { id: 'push_in', label: 'Push in' },
  { id: 'thicken', label: 'Thicken chord' },
];
function LocalViewer({ blob, pick, onPick, onReady, testID }: { blob: Blob; pick?: SurfacePick | null; onPick?: (p: SurfacePick | null) => void; onReady?: (ready: boolean) => void; testID: string }) {
  const ref = useRef<any>(null);
  const readyRef = useRef(onReady); readyRef.current = onReady;
  const pickRef = useRef(onPick); pickRef.current = onPick;
  const [status, setStatus] = useState('Loading surface…');
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    let active = true, settled = false;
    const url = URL.createObjectURL(blob);
    setStatus('Loading surface…'); readyRef.current?.(false);
    const finish = (ok: boolean) => { if (!active || settled) return; settled = true; setStatus(ok ? '' : 'Viewer unavailable. Close and reopen this tool.'); readyRef.current?.(ok); };
    const loaded = () => finish(true), failed = () => finish(false);
    const down = (e: PointerEvent) => { if (e.isPrimary) start = { x: e.clientX, y: e.clientY }; else start = null; };
    let start: { x: number; y: number } | null = null;
    const up = (e: PointerEvent) => {
      const tapped = e.isPrimary && isTap(start, { x: e.clientX, y: e.clientY }); start = null;
      if (tapped && node.loaded && pickRef.current) pickRef.current(readSurfacePick(node, e.clientX, e.clientY));
    };
    const cancel = () => { start = null; };
    node.addEventListener('load', loaded); node.addEventListener('error', failed);
    node.addEventListener('pointerdown', down); node.addEventListener('pointerup', up); node.addEventListener('pointercancel', cancel);
    customElements.whenDefined('model-viewer').then(() => { if (active && !settled) node.setAttribute('src', url); });
    const timer = setTimeout(failed, 30000);
    return () => {
      active = false; clearTimeout(timer);
      node.removeEventListener('load', loaded); node.removeEventListener('error', failed);
      node.removeEventListener('pointerdown', down); node.removeEventListener('pointerup', up); node.removeEventListener('pointercancel', cancel);
      releaseViewerObjectUrl(url);
    };
  }, [blob]);
  const marker = pick ? React.createElement('span', {
    slot: 'hotspot-selection', 'data-position': pick.point.map(n => `${n}m`).join(' '),
    'data-normal': pick.normal.join(' '), style: { display: 'block', width: 15, height: 15, borderRadius: 10, background: '#ffd16d', border: '2px solid #172036', pointerEvents: 'none' },
  }) : null;
  return <View testID={testID}>
    <View style={styles.viewer}>{React.createElement('model-viewer', { ref, 'camera-controls': true, 'interaction-prompt': 'none', exposure: '1.1', style: { width: '100%', height: '100%', touchAction: 'pan-y' }, alt: onPick ? 'Tap a surface to select a local editing region' : 'Candidate with cyan adjusted faces' } as any, marker)}</View>
    {status ? <Text style={styles.text}>{status}</Text> : null}
  </View>;
}

export function RegionEditPanel({ projectId, revisionId, modelUrl, authToken, eligible, disabled }: Props) {
  const [open, setOpen] = useState(false), [source, setSource] = useState<Blob | null>(null);
  const [point, setPoint] = useState<SurfacePick | null>(null);
  const [op, setOp] = useState<RegionOperation>('smooth');
  const [amount, setAmount] = useState('0.2'), [radius, setRadius] = useState('5'), [floor, setFloor] = useState('3');
  const [command, setCommand] = useState('');
  const [commandFeedback, setCommandFeedback] = useState<{ kind: 'success' | 'error'; message: string } | null>(null);
  const [busy, setBusy] = useState(false), [saving, setSaving] = useState(false), [ready, setReady] = useState(false);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<{ result: RegionPreview; blob: Blob; spec: RegionSpec } | null>(null);
  const previewRef = useRef<typeof preview>(null);
  const controller = useRef<AbortController | null>(null);
  const mounted = useRef(true), savingRef = useRef(false);
  const latest = useSnapStore(s => s.modelHistoryIndex === s.modelHistory.length - 1);
  const saved = useSnapStore(s => s.modelHistory[s.modelHistoryIndex]?.validation?.region_report);
  const scope = () => { const s = useSnapStore.getState(); return mounted.current && s.projectId === projectId && s.generatedModelUrl === modelUrl && s.authToken === authToken && s.modelHistory[s.modelHistoryIndex]?.revisionId === revisionId; };
  const invalidate = () => { controller.current?.abort(); controller.current = null; previewRef.current = null; setPreview(null); setReady(false); setBusy(false); setError(''); };
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; controller.current?.abort(); previewRef.current = null; };
  }, []);
  useEffect(() => {
    if (!open || !eligible || Platform.OS !== 'web') return;
    const abort = new AbortController();
    setSource(null);
    fetchProjectArtifact(modelUrl, authToken, abort.signal).then(blob => { if (!abort.signal.aborted) setSource(blob); })
      .catch(e => { if (!abort.signal.aborted) setError(e instanceof Error ? e.message : 'Could not load selection viewer.'); });
    return () => abort.abort();
  }, [open, eligible, modelUrl, authToken]);
  useEffect(() => { if (disabled || !eligible || !latest) { invalidate(); setCommandFeedback(null); } }, [disabled, eligible, latest]);
  const numeric = (str: string, min: number, max: number) => /^\d*\.?\d+$/.test(str.trim()) && Number(str) >= min && Number(str) <= max;
  const valid = !!point && numeric(amount, .05, .5) && numeric(radius, 3, 10) && numeric(floor, .1, 100);
  const locked = disabled || saving || !eligible || !latest;
  const edit = (fn: () => void) => { if (savingRef.current || locked) return; invalidate(); setCommandFeedback(null); fn(); };
  const choose = (id: RegionOperation) => edit(() => { setOp(id); if (id === 'thicken') setRadius('5'); });
  const useInstruction = () => edit(() => {
    Keyboard.dismiss();
    const parsed = parseRegionCommand(command);
    if (!parsed) {
      setCommandFeedback({ kind: 'error', message: 'Instruction not recognized or outside the 0.05–0.5 mm limit. Settings unchanged. Try: Push out this by 0.2 mm; Smooth this area; Reduce this bump; Thicken by 0.2 mm.' });
      return;
    }
    setOp(parsed.operation); setAmount(String(parsed.amount));
    if (parsed.operation === 'thicken') setRadius('5');
    const label = choices.find(c => c.id === parsed.operation)!.label;
    const amountLabel = parsed.operation === 'thicken' ? 'chord increase' : 'maximum movement';
    setCommandFeedback({ kind: 'success', message: `Instruction applied: ${label} · ${parsed.amount} mm ${amountLabel}. ${point ? 'Tap Preview local edit to check the result.' : 'Select a surface, then tap Preview local edit.'}` });
  });
  const previewEdit = async () => {
    if (!scope() || locked || !valid || !point || controller.current) return;
    invalidate();
    const spec: RegionSpec = { ...point, operation: op, radius_mm: op === 'thicken' ? 5 : Number(radius), amount_mm: Number(amount), minimum_mm: Number(floor) };
    const ctrl = new AbortController(); controller.current = ctrl; setBusy(true);
    const current = () => scope() && controller.current === ctrl && !ctrl.signal.aborted;
    try {
      const result = await geometryQueue.enqueue({ key: `region:${projectId}:${revisionId}:${JSON.stringify(spec)}`, lane: 'thickness', priority: GEOMETRY_PRIORITY.report, signal: ctrl.signal, run: signal => fetchRegionPreview(modelUrl, revisionId, spec, signal) });
      if (!current()) return;
      if (result.revision_id !== revisionId) throw new Error('Preview belongs to a different revision.');
      if (result.status === 'not_available') throw new Error(result.reason || 'No validated local edit available.');
      if (result.status !== 'preview' || !/^[a-f0-9]{64}$/.test(result.preview_id || '') || !result.report?.watertight || !result.report.moved_vertices || result.report.operation !== spec.operation ||
        !result.spec || Object.keys(spec).some(k => JSON.stringify(spec[k as keyof RegionSpec]) !== JSON.stringify(result.spec![k as keyof RegionSpec])) ||
        !result.preview_glb_base64 || result.preview_glb_base64.length > 16_000_000) throw new Error('Invalid local edit preview.');
      const raw = atob(result.preview_glb_base64);
      if (raw.slice(0, 4) !== 'glTF') throw new Error('Invalid preview model.');
      const next = { result, spec, blob: new Blob([Uint8Array.from(raw, c => c.charCodeAt(0))], { type: 'model/gltf-binary' }) };
      previewRef.current = next; setPreview(next);
    } catch (e) { if (current()) setError(e instanceof Error ? e.message : 'Local edit preview failed.'); }
    finally { if (current()) { controller.current = null; setBusy(false); } }
  };
  const save = async () => {
    const p = previewRef.current;
    if (!p?.result.preview_id || !ready || !scope() || locked || savingRef.current) return;
    if (!useSnapStore.getState().beginModelMutation('region')) return;
    savingRef.current = true; setSaving(true); setError('');
    try {
      const next = await geometryQueue.enqueue({ key: `region-save:${projectId}:${revisionId}:${p.result.preview_id}`, priority: GEOMETRY_PRIORITY.analysis + 1, retry: { maxAttempts: 1 },
        run: () => { if (!scope() || previewRef.current !== p) throw new Error('Stale preview.'); return applyRegionEdit({ projectId, revisionId, modelUrl, label: useSnapStore.getState().targetLabel, spec: p.spec, previewId: p.result.preview_id! }); } });
      if (!scope() || previewRef.current !== p) return;
      if (next.project_id !== projectId || !next.revision_id || next.revision_id === revisionId || !next.stl_download_url || !next.validation?.region_report) throw new Error('Save result not verified. Reopen the project.');
      useSnapStore.getState().applyModelRevision(revisionFromResult(next));
    } catch (e) { if (scope()) { invalidate(); setError((e instanceof Error ? e.message : 'Save failed.') + ' Reopen the project before retrying.'); } }
    finally { useSnapStore.getState().endModelMutation('region'); savingRef.current = false; if (mounted.current) setSaving(false); }
  };
  const button = (label: string, action: () => void, off = false, id?: string, selected = false) =>
    <Pressable key={id || label} testID={id} accessibilityRole="button" accessibilityState={{ disabled: off, selected }} disabled={off} onPress={action} style={[styles.btn, selected && styles.selected, off && styles.disabled]}><Text style={styles.btnText}>{label}</Text></Pressable>;
  const report = preview?.result.report;
  const n = (value: number) => value.toFixed(3);
  return <View style={styles.card} testID="region-edit-panel">
    <Text style={styles.title}>Local surface editing</Text>
    {saved ? <Text style={styles.text} testID="region-saved">Saved local {saved.operation.replace(/_/g, ' ')} edit as a new revision. Undo and Redo are available.</Text> : null}
    {Platform.OS !== 'web' || !eligible ? <Text style={styles.text}>Use the web viewer and calibrate a watertight single-part model first.</Text> : <>
      {button(open ? 'Close local editor' : 'Open local editor', () => { invalidate(); setCommandFeedback(null); setPoint(null); setOpen(!open); }, saving, 'region-open')}
      {open ? <>
        <Text style={styles.text}>Rotate to the area, then tap the surface. Gold marks the selection. Changes are limited to the nearby connected patch.</Text>
        {source ? <LocalViewer blob={source} pick={point} testID="region-selection-viewer" onPick={p => edit(() => { setPoint(p); if (!p) setError('No surface was picked. Tap a visible face.'); })} /> : !error ? <ActivityIndicator color="#18c6d1" /> : null}
        <Text style={styles.text} testID="region-pick-status">{point ? 'Surface selected' : 'No surface selected'}</Text>
        <View style={styles.row}>{choices.map(c => button(c.label, () => choose(c.id), locked, 'region-op-' + c.id, op === c.id))}</View>
        <Text style={styles.text}>Or enter a supported local instruction:</Text>
        <TextInput style={styles.input} value={command} onChangeText={v => edit(() => setCommand(v))} onSubmitEditing={useInstruction} returnKeyType="done" editable={!locked} placeholder="Push out this by 0.2 mm" placeholderTextColor="#a6b2c9" testID="region-command" />
        {button('Use instruction', useInstruction, locked, 'region-command-use')}
        {commandFeedback ? <Text style={commandFeedback.kind === 'error' ? styles.warn : styles.success} accessibilityLiveRegion="polite" accessibilityRole={commandFeedback.kind === 'error' ? 'alert' : undefined} testID="region-command-feedback">{commandFeedback.message}</Text> : null}
        <Text style={styles.text}>{op === 'thicken' ? 'Target chord increase' : 'Maximum surface movement'} (0.05–0.5 mm)</Text>
        <TextInput style={styles.input} keyboardType="decimal-pad" value={amount} onChangeText={v => edit(() => setAmount(v))} editable={!locked} testID="region-amount" />
        <Text style={styles.text}>Neighborhood radius (3–10 mm)</Text>
        <TextInput style={styles.input} keyboardType="decimal-pad" value={op === 'thicken' ? '5' : radius} onChangeText={v => edit(() => setRadius(v))} editable={!locked && op !== 'thicken'} testID="region-radius" />
        <Text style={styles.text}>Sample protection threshold (mm; not a print recommendation)</Text>
        <TextInput style={styles.input} keyboardType="decimal-pad" value={floor} onChangeText={v => edit(() => setFloor(v))} editable={!locked} testID="region-floor"/>
        <Text style={styles.text} testID="region-active-edit">Preview action: {choices.find(c => c.id === op)!.label}</Text>
        {button(busy ? 'Checking geometry…' : 'Preview local edit', () => void previewEdit(), locked || busy || !valid, 'region-preview')}
        {report && preview ? <View testID="region-preview-result" style={styles.card}>
          <Text style={styles.title}>Validated candidate</Text>
          <Text style={styles.text}>{report.moved_vertices} moved vertices · Maximum {n(report.maximum_movement_mm)} mm</Text>
          <Text style={styles.text}>Selected chord: {n(report.selected_before_mm)} → {n(report.selected_after_mm)} mm</Text>
          <Text style={styles.text}>Smallest paired sample: {n(report.sampled_before_mm)} → {n(report.sampled_after_mm)} mm ({report.valid_samples} valid)</Text>
          {report.roughness_before_mm != null && report.roughness_after_mm != null ? <Text style={styles.text}>Local roughness proxy: {n(report.roughness_before_mm)} → {n(report.roughness_after_mm)} mm</Text> : null}
          <Text style={styles.text}>Watertight · {report.bounds_preserved ? 'Bounds preserved' : 'Bounds changed (X/Y/Z): ' + report.bounds_before_mm.map(n).join(' × ') + ' → ' + report.bounds_after_mm.map(n).join(' × ') + ' mm'} · {report.contact_pairs_checked} contact pairs screened</Text>
          <Text style={styles.warn}>{report.limitation}</Text>
          <Text style={styles.text}>Cyan marks adjusted faces. Compare with the original above. No change is saved yet.</Text>
          <LocalViewer blob={preview.blob} onReady={setReady} testID="region-candidate-viewer"/>
          {button(saving ? 'Saving…' : 'Apply edit as new revision', () => void save(), locked || !ready, 'region-apply')}
          {button('Discard edit preview', invalidate, saving, 'region-discard')}
        </View> : null}
        {error ? <Text style={styles.warn} accessibilityRole="alert" testID="region-error">{error}</Text> : null}
      </> : null}
    </>}
  </View>;
}
const styles = StyleSheet.create({
  card: { backgroundColor: '#1b2340', borderRadius: 12, padding: 12, gap: 10 },
  title: { color: '#fff', fontWeight: '700', fontSize: 18 },
  text: { color: '#c5cde4', fontSize: 15, lineHeight: 21 },
  success: { color: '#8ae6d5', fontWeight: '600', fontSize: 15, lineHeight: 21 },
  warn: { color: '#ffd16d', fontSize: 15, lineHeight: 21 },
  row: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  btn: { backgroundColor: '#18c6d1', borderRadius: 10, padding: 12, minHeight: 44, justifyContent: 'center' },
  selected: { borderWidth: 2, borderColor: '#ffd16d' },
  disabled: { opacity: .45 }, btnText: { color: '#10182b', fontWeight: '700', fontSize: 15 },
  input: { color: '#fff', padding: 12, minHeight: 44, backgroundColor: '#131a2e', borderColor: '#405372', borderWidth: 1, borderRadius: 8, fontSize: 16 },
  viewer: { height: 270, backgroundColor: '#131a2e', borderRadius: 10, overflow: 'hidden' },
});
