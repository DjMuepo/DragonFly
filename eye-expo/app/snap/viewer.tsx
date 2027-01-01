import React, { useCallback, useEffect, useRef, useState } from 'react';
import { View, Text, StyleSheet, Pressable, Platform, ScrollView } from 'react-native';
import { useRouter } from 'expo-router';
import { useSnapStore } from '../../src/lib/useSnapStore';
import { AiMeshEditor } from '../../src/components/AiMeshEditor';
import { GeometryPanel } from '../../src/components/GeometryPanel';
import { ProjectPanel } from '../../src/components/ProjectPanel';
import { fetchProjectArtifact, isProjectArtifact, openArtifact } from '../../src/lib/artifactClient';
import { dispatchViewerPick, isTap, pickFromViewer } from '../../src/lib/componentPick';
import { getProject } from '../../src/lib/projectsApi';
import type { PreviewViewerStatus } from '../../src/lib/cleanupSafety';
import { releaseViewerObjectUrl } from '../../src/lib/viewerObjectUrl';

function WebGlbViewer({ url, token, overrideSource, onPreviewStatus }: { url: string; token?: string; overrideSource?: string; onPreviewStatus: (source: string, state: PreviewViewerStatus) => void }) {
  const viewerRef = useRef<any>(null);
  const [status, setStatus] = useState('Loading model...');
  const [baseSource, setModelSource] = useState('');
  const modelSource = overrideSource || baseSource;

  useEffect(() => {
    if (typeof document === 'undefined') return;
    if (!document.querySelector('script[data-dragonfly-model-viewer]')) {
      const script = document.createElement('script');
      script.type = 'module';
      script.src = 'https://unpkg.com/@google/model-viewer/dist/model-viewer.min.js';
      script.dataset.dragonflyModelViewer = 'true';
      document.head.appendChild(script);
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    let objectUrl: string | undefined;
    setStatus('Loading model...');
    if (!isProjectArtifact(url)) {
      setModelSource(url);
      return () => { cancelled = true; };
    }
    setModelSource('');
    fetchProjectArtifact(url, token)
      .then((blob) => {
        if (cancelled) return;
        objectUrl = URL.createObjectURL(blob);
        setModelSource(objectUrl);
      })
      .catch((error: any) => { if (!cancelled) setStatus(error?.message || 'Could not open this private model.'); });
    return () => {
      cancelled = true;
      if (objectUrl) releaseViewerObjectUrl(objectUrl);
    };
  }, [url, token]);

  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer || !modelSource) return;
    let cancelled = false;
    setStatus('Loading model...');
    let settled = false;
    const active = () => !cancelled && viewerRef.current === viewer;
    const reportPreview = (state: PreviewViewerStatus) => {
      if (overrideSource === modelSource) onPreviewStatus(modelSource, state);
    };
    const loaded = () => {
      if (!active() || settled) return;
      settled = true; setStatus(''); reportPreview('ready');
    };
    const failed = () => {
      if (!active() || settled) return;
      settled = true; setStatus(overrideSource ? 'Preview unavailable. Retry the removal preview.' : 'Model unavailable. Return to result and retry generation.'); reportPreview('error');
    };
    viewer.addEventListener('load', loaded);
    viewer.addEventListener('error', failed);
    if (typeof customElements !== 'undefined') {
      customElements.whenDefined('model-viewer').then(() => {
        if (!active() || settled) return;
        if (viewer.loaded) { loaded(); return; }
        viewer.removeAttribute('src');
        requestAnimationFrame(() => {
          if (active() && !settled) viewer.setAttribute('src', modelSource);
        });
      });
    }
    const timeout = setTimeout(() => {
      if (!active() || settled) return;
      if (overrideSource) failed();
      else setStatus((current) => current ? 'Model is taking longer than expected. Check your connection.' : '');
    }, 30000);
    return () => {
      cancelled = true;
      clearTimeout(timeout);
      viewer.removeEventListener('load', loaded);
      viewer.removeEventListener('error', failed);
    };
  }, [modelSource, overrideSource, onPreviewStatus]);

  // Tap (not drag) on the model: report the material under the pointer so the geometry panel can select that part.
  useEffect(() => {
    const viewer = viewerRef.current;
    if (!viewer || !modelSource) return;
    let start: { x: number; y: number } | null = null;
    const down = (event: PointerEvent) => { start = { x: event.clientX, y: event.clientY }; };
    const up = (event: PointerEvent) => {
      const tapped = isTap(start, { x: event.clientX, y: event.clientY });
      start = null;
      if (!tapped) return;
      dispatchViewerPick(pickFromViewer(viewer, event.clientX, event.clientY));
    };
    viewer.addEventListener('pointerdown', down);
    viewer.addEventListener('pointerup', up);
    return () => { viewer.removeEventListener('pointerdown', down); viewer.removeEventListener('pointerup', up); };
  }, [modelSource]);

  return (
    <View style={styles.webViewer}>
      {modelSource ? React.createElement('model-viewer', { key: modelSource, ref: viewerRef, src: modelSource, loading: 'eager', 'camera-controls': true, 'auto-rotate': true, 'shadow-intensity': '1', exposure: '1.1', 'camera-target': 'auto auto auto', style: { width: '100%', height: '100%', touchAction: 'pan-y' } } as any) : null}
      {status ? <View style={styles.viewerStatus}><Text style={styles.viewerStatusText} testID="viewer-status">{status}</Text></View> : null}
    </View>
  );
}

export default function ViewerScreen() {
  const router = useRouter();
  const targetLabel = useSnapStore((s) => s.targetLabel);
  const generatedModelUrl = useSnapStore((s) => s.generatedModelUrl);
  const generatedModelName = useSnapStore((s) => s.generatedModelName);
  const authToken = useSnapStore((s) => s.authToken);
  const projectId = useSnapStore((s) => s.projectId);
  const loadProject = useSnapStore((s) => s.loadProject);
  const modelDownloadUrl = useSnapStore((s) => s.modelDownloadUrl);
  const modelHistory = useSnapStore((s) => s.modelHistory);
  const modelHistoryIndex = useSnapStore((s) => s.modelHistoryIndex);
  const generatedStlUrl = useSnapStore((s) => s.generatedStlUrl);
  type Preview = { url: string; scopeKey: string; status?: (state: PreviewViewerStatus) => void };
  const [preview, setPreview] = useState<Preview | null>(null);
  const previewRef = useRef<Preview | null>(null);
  const previewScope = JSON.stringify([projectId, generatedModelUrl, modelHistory[modelHistoryIndex]?.revisionId, authToken]);
  const setPreviewBlob = useCallback((blob: Blob | null, status?: (state: PreviewViewerStatus) => void) => {
    const previous = previewRef.current;
    previewRef.current = null;
    if (previous) releaseViewerObjectUrl(previous.url);
    if (!blob) { setPreview(null); return; }
    if (Platform.OS !== 'web' || typeof URL.createObjectURL !== 'function') { setPreview(null); status?.('error'); return; }
    const state = useSnapStore.getState();
    const scopeKey = JSON.stringify([state.projectId, state.generatedModelUrl, state.modelHistory[state.modelHistoryIndex]?.revisionId, state.authToken]);
    const next = { url: URL.createObjectURL(blob), scopeKey, status };
    previewRef.current = next;
    setPreview(next);
  }, []);
  const notifyPreviewStatus = useCallback((source: string, status: PreviewViewerStatus) => {
    const current = previewRef.current;
    const state = useSnapStore.getState();
    const scopeKey = JSON.stringify([state.projectId, state.generatedModelUrl, state.modelHistory[state.modelHistoryIndex]?.revisionId, state.authToken]);
    if (!current || current.url !== source || current.scopeKey !== scopeKey) return;
    const listener = current.status;
    current.status = undefined; // one completion per source; never allow a late duplicate load to change approval.
    listener?.(status);
  }, []);
  useEffect(() => {
    if (previewRef.current && previewRef.current.scopeKey !== previewScope) setPreviewBlob(null);
  }, [previewScope, setPreviewBlob]);
  useEffect(() => () => {
    if (previewRef.current) releaseViewerObjectUrl(previewRef.current.url);
    previewRef.current = null;
  }, []);
  const previewUrl = preview?.scopeKey === previewScope ? preview.url : undefined;
  const [recovering, setRecovering] = useState(false);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const unavailableReason = modelHistory[modelHistoryIndex]?.unavailableReason;
  const modelUrl = generatedModelUrl?.startsWith('http') ? generatedModelUrl : undefined;
  const downloadUrl = modelDownloadUrl?.startsWith('http') ? modelDownloadUrl : modelUrl;

  const reloadSavedProject = async () => {
    if (!projectId || !authToken) return;
    setRecovering(true);
    setRecoveryError(null);
    try {
      const res = await getProject(authToken, projectId);
      loadProject(res.project);
    } catch (error: any) {
      setRecoveryError(error?.message || 'The saved project could not be reloaded. Check your connection and try again.');
    } finally {
      setRecovering(false);
    }
  };

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <Text style={styles.title}>3D Preview</Text>
      <Text style={styles.subtitle}>{generatedModelName || `${targetLabel || 'Object'} model`}</Text>
      <View key={modelUrl || 'unavailable'} style={styles.viewerBox} testID="viewer-box">
        {modelUrl && Platform.OS === 'web' ? <WebGlbViewer key={modelUrl} url={modelUrl} token={authToken} overrideSource={previewUrl} onPreviewStatus={notifyPreviewStatus} /> : <View style={styles.unavailable}><Text style={styles.unavailableText}>{modelUrl ? 'Interactive 3D viewing is available on web.' : 'No model is loaded in this session.'}</Text></View>}
      </View>
      <Text style={styles.label}>{targetLabel || 'Object'} {modelUrl ? '3D model' : 'model not loaded'}</Text>
      <Text style={styles.note}>{modelUrl ? 'Drag to rotate. Pinch or scroll to zoom.' : projectId && authToken ? 'Your generated model is saved with your project. Reload it below — no new AI generation is needed.' : authToken ? 'Open a saved model from My Projects, or return to generation.' : 'Sign in to reopen saved models, or return to generation.'}</Text>
      {unavailableReason ? <Text style={styles.note}>This revision cannot be opened: {unavailableReason}. Use Undo or Reset to return to an available revision.</Text> : null}
      {recoveryError ? <Text accessibilityRole="alert" style={styles.errorNote}>{recoveryError}</Text> : null}
      {modelUrl ? <GeometryPanel onPreview={setPreviewBlob} /> : null}
      {modelUrl || modelHistory.length ? <AiMeshEditor /> : null}
      <ProjectPanel />
      <View style={styles.actions}>
        {!modelUrl && projectId && authToken ? <Pressable style={styles.primaryButton} disabled={recovering} testID="viewer-reload-project" onPress={() => void reloadSavedProject()}><Text style={styles.buttonText}>{recovering ? 'Reloading…' : 'Reload Saved Model'}</Text></Pressable> : null}
        {!modelUrl && authToken ? <Pressable style={styles.secondaryButton} onPress={() => router.push('/account')}><Text style={styles.buttonText}>My Projects</Text></Pressable> : null}
        {!modelUrl && !authToken ? <Pressable style={styles.primaryButton} onPress={() => router.push('/account')}><Text style={styles.buttonText}>Sign In</Text></Pressable> : null}
        {downloadUrl ? <Pressable style={styles.primaryButton} testID="viewer-download-glb" onPress={() => void openArtifact(downloadUrl, authToken, generatedModelName || 'dragonfly-model.glb')}><Text style={styles.buttonText}>Open / Download GLB</Text></Pressable> : null}
        {generatedStlUrl && modelUrl ? <Pressable style={styles.secondaryButton} testID="viewer-download-stl" onPress={() => void openArtifact(generatedStlUrl, authToken, generatedModelName?.replace(/\.glb$/i, '.stl') || 'dragonfly-model.stl')}><Text style={styles.buttonText}>Download STL (mm)</Text></Pressable> : null}
        {!modelUrl ? <Pressable style={styles.darkButton} onPress={() => router.replace('/snap/reconstruct')}><Text style={styles.buttonText}>Return to Generation</Text></Pressable> : null}
        <Pressable style={modelUrl ? styles.primaryButton : styles.darkButton} onPress={() => router.push('/snap/result')}><Text style={styles.buttonText}>Back to Result</Text></Pressable>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0b1020' },
  content: { flexGrow: 1, alignItems: 'center', justifyContent: 'center', padding: 16 },
  title: { color: '#fff', fontSize: 30, fontWeight: '900', marginBottom: 8 },
  subtitle: { color: '#c8d0e7', marginBottom: 14, textAlign: 'center' },
  viewerBox: { width: '100%', maxWidth: 420, aspectRatio: 1, borderRadius: 8, backgroundColor: '#141b34', marginBottom: 18, overflow: 'hidden' },
  webViewer: { flex: 1, backgroundColor: '#141b34' },
  viewerStatus: { position: 'absolute', left: 0, right: 0, bottom: 12, padding: 8, backgroundColor: '#141b34' },
  viewerStatusText: { color: '#fff', textAlign: 'center' },
  unavailable: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: 28 },
  unavailableText: { color: '#c8d0e7', textAlign: 'center', fontWeight: '700' },
  label: { color: '#fff', fontSize: 20, fontWeight: '800', textAlign: 'center' },
  note: { color: '#c8d0e7', textAlign: 'center', marginTop: 10, maxWidth: 360, lineHeight: 20 },
  errorNote: { color: '#ff9a9a', textAlign: 'center', marginTop: 10, maxWidth: 360, lineHeight: 20 },
  actions: { width: '100%', maxWidth: 310, gap: 12, marginTop: 24 },
  primaryButton: { backgroundColor: '#18c6d1', paddingVertical: 15, borderRadius: 12, alignItems: 'center' },
  secondaryButton: { backgroundColor: '#5b5f97', paddingVertical: 15, borderRadius: 12, alignItems: 'center' },
  darkButton: { backgroundColor: '#444', paddingVertical: 15, borderRadius: 12, alignItems: 'center' },
  buttonText: { color: '#fff', fontWeight: '800', fontSize: 16 },
});
