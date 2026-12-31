import type { RepairReport, RegionReport } from './intelligenceApi';
import { create } from 'zustand';
import { createJSONStorage, persist } from 'zustand/middleware';
import { Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { clearSessionToken, readSessionToken, writeSessionToken } from './sessionStorage';
import { appendRevision, currentRevision, redoRevision, resetRevisions, undoRevision } from './modelHistory';
import { historyFromProject, type ServerProject } from './projectMapping';
import { setProjectCursor } from './projectsApi';

export type LicenseStatus = 'OK' | 'RESTRICTED' | 'UNKNOWN';
export type Novelty = 'COMMON' | 'SOMEWHAT_UNIQUE' | 'UNIQUE';
export type CaptureMode = 'single' | 'multi';

export type MatchCandidate = {
  hosted?: boolean;
  externalUrl?: string;
  id: string;
  title: string;
  similarity: number;
  license: LicenseStatus;
  previewUrl?: string;
};

export type ScanImage = {
  uri: string;
  label?: string;
  confidence?: number;
};

export type ModelRevision = {
  url: string;
  name: string;
  stlUrl?: string;
  providerKind: string;
  changeKind?: 'geometry' | 'visual_only';
  summary?: string;
  jobId?: string;
  revisionId?: string;
  unavailableReason?: string;
  scaleStatus?: 'unknown' | 'calibrated';
  calibration?: { axis: 'width' | 'depth' | 'height'; value_mm: number; source_measurement: string };
  validation?: {
    repair_report?: RepairReport;
    region_report?: RegionReport;
    watertight: boolean;
    mesh_integrity: { winding_consistent: boolean; body_count: number; vertices: number; faces: number };
    scale_status: 'unknown' | 'calibrated';
    dimensions_mm: { width: number; depth: number; height: number } | null;
    dimensions_model_units: { width: number; depth: number; height: number } | null;
    minimum_feature_thickness_mm: number | null;
    minimum_feature_thickness_status: 'not_measured' | 'measured';
    axis_convention?: 'y_up' | 'legacy_z_up';
    up_axis?: 'y' | 'z';
    warnings: string[];
  };
};

export type UserProfile = {
  name?: string;
  interests: string[];
  skillLevel?: 'beginner' | 'intermediate' | 'advanced';
};

type JobStatus = 'created' | 'uploaded' | 'processing' | 'done' | 'error';

type SnapState = {
  // New one-photo MVP flow
  heroUri?: string;
  cutoutUri?: string;
  targetLabel?: string;
  captured: ScanImage[];
  generatedModelUrl?: string;
  generatedModelName?: string;
  generatedStlUrl?: string;
  generatedProviderKind?: string;
  reconstructionQuality?: 'FAST' | 'STANDARD' | 'HIGH_QUALITY';
  preprocessingReport?: {
    quality_mode: 'FAST' | 'STANDARD' | 'HIGH_QUALITY';
    source_dimensions: [number, number];
    output_dimensions: [number, number];
    foreground_segmenter: string;
    object_crop_applied: boolean;
    resized: boolean;
    source_images: number;
    hidden_surfaces: string;
  };
  hiddenSurfaceUncertainty?: string;
  reconstructionWarnings: string[];
  modelUrl?: string;
  downloadUrl?: string;
  modelHistory: ModelRevision[];
  modelHistoryIndex: number;
  /** Transient, shared mutation lock; never persisted. */
  modelMutation?: "repair" | "editor" | "cleanup" | "region";
  beginModelMutation: (owner: "repair" | "editor" | "cleanup" | "region") => boolean;
  endModelMutation: (owner: "repair" | "editor" | "cleanup" | "region") => void;
  projectId?: string;
  projectName?: string;
  projectSyncError?: string;
  geometryJobId?: string;
  geometryIdempotencyKey?: string;
  /** Explicit user request for a NEW paid reconstruction. Never persisted. */
  reconstructionIntent?: 'new';
  /** off: send the photo as-is. auto: heuristic outline must be confident. confirmed: the user reviewed a crop/mask preview. */
  isolationMode: 'off' | 'auto' | 'confirmed';
  /** Normalised [left, top, right, bottom] in 0..1 of the original photo. Only used with isolationMode 'confirmed'. */
  isolationCropBox?: [number, number, number, number];
  isolationMaskBackground: boolean;
  setIsolationMode: (mode: 'off' | 'auto' | 'confirmed') => void;
  setIsolationSelection: (cropBox?: [number, number, number, number], maskBackground?: boolean) => void;
  hasHydrated: boolean;
  sessionChecked: boolean;

  setHeroUri: (uri?: string) => void;
  setCutoutUri: (uri?: string) => void;
  setTargetLabel: (label?: string) => void;
  setModelLinks: (modelUrl?: string, downloadUrl?: string) => void;
  addCaptured: (image: ScanImage) => void;
  setGeneratedModel: (url?: string, name?: string) => void;
  setGeneratedExport: (stlUrl?: string, providerKind?: string) => void;
  setReconstructionDetails: (quality?: 'FAST' | 'STANDARD' | 'HIGH_QUALITY', preprocessing?: SnapState['preprocessingReport'], uncertainty?: string, warnings?: string[]) => void;
  initializeModelHistory: (revision: ModelRevision) => void;
  setProject: (id?: string, name?: string) => void;
  setGeometryJobId: (id?: string) => void;
  setGeometryIdempotencyKey: (key?: string) => void;
  setReconstructionIntent: (intent?: 'new') => void;
  setHasHydrated: (value: boolean) => void;
  setSessionChecked: (value: boolean) => void;
  loadProject: (project: ServerProject) => void;
  applyModelRevision: (revision: ModelRevision) => void;
  undoModelEdit: () => void;
  redoModelEdit: () => void;
  resetModelEdits: () => void;
  clear: () => void;

  // Compatibility with the larger existing app
  captureMode: CaptureMode;
  burstUris: string[];
  jobId?: string;
  jobStatus?: JobStatus;
  previewUrl?: string;
  modelDownloadUrl?: string;
  maskUri?: string;
  tapPoint?: { x: number; y: number };
  matches: MatchCandidate[];
  novelty?: Novelty;
  selectedMatchId?: string;
  sessionId: string;
  structuralParams: any;
  structuralReport?: any;
  lastStrengthen?: { before: any; after: any; delta: number };
  visionClassify?: any;
  visionDraft?: any;
  visionSegment?: any;
  visionPreviewUrl?: string;
  visionReconstruct?: any;
  userProfile: UserProfile;
  authToken?: string;
  currentUser?: any;
  correctedFamily?: string;
  selectedPrinter?: any;
  printRequest?: any;
  sharedDesign?: any;

  setCaptureMode: (mode: CaptureMode) => void;
  setCapture: (heroUri?: string, burstUris?: string[]) => void;
  setJob: (jobId?: string) => void;
  setJobStatus: (status?: JobStatus) => void;
  setJobResultLinks: (previewUrl?: string, modelDownloadUrl?: string) => void;
  setTapPoint: (x: number, y: number) => void;
  setMask: (maskUri?: string) => void;
  setMatches: (matches: MatchCandidate[], novelty: Novelty) => void;
  selectMatch: (id?: string) => void;
  setStructuralParams: (p: any) => void;
  setStructuralReport: (r: any) => void;
  setLastStrengthen: (ls?: { before: any; after: any; delta: number }) => void;
  setVisionClassify: (v: any) => void;
  setVisionDraft: (v: any) => void;
  setVisionSegment: (v: any) => void;
  setVisionPreviewUrl: (v?: string) => void;
  setVisionReconstruct: (v: any) => void;
  setUserProfile: (profile: Partial<UserProfile>) => void;
  setAuth: (token?: string, user?: any) => void;
  restoreSessionToken: () => Promise<void>;
  clearLegacyPersistedAuth: () => void;
  setCorrectedFamily: (family?: string) => void;
  setSelectedPrinter: (printer?: any) => void;
  setPrintRequest: (req?: any) => void;
  setSharedDesign: (d?: any) => void;
  reset: () => void;
};

const newSessionId = () => `${Math.random().toString(36).slice(2)}-${Date.now().toString(36)}`;
const initialStructural = {
  thickness: 1.0,
  has_rib: false,
  has_fillet: false,
  hole_count: 0,
  overhang_risk: 0.0,
  cantilever: 0.0,
  aspect_ratio: 1.0,
  joint_type: 'unknown',
};

const resetState = () => ({
  heroUri: undefined,
  cutoutUri: undefined,
  targetLabel: undefined,
  captured: [],
  generatedModelUrl: undefined,
  generatedModelName: undefined,
  generatedStlUrl: undefined,
  generatedProviderKind: undefined,
  reconstructionQuality: undefined,
  preprocessingReport: undefined,
  hiddenSurfaceUncertainty: undefined,
  reconstructionWarnings: [],
  modelUrl: undefined,
  downloadUrl: undefined,
  modelHistory: [],
  modelHistoryIndex: -1,
  projectId: undefined,
  projectName: undefined,
  projectSyncError: undefined,
  geometryJobId: undefined,
  geometryIdempotencyKey: undefined,
  reconstructionIntent: undefined,
  isolationMode: 'off' as const,
  isolationCropBox: undefined,
  isolationMaskBackground: false,
  hasHydrated: false,
  sessionChecked: false,
  captureMode: 'single' as CaptureMode,
  burstUris: [],
  jobId: undefined,
  jobStatus: undefined,
  previewUrl: undefined,
  modelDownloadUrl: undefined,
  maskUri: undefined,
  tapPoint: undefined,
  matches: [],
  novelty: undefined,
  selectedMatchId: undefined,
  sessionId: newSessionId(),
  structuralParams: initialStructural,
  structuralReport: undefined,
  lastStrengthen: undefined,
  visionClassify: undefined,
  visionDraft: undefined,
  visionSegment: undefined,
  visionPreviewUrl: undefined,
  visionReconstruct: undefined,
  correctedFamily: undefined,
  selectedPrinter: undefined,
  printRequest: undefined,
  sharedDesign: undefined,
});

export const useSnapStore = create<SnapState>()(persist((set, get) => {
  const syncCursor = () => {
    const { authToken, projectId, modelHistoryIndex } = get();
    if (!authToken || !projectId || modelHistoryIndex < 0) return;
    setProjectCursor(authToken, projectId, modelHistoryIndex)
      .then(() => set({ projectSyncError: undefined }))
      .catch((error: any) => set({ projectSyncError: error?.message || 'Could not save the revision position.' }));
  };
  return {
  ...resetState(),
  beginModelMutation: (owner) => {
    if (get().modelMutation) return false;
    set({ modelMutation: owner }); return true;
  },
  endModelMutation: (owner) => { if (get().modelMutation === owner) set({ modelMutation: undefined }); },
  userProfile: { interests: [], skillLevel: 'beginner' },
  authToken: undefined,
  currentUser: undefined,

  setHeroUri: (heroUri) => set({ heroUri, isolationMode: 'off', isolationCropBox: undefined, isolationMaskBackground: false, generatedModelUrl: undefined, generatedModelName: undefined, generatedStlUrl: undefined, generatedProviderKind: undefined, reconstructionQuality: undefined, preprocessingReport: undefined, hiddenSurfaceUncertainty: undefined, reconstructionWarnings: [], modelDownloadUrl: undefined, modelHistory: [], modelHistoryIndex: -1, projectId: undefined, projectName: undefined, projectSyncError: undefined, geometryJobId: undefined, geometryIdempotencyKey: undefined, reconstructionIntent: undefined }),
  setCutoutUri: (cutoutUri) => set({ cutoutUri }),
  setTargetLabel: (targetLabel) => set({ targetLabel }),
  addCaptured: (image) => set((state) => ({ captured: [...state.captured, image] })),
  setGeneratedModel: (generatedModelUrl, generatedModelName) => set({ generatedModelUrl, generatedModelName, modelUrl: generatedModelUrl }),
  setGeneratedExport: (generatedStlUrl, generatedProviderKind) => set({ generatedStlUrl, generatedProviderKind }),
  setReconstructionDetails: (reconstructionQuality, preprocessingReport, hiddenSurfaceUncertainty, reconstructionWarnings = []) => set({ reconstructionQuality, preprocessingReport, hiddenSurfaceUncertainty, reconstructionWarnings }),
  initializeModelHistory: (revision) => set({ modelHistory: [revision], modelHistoryIndex: 0 }),
  setProject: (projectId, projectName) => set({ projectId, projectName, projectSyncError: undefined }),
  setGeometryJobId: (geometryJobId) => set({ geometryJobId }),
  setGeometryIdempotencyKey: (geometryIdempotencyKey) => set({ geometryIdempotencyKey }),
  setReconstructionIntent: (reconstructionIntent) => set({ reconstructionIntent }),
  setHasHydrated: (hasHydrated) => set({ hasHydrated }),
  loadProject: (project) => set(() => {
    const { history, index } = historyFromProject(project);
    const revision = history[index];
    const usable = revision && !revision.unavailableReason;
    return {
      projectId: project.id,
      projectName: project.name,
      projectSyncError: undefined,
      targetLabel: project.label,
      modelHistory: history,
      modelHistoryIndex: index,
      generatedModelUrl: usable ? revision.url : undefined,
      generatedModelName: usable ? revision.name : undefined,
      generatedStlUrl: usable ? revision.stlUrl : undefined,
      generatedProviderKind: revision?.providerKind,
      modelDownloadUrl: usable ? revision.url : undefined,
      modelUrl: usable ? revision.url : undefined,
      reconstructionWarnings: [],
    };
  }),
  applyModelRevision: (revision) => set((state) => {
    const next = appendRevision(state.modelHistory, state.modelHistoryIndex, revision);
    return { modelHistory: next.history, modelHistoryIndex: next.index, generatedModelUrl: revision.url, generatedModelName: revision.name, generatedStlUrl: revision.stlUrl, generatedProviderKind: revision.providerKind, modelDownloadUrl: revision.url, modelUrl: revision.url };
  }),
  undoModelEdit: () => { if (get().modelMutation) return; set((state) => {
    const next = undoRevision(state.modelHistory, state.modelHistoryIndex);
    const revision = currentRevision(next);
    return revision ? { modelHistoryIndex: next.index, generatedModelUrl: revision.url, generatedModelName: revision.name, generatedStlUrl: revision.stlUrl, generatedProviderKind: revision.providerKind, modelDownloadUrl: revision.url, modelUrl: revision.url } : {};
  }); syncCursor(); },
  redoModelEdit: () => { if (get().modelMutation) return; set((state) => {
    const next = redoRevision(state.modelHistory, state.modelHistoryIndex);
    const revision = currentRevision(next);
    return revision ? { modelHistoryIndex: next.index, generatedModelUrl: revision.url, generatedModelName: revision.name, generatedStlUrl: revision.stlUrl, generatedProviderKind: revision.providerKind, modelDownloadUrl: revision.url, modelUrl: revision.url } : {};
  }); syncCursor(); },
  resetModelEdits: () => { if (get().modelMutation) return; set((state) => {
    const next = resetRevisions(state.modelHistory);
    const revision = currentRevision(next);
    return revision ? { modelHistoryIndex: next.index, generatedModelUrl: revision.url, generatedModelName: revision.name, generatedStlUrl: revision.stlUrl, generatedProviderKind: revision.providerKind, modelDownloadUrl: revision.url, modelUrl: revision.url } : {};
  }); syncCursor(); },
  setModelLinks: (modelUrl, downloadUrl) => set({ modelUrl, downloadUrl, generatedModelUrl: modelUrl }),
  clear: () => set({ ...resetState(), hasHydrated: get().hasHydrated, sessionChecked: get().sessionChecked }),

  setCaptureMode: (captureMode) => set({ captureMode }),
  setCapture: (heroUri, burstUris = []) => set({ heroUri, burstUris }),
  setJob: (jobId) => set({ jobId }),
  setJobStatus: (jobStatus) => set({ jobStatus }),
  setJobResultLinks: (previewUrl, modelDownloadUrl) => set({ previewUrl, modelDownloadUrl }),
  setTapPoint: (x, y) => set({ tapPoint: { x, y } }),
  setMask: (maskUri) => set({ maskUri }),
  setMatches: (matches, novelty) => set({ matches, novelty }),
  selectMatch: (selectedMatchId) => set({ selectedMatchId }),
  setStructuralParams: (p) => set({ structuralParams: { ...get().structuralParams, ...p } }),
  setStructuralReport: (structuralReport) => set({ structuralReport }),
  setLastStrengthen: (lastStrengthen) => set({ lastStrengthen }),
  setVisionClassify: (visionClassify) => set({ visionClassify }),
  setVisionDraft: (visionDraft) => set({ visionDraft }),
  setVisionSegment: (visionSegment) => set({ visionSegment }),
  setIsolationMode: (isolationMode) => set(isolationMode === 'confirmed' ? { isolationMode } : { isolationMode, isolationCropBox: undefined }),
  setIsolationSelection: (isolationCropBox, isolationMaskBackground = false) => set({ isolationCropBox, isolationMaskBackground }),
  setVisionPreviewUrl: (visionPreviewUrl) => set({ visionPreviewUrl }),
  setVisionReconstruct: (visionReconstruct) => set({ visionReconstruct }),
  setUserProfile: (profile) =>
    set({ userProfile: { ...get().userProfile, ...profile, interests: profile.interests ?? get().userProfile.interests } }),
  setAuth: (authToken, currentUser) => {
    if (!authToken) {
      set({ ...resetState(), hasHydrated: get().hasHydrated, sessionChecked: true, authToken: undefined, currentUser: undefined, userProfile: { interests: [], skillLevel: 'beginner' }, sessionId: newSessionId() });
      void clearSessionToken().catch((error: any) => set({ projectSyncError: error?.message || 'Could not clear the secure session.' }));
      return;
    }
    set({ authToken, currentUser });
    void writeSessionToken(authToken).catch((error: any) => set({ projectSyncError: error?.message || 'Could not securely store the session.' }));
  },
  restoreSessionToken: async () => {
    try {
      const token = await readSessionToken();
      if (token) set({ authToken: token });
    } catch (error: any) {
      set({ projectSyncError: error?.message || 'Could not restore the secure session.' });
    } finally {
      set({ sessionChecked: true });
    }
  },
    setSessionChecked: (sessionChecked) => set({ sessionChecked }),
  clearLegacyPersistedAuth: () => set({ authToken: undefined, currentUser: undefined }),
  setCorrectedFamily: (correctedFamily) => set({ correctedFamily }),
  setSelectedPrinter: (selectedPrinter) => set({ selectedPrinter }),
  setPrintRequest: (printRequest) => set({ printRequest }),
  setSharedDesign: (sharedDesign) => set({ sharedDesign }),
  reset: () => set({ ...resetState(), hasHydrated: get().hasHydrated, sessionChecked: get().sessionChecked }),
  };
}, {
  name: 'dragonfly-alpha-result',
  storage: createJSONStorage(() => Platform.OS === 'web' && typeof window !== 'undefined' ? window.localStorage : AsyncStorage),
  partialize: (state) => ({
    targetLabel: state.targetLabel,
    generatedModelUrl: state.generatedModelUrl,
    generatedModelName: state.generatedModelName,
    generatedStlUrl: state.generatedStlUrl,
    generatedProviderKind: state.generatedProviderKind,
    reconstructionQuality: state.reconstructionQuality,
    preprocessingReport: state.preprocessingReport,
    hiddenSurfaceUncertainty: state.hiddenSurfaceUncertainty,
    reconstructionWarnings: state.reconstructionWarnings,
    modelDownloadUrl: state.modelDownloadUrl,
    modelHistory: state.modelHistory,
    modelHistoryIndex: state.modelHistoryIndex,
    projectId: state.projectId,
    projectName: state.projectName,
    geometryJobId: state.geometryJobId,
    geometryIdempotencyKey: state.geometryIdempotencyKey,
    currentUser: state.currentUser,
  }),
  onRehydrateStorage: () => (state) => {
    state?.clearLegacyPersistedAuth();
    state?.setHasHydrated(true);
  },
}));
