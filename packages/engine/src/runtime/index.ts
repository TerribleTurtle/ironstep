export type {
  ConfirmedTickEvent,
  ExportedWorkerState,
  HostToWorkerMessage,
  PeerInputHintEntry,
  RemoteTickEntry,
  WorkerErrorEventLike,
  WorkerFrameKind,
  WorkerMessageEventLike,
  WorkerTelemetry,
  WorkerToHostMessage,
  WorkerTransferableLike,
  WorkerTransport,
} from './workerProtocol.ts';

export { DEFAULT_MAX_CONFIRMED_EVENTS } from './hostCore.ts';

export { WorkerHost } from './workerHost.ts';
export type {
  ExportStateOptions,
  InitFromSnapshotOptions,
  InitSessionOptions,
  SimHost,
  ViteHotLike,
  WorkerHostCallbacks,
  WorkerHostOptions,
  WorkerLike,
} from './workerHost.ts';

export { DirectSimHost } from './directSimHost.ts';
export type {
  DirectSimHostBudgetAdvisorOptions,
  DirectSimHostOptions,
  DirectSimHostRollbackOptions,
  DirectSimHostTimelineOptions,
  DirectSimHostTuningOptions,
} from './directSimHost.ts';

export {
  FixedRateTickClockPolicy,
  ManualTickClockPolicy,
} from './tickClockPolicy.ts';
export type { TickClockPolicy } from './tickClockPolicy.ts';

export {
  DEFAULT_BUFFER_POOL_SIZE,
  DEFAULT_MAX_CONFIRMED_EVENTS_PER_FLUSH,
  DEFAULT_MAX_SNAPSHOTS,
  DEFAULT_MAX_STEPS_PER_PUMP,
  DEFAULT_MAX_TOTAL_SNAPSHOT_BYTES,
  DEFAULT_SNAPSHOT_INTERVAL_TICKS,
  MAX_CLOCK_DILATION_RATE,
  MIN_CLOCK_DILATION_RATE,
  WorkerRuntime,
} from './workerRuntime.ts';
export type {
  RuntimeScheduler,
  RuntimeTimerHandle,
  WorkerRuntimeOptions,
} from './workerRuntime.ts';

export { startAsyncSimWorker, startSimWorker } from './startSimWorker.ts';
export type {
  AsyncSimWorkerHandle,
  DedicatedWorkerScopeLike,
} from './startSimWorker.ts';

export {
  DEFAULT_CHAOS_MAX_FRAMES,
  DEFAULT_CHAOS_SYNC_TEST_SEED,
  DEFAULT_MAX_ROLLBACK_FRAMES,
  MAX_INPUT_DELAY_TICKS,
  MAX_ROLLBACK_FRAMES_LIMIT,
  MIN_ROLLBACK_FRAMES,
  RollbackDriver,
  SyncTestMismatchError,
} from './rollbackDriver.ts';
export type {
  AuthoritativeBatchResult,
  ConfirmedTickSnapshot,
  PeerInputHintResult,
  RollbackDriverOptions,
  RollbackReproContext,
} from './rollbackDriver.ts';

export {
  DeterminismCheckError,
  createLocalReproBundle,
  replayBugBundle,
  runDeterminismCheck,
} from './desyncRepro.ts';
export type {
  CreateLocalReproBundleOptions,
  DeterminismCheckFailure,
  DeterminismCheckOptions,
  DeterminismCheckPhase,
  DeterminismCheckResult,
  DeterminismCheckSnapshotBytes,
  LocalReproBundle,
  ReplayBugBundleOptions,
  ReplayBugBundleResult,
  ReplayBugBundleVerdict,
  ReplayClientComparison,
  ReplayDesyncComparison,
  ReplayableBugBundleInput,
  ReplayableClientDiagnosticBugBundle,
  ReplayableDesyncRecord,
  ReplayableRoomBugBundle,
} from './desyncRepro.ts';

export {
  DEFAULT_VISUAL_SMOOTH_CAPACITY,
  DEFAULT_VISUAL_SMOOTH_EPSILON,
  DEFAULT_VISUAL_SMOOTH_HALF_LIFE_MS,
  DEFAULT_VISUAL_SMOOTH_MAX_SNAP,
  VisualErrorSmoother,
} from './visualSmoother.ts';
export type { VisualErrorSmootherOptions } from './visualSmoother.ts';

export {
  CARDINAL_BIT_DOWN,
  CARDINAL_BIT_LEFT,
  CARDINAL_BIT_RIGHT,
  CARDINAL_BIT_UP,
  CARDINAL_MASK_ALL,
  DEFAULT_CARDINAL_MASK_BITS,
  DEFAULT_STICK_DEADZONE_PX,
  DEFAULT_STICK_MAX_RADIUS_PX,
  beginVirtualStick,
  combineHeldMasks,
  createVirtualStickState,
  endVirtualStick,
  quantizeStickVector,
  updateVirtualStick,
} from './virtualStick.ts';
export type {
  CardinalMaskBits,
  VirtualStickBounds,
  VirtualStickConfig,
  VirtualStickDirection8,
  VirtualStickMode,
  VirtualStickQuantization,
  VirtualStickState,
} from './virtualStick.ts';

export {
  DEFAULT_TAP_SLOP_PX,
  TouchPointerSession,
  computePinchStepInto,
  createTouchGestureState,
  isPrimaryPointerButton,
  reduceTouchDown,
  reduceTouchEnd,
  reduceTouchMove,
  tryReleasePointerCapture,
  trySetPointerCapture,
} from './touchGesture.ts';
export type {
  MutablePinchDelta,
  PinchStepResult,
  PointerButtonEventLike,
  PointerCaptureTargetLike,
  SingleFingerDragPolicy,
  TouchDownInput,
  TouchEndInput,
  TouchGestureAction,
  TouchGesturePhase,
  TouchGestureState,
  TouchMoveInput,
  TouchPointerEndOptions,
  TouchPointerMoveResult,
} from './touchGesture.ts';

export {
  COMPACT_SHORT_AXIS_MAX_PX,
  COMPACT_WIDTH_MAX_PX,
  DEFAULT_HAPTIC_COOLDOWN_MS,
  DEFAULT_HAPTIC_PATTERNS,
  HapticController,
  REGULAR_WIDTH_MAX_PX,
  SHORT_LANDSCAPE_MAX_HEIGHT_PX,
  classifyViewportPosture,
  createViewportLifecycle,
} from './viewportLifecycle.ts';
export type {
  EventTargetLike,
  HapticControllerOptions,
  HapticCueIntensity,
  HapticPattern,
  ResizeObserverFactory,
  ResizeObserverInstanceLike,
  ViewportDocumentLike,
  ViewportElementLike,
  ViewportLifecycleHandle,
  ViewportLifecycleOptions,
  ViewportOrientation,
  ViewportPosture,
  ViewportSizeClass,
  ViewportWindowLike,
} from './viewportLifecycle.ts';

export {
  DEFAULT_FPS_SMOOTHING,
  DEFAULT_INITIAL_FPS,
  DEFAULT_MAX_FRAME_DT_MS,
  DEFAULT_MIN_FRAME_DT_MS,
  PresentationDriver,
  lerpQ10ToFloat,
} from './presentationDriver.ts';
export type {
  PresentationDriverOptions,
  PresentationFrameSource,
  PresentationRafHost,
  PresentationStepInfo,
} from './presentationDriver.ts';

export {
  DEFAULT_MAX_PENDING_CONFIRMED_TICKS,
  DEFAULT_PROCEDURAL_AUDIO_CONFIG,
  ProceduralSoundEngine,
  createBrowserAudioBackend,
} from './proceduralAudio.ts';
export type {
  AudioBackendPort,
  AudioBackendState,
  AudioCompressorConfig,
  AudioNoiseBufferPort,
  AudioNoiseLayerParams,
  AudioOscillatorLayerParams,
  ProceduralAudioConfig,
  ProceduralSoundEngineOptions,
  ProceduralSoundEngineRuntimeOptions,
  RollbackFxDispatchOptions,
  SfxBodyLayer,
  SfxChordStep,
  SfxFilterType,
  SfxNoiseKind,
  SfxOscType,
  SfxPriority,
  SfxRecipe,
  SfxTailLayer,
  SfxTransientLayer,
  StorageLike,
} from './proceduralAudio.ts';
