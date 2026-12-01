import { Alert, Platform, View, Text, StyleSheet, Image, Pressable, ActivityIndicator, ScrollView } from 'react-native';
import { useRouter } from 'expo-router';
import { useRef, useState } from 'react';
import React from 'react';
import { useSnapStore } from '../../src/lib/useSnapStore';
import { revisionFromResult } from '../../src/lib/revisionFromResult';
import { ProjectPanel } from '../../src/components/ProjectPanel';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { findGeometryJobByKey, generateGeometryFromImage, GeometryJobFailed, GeometryRequestError, newIdempotencyKey, resumeGeometryJob, type GeometryResponse } from '../../src/lib/geometryApi';
import { requiresPaidRetryConfirmation } from '../../src/lib/betaRecovery';
import { planReconstruction } from '../../src/lib/reconstructionPlan';
import { describeGeometryError, type GeometryErrorDescription } from '../../src/lib/geometryErrors';
import { getProject } from '../../src/lib/projectsApi';

const PENDING_KEY = 'dragonfly.pending-reconstruction';

type Stage = 'initializing' | 'idle' | 'building' | 'ready' | 'error';

export default function ReconstructScreen() {
  const router = useRouter();
  const heroUri = useSnapStore((s) => s.heroUri);
  const cutoutUri = useSnapStore((s) => s.cutoutUri);
  const targetLabel = useSnapStore((s) => s.targetLabel);
  const clear = useSnapStore((s) => s.clear);
  const reconstructionWarnings = useSnapStore((s) => s.reconstructionWarnings);
  const generatedModelUrl = useSnapStore((s) => s.generatedModelUrl);
  const projectId = useSnapStore((s) => s.projectId);
  const authToken = useSnapStore((s) => s.authToken);
  const hasHydrated = useSnapStore((s) => s.hasHydrated);
  const sessionChecked = useSnapStore((s) => s.sessionChecked);
  const imageUri = cutoutUri || heroUri;
  const storeReady = hasHydrated && sessionChecked;

  const [stage, setStage] = useState<Stage>('initializing');
  const [idleReason, setIdleReason] = useState<'no-image' | 'needs-user-action'>('needs-user-action');
  const [errorInfo, setErrorInfo] = useState<GeometryErrorDescription | null>(null);
  const [uncertainOutcome, setUncertainOutcome] = useState(false);
  const [modelName, setModelName] = useState<string | null>(null);
  const [engine, setEngine] = useState<string | null>(null);
  const [progress, setProgress] = useState(0);
  const [qualityMode, setQualityMode] = useState<'FAST' | 'STANDARD' | 'HIGH_QUALITY'>('STANDARD');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [stageDetail, setStageDetail] = useState('');
  const [attempt, setAttempt] = useState(0);
  const activeJobId = useRef<string | null>(null);
  const activeQualityMode = useRef<'FAST' | 'STANDARD' | 'HIGH_QUALITY'>('STANDARD');

  React.useEffect(() => {
    if (!storeReady) return;
    let alive = true;
    const store = () => useSnapStore.getState();

    const applyResult = (result: GeometryResponse) => {
      if (!alive) return;
      const state = store();
      state.setGeneratedModel(result.model_url, result.model_name);
      state.setGeneratedExport(result.stl_download_url, result.provider_kind);
      const quality = result.reconstruction_quality;
      const warnings = quality ? [...quality.warnings, ...(quality.capture_guidance || []), quality.limitation] : [];
      state.setReconstructionDetails(result.quality_mode, result.preprocessing, result.hidden_surface_uncertainty, warnings);
      state.initializeModelHistory({ ...revisionFromResult(result), summary: 'Original reconstructed model' });
      state.setProject(result.project_id, result.label || state.targetLabel || 'Object');
      // Keep the completed job id: it makes refresh/back-navigation resume this
      // finished job instead of ever creating a new paid prediction.
      state.setGeometryJobId(result.job_id);
      state.setJobResultLinks(result.model_url, result.download_url);
      setModelName(result.model_name);
      setEngine(`${result.engine} (${result.provider_kind})`);
      setStage('ready');
    };

    const failWith = (err: any) => {
      if (!alive) return;
      const state = store();
      if (err instanceof GeometryJobFailed) {
        const uncertain = requiresPaidRetryConfirmation(err.code, err.providerKind);
        setUncertainOutcome(uncertain);
        if (!uncertain) {
          // Terminal job failure: forget the identifiers so the planner shows an
          // explicit "Generate" action instead of resuming a dead job.
          state.setGeometryJobId(undefined);
          state.setGeometryIdempotencyKey(undefined);
        }
      } else {
        setUncertainOutcome(false);
      }
      const hasSavedModel = !!(state.projectId || state.generatedModelUrl);
      setErrorInfo(describeGeometryError({
        status: err instanceof GeometryRequestError ? err.status : undefined,
        code: err?.code,
        message: err?.message,
        hasSavedModel,
      }));
      setStage('error');
    };

    async function run() {
      const state = store();
      let savedJobId = state.geometryJobId;
      let savedKey = state.geometryIdempotencyKey;
      let savedImageUri = state.cutoutUri || state.heroUri;
      let pending: { jobId?: string; idempotencyKey?: string; imageUri?: string } | null = null;
      try {
        const raw = await AsyncStorage.getItem(PENDING_KEY);
        pending = raw ? JSON.parse(raw) : null;
      } catch {
        pending = null;
      }
      if (!savedJobId && pending?.jobId) {
        savedJobId = pending.jobId;
        state.setGeometryJobId(savedJobId);
      }
      if (!savedKey && pending?.idempotencyKey) {
        savedKey = pending.idempotencyKey;
        state.setGeometryIdempotencyKey(savedKey);
      }
      savedImageUri = savedImageUri || pending?.imageUri || undefined;

      const plan = planReconstruction({
        intent: state.reconstructionIntent,
        completedModelUrl: state.generatedModelUrl,
        jobId: savedJobId,
        idempotencyKey: savedKey,
        hasImage: !!savedImageUri,
        hasPendingSubmission: !!pending,
      });
      if (!alive) return;

      if (plan.action === 'show-existing') {
        setModelName(state.generatedModelName || null);
        setEngine(state.generatedProviderKind ? `saved model (${state.generatedProviderKind})` : null);
        setStage('ready');
        return;
      }
      if (plan.action === 'await-action') {
        setIdleReason(plan.reason);
        setStage('idle');
        return;
      }

      const onProgress = (job: { job_id: string; progress: number; provider: string; provider_kind: string; stage_detail?: string }) => {
        activeJobId.current = job.job_id;
        store().setGeometryJobId(job.job_id);
        if (alive) {
          setProgress(job.progress);
          setEngine(`${job.provider} (${job.provider_kind})`);
          setStageDetail(job.stage_detail || '');
        }
      };

      try {
        setStage('building');
        setErrorInfo(null);
        setProgress(0);
        setEngine(null);
        setStageDetail('');
        activeJobId.current = savedJobId || null;

        let result: GeometryResponse;
        if (plan.action === 'resume-job') {
          result = await resumeGeometryJob(plan.jobId, onProgress);
        } else if (plan.action === 'lookup-key') {
          const accepted = await findGeometryJobByKey(plan.idempotencyKey);
          if (accepted) {
            store().setGeometryJobId(accepted.job_id);
            result = await resumeGeometryJob(accepted.job_id, onProgress);
          } else if (plan.fallback === 'submit-same-key' && savedImageUri) {
            // The user explicitly started this submission and it never reached the
            // backend; re-sending the SAME idempotency key is deduplicated server-side.
            result = await submit(savedImageUri, plan.idempotencyKey, onProgress);
          } else {
            state.setGeometryIdempotencyKey(undefined);
            setIdleReason(savedImageUri ? 'needs-user-action' : 'no-image');
            setStage('idle');
            return;
          }
        } else {
          // submit-new: the only path that creates a brand-new paid prediction,
          // reachable exclusively through an explicit user action.
          if (!savedImageUri) {
            setIdleReason('no-image');
            setStage('idle');
            return;
          }
          store().setReconstructionIntent(undefined);
          const key = newIdempotencyKey();
          store().setGeometryIdempotencyKey(key);
          store().setGeneratedModel(undefined, undefined);
          store().setGeneratedExport(undefined, undefined);
          store().setReconstructionDetails(undefined, undefined, undefined);
          store().setJobResultLinks(undefined, undefined);
          result = await submit(savedImageUri, key, onProgress);
        }
        applyResult(result);
      } catch (err: any) {
        failWith(err);
      }
    }

    function submit(uri: string, idempotencyKey: string, onProgress: (job: any) => void) {
      const state = store();
      return generateGeometryFromImage({
        imageUri: uri,
        label: state.targetLabel || 'Object',
        confidence: 0.7,
        qualityMode: activeQualityMode.current,
        idempotencyKey,
        onProgress,
      });
    }

    run();
    return () => {
      alive = false;
    };
  }, [attempt, storeReady]);

  const startNewGeneration = () => {
    useSnapStore.getState().setReconstructionIntent('new');
    setUncertainOutcome(false);
    setAttempt((value) => value + 1);
  };

  const retryGeneration = () => {
    const state = useSnapStore.getState();
    if (!uncertainOutcome) {
      if (state.geometryJobId || state.geometryIdempotencyKey) {
        setAttempt((value) => value + 1);
      } else {
        startNewGeneration();
      }
      return;
    }
    const startNewAttempt = () => {
      setUncertainOutcome(false);
      state.setGeometryJobId(undefined);
      state.setGeometryIdempotencyKey(undefined);
      state.setReconstructionIntent('new');
      void AsyncStorage.removeItem(PENDING_KEY);
      setAttempt((value) => value + 1);
    };
    const title = 'Provider outcome is uncertain';
    const warning = 'The previous request may still have incurred an AI charge. Starting again may create a second prediction.';
    if (Platform.OS === 'web' && typeof window !== 'undefined') {
      if (window.confirm(`${title}\n\n${warning}`)) startNewAttempt();
      return;
    }
    Alert.alert(title, warning, [
      { text: 'Keep current request', style: 'cancel' },
      { text: 'Start a new attempt', style: 'destructive', onPress: startNewAttempt },
    ]);
  };

  const openSavedModel = async () => {
    const state = useSnapStore.getState();
    if (state.projectId && state.authToken) {
      try {
        const res = await getProject(state.authToken, state.projectId);
        state.loadProject(res.project);
      } catch {
        // Fall through: the viewer shows its own recovery actions.
      }
    }
    router.push('/snap/viewer');
  };

  const hasSavedModel = !!(projectId || generatedModelUrl);

  return (
    <ScrollView contentContainerStyle={styles.container}>
      <Text style={styles.title}>Generating 3D</Text>
      {imageUri ? <Image source={{ uri: imageUri }} style={styles.image} /> : stage === 'building' ? <Text style={styles.note}>Reconnecting to the existing reconstruction job...</Text> : null}
      <Text style={styles.objectLabel}>Object: {targetLabel || 'Unknown object'}</Text>

      <Pressable style={styles.advancedToggle} onPress={() => setShowAdvanced((value) => !value)}>
        <Text style={styles.advancedText}>{showAdvanced ? 'Hide' : 'Advanced'} image preparation</Text>
      </Pressable>
      {showAdvanced ? (
        <>
          <View style={styles.qualityOptions}>
            {(['FAST', 'STANDARD', 'HIGH_QUALITY'] as const).map((mode) => (
              <Pressable key={mode} style={[styles.qualityButton, qualityMode === mode && styles.qualitySelected]} onPress={() => setQualityMode(mode)}>
                <Text style={styles.qualityText}>{mode === 'HIGH_QUALITY' ? 'HIGH QUALITY' : mode}</Text>
              </Pressable>
            ))}
          </View>
          {stage !== 'building' && imageUri ? (
            <Pressable style={styles.qualityRegenerate} onPress={() => { activeQualityMode.current = qualityMode; startNewGeneration(); }}>
              <Text style={styles.qualityRegenerateText}>Regenerate at this quality (new AI run)</Text>
            </Pressable>
          ) : null}
        </>
      ) : null}

      {stage === 'initializing' ? (
        <ActivityIndicator size="large" />
      ) : stage === 'building' ? (
        <>
          <ActivityIndicator size="large" />
          <Text style={styles.status}>{engine ? `Generating with ${engine}: ${progress}%` : 'Preparing photo...'}</Text>
          {stageDetail ? <Text style={styles.note}>{stageDetail}</Text> : null}
          <Text style={styles.note}>This can take a moment. The model actions appear only after the backend returns a valid URL.</Text>
        </>
      ) : stage === 'idle' ? (
        <>
          <View style={styles.readyCard}>
            <Text style={styles.readyTitle}>{idleReason === 'no-image' ? 'No Photo Available' : 'Ready to Generate'}</Text>
            <Text style={styles.readyText}>
              {idleReason === 'no-image'
                ? 'There is no photo to reconstruct in this session. Start a new scan, or open a previously saved model.'
                : 'Generation starts only when you tap the button below. Reopening this screen never restarts it automatically.'}
            </Text>
          </View>
          <View style={styles.actions}>
            {idleReason !== 'no-image' ? (
              <Pressable style={styles.primaryButton} onPress={startNewGeneration}>
                <Text style={styles.buttonText}>Generate 3D Model</Text>
              </Pressable>
            ) : null}
            {hasSavedModel ? (
              <Pressable style={styles.secondaryButton} onPress={() => void openSavedModel()}>
                <Text style={styles.buttonText}>Open Saved Model</Text>
              </Pressable>
            ) : null}
            <Pressable style={styles.darkButton} onPress={() => router.push('/snap/camera')}>
              <Text style={styles.buttonText}>{idleReason === 'no-image' ? 'Start New Scan' : 'Retake Photo'}</Text>
            </Pressable>
          </View>
        </>
      ) : stage === 'error' ? (
        <>
          <View style={styles.errorCard}>
            <Text style={styles.readyTitle}>{errorInfo?.title || 'Generation Failed'}</Text>
            <Text style={styles.readyText}>{errorInfo?.message || 'The backend did not return a usable model.'}</Text>
            {activeJobId.current ? <Text style={styles.readySubtext}>Job DF-{activeJobId.current}</Text> : null}
          </View>
          <View style={styles.actions}>
            {errorInfo?.recovery === 'open-saved-model' && hasSavedModel ? (
              <Pressable style={styles.primaryButton} onPress={() => void openSavedModel()}>
                <Text style={styles.buttonText}>Open Saved Model</Text>
              </Pressable>
            ) : null}
            {errorInfo?.recovery === 'sign-in' ? (
              <Pressable style={styles.primaryButton} onPress={() => router.push('/account')}>
                <Text style={styles.buttonText}>Sign In</Text>
              </Pressable>
            ) : null}
            {errorInfo?.recovery !== 'open-saved-model' || uncertainOutcome ? (
              <Pressable style={uncertainOutcome || errorInfo?.recovery === 'retry' ? styles.primaryButton : styles.secondaryButton} onPress={retryGeneration}>
                <Text style={styles.buttonText}>{uncertainOutcome ? 'Start a new AI attempt' : 'Try Again'}</Text>
              </Pressable>
            ) : null}
            <Pressable style={styles.darkButton} onPress={() => router.push('/snap/camera')}>
              <Text style={styles.buttonText}>Retake Photo</Text>
            </Pressable>
          </View>
        </>
      ) : (
        <>
          <View style={styles.readyCard}>
            <Text style={styles.readyTitle}>3D Model Ready for Review</Text>
            <Text style={styles.readyText}>Compare the reconstructed shape with your photo before accepting it.</Text>
            {reconstructionWarnings.map((warning) => <Text key={warning} style={styles.warning}>{warning}</Text>)}
            {modelName ? <Text style={styles.readySubtext}>Model: {modelName}</Text> : null}
            {engine ? <Text style={styles.readySubtext}>Engine: {engine}</Text> : null}
          </View>
          <ProjectPanel refresh={false} />
          <View style={styles.actions}>
            <Pressable style={styles.primaryButton} onPress={() => router.push('/snap/viewer')}>
              <Text style={styles.buttonText}>View 3D</Text>
            </Pressable>
            <Pressable style={styles.secondaryButton} onPress={() => router.push('/snap/result')}>
              <Text style={styles.buttonText}>Save / Finish</Text>
            </Pressable>
            {reconstructionWarnings.length ? <Pressable style={styles.darkButton} onPress={() => router.push('/snap/camera')}><Text style={styles.buttonText}>Retake Photo</Text></Pressable> : null}

            <Pressable
              style={styles.darkButton}
              onPress={() => {
                clear();
                router.push('/');
              }}
            >
              <Text style={styles.buttonText}>Start New Scan</Text>
            </Pressable>
          </View>
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flexGrow: 1, padding: 16, alignItems: 'center', justifyContent: 'center', backgroundColor: '#fff' },
  image: { width: '70%', maxWidth: 240, aspectRatio: 1, marginBottom: 18, resizeMode: 'contain', backgroundColor: '#f7f7f7', borderRadius: 8 },
  title: { fontSize: 28, fontWeight: '800', marginBottom: 16, color: '#111' },
  objectLabel: { fontSize: 20, fontWeight: '700', marginBottom: 16, textAlign: 'center', color: '#111' },
  advancedToggle: { width: '100%', maxWidth: 300, minHeight: 42, justifyContent: 'center', alignItems: 'center', marginBottom: 8 },
  advancedText: { color: '#5b5f97', fontWeight: '800' },
  qualityOptions: { width: '100%', maxWidth: 340, flexDirection: 'row', gap: 6, marginBottom: 10 },
  qualityButton: { flex: 1, paddingVertical: 10, paddingHorizontal: 4, alignItems: 'center', borderRadius: 8, backgroundColor: '#eef0f6' },
  qualitySelected: { backgroundColor: '#b8f1f2', borderWidth: 1, borderColor: '#18a8b2' },
  qualityText: { color: '#202436', fontSize: 11, fontWeight: '900' },
  qualityRegenerate: { width: '100%', maxWidth: 340, minHeight: 42, justifyContent: 'center', alignItems: 'center', marginBottom: 10, borderRadius: 8, backgroundColor: '#253b47' },
  qualityRegenerateText: { color: '#fff', fontWeight: '800' },
  status: { marginTop: 12, color: '#444', fontSize: 16, textAlign: 'center' },
  note: { marginTop: 18, textAlign: 'center', color: '#666', maxWidth: 320 },
  readyCard: { width: '100%', maxWidth: 340, backgroundColor: '#f5f7fb', borderRadius: 16, padding: 18, marginTop: 10, marginBottom: 18 },
  errorCard: { width: '100%', maxWidth: 340, backgroundColor: '#fff5dd', borderRadius: 16, padding: 18, marginTop: 10, marginBottom: 18 },
  readyTitle: { fontSize: 20, fontWeight: '800', marginBottom: 8, textAlign: 'center' },
  readyText: { textAlign: 'center', color: '#333', marginBottom: 8 },
  readySubtext: { textAlign: 'center', color: '#666', fontSize: 14, marginBottom: 4 },
  warning: { textAlign: 'center', color: '#9a5a00', marginTop: 8, fontSize: 12 },
  actions: { width: '100%', maxWidth: 300, gap: 12 },
  primaryButton: { backgroundColor: '#18c6d1', paddingVertical: 15, borderRadius: 12, alignItems: 'center' },
  secondaryButton: { backgroundColor: '#5b5f97', paddingVertical: 15, borderRadius: 12, alignItems: 'center' },
  darkButton: { backgroundColor: '#444', paddingVertical: 15, borderRadius: 12, alignItems: 'center' },
  buttonText: { color: '#fff', fontWeight: '800', fontSize: 16 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: '#fff' },
});
