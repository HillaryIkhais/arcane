const WASM_PATH = '/mediapipe/wasm';
const MODEL_PATH = '/mediapipe/hand_landmarker.task';

export class HandTracker {
  constructor() {
    this.landmarker = null;
    this.delegate = null;
    this.initializationPromise = null;
    // Inference is synchronous, but the render loop and requestVideoFrameCallback
    // can both ask for a result. Guard against two competing detectForVideo calls
    // and record real processing cost for diagnostics.
    this.inFlight = false;
    this.lastUsedTimestampMs = -Infinity;
    this.lastInferenceMs = 0;
    this.lastResultTimestampMs = null;
    this.inferenceCount = 0;
  }

  initialize() {
    if (!this.initializationPromise) {
      this.initializationPromise = this.createLandmarker();
    }
    return this.initializationPromise;
  }

  async createLandmarker() {
    const { FilesetResolver, HandLandmarker } = await import('@mediapipe/tasks-vision');
    const vision = await FilesetResolver.forVisionTasks(WASM_PATH);

    try {
      this.landmarker = await HandLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath: MODEL_PATH,
          delegate: 'GPU',
        },
        runningMode: 'VIDEO',
        numHands: 2,
        // Slightly permissive thresholds keep a hand that is visibly in frame
        // from being discarded because one landmark dipped under 0.58.
        minHandDetectionConfidence: 0.5,
        minHandPresenceConfidence: 0.5,
        minTrackingConfidence: 0.5,
      });
      this.delegate = 'GPU';
    } catch (gpuError) {
      console.warn('MediaPipe GPU initialization failed; falling back to CPU.', gpuError);
      this.landmarker = await HandLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath: MODEL_PATH,
          delegate: 'CPU',
        },
        runningMode: 'VIDEO',
        numHands: 2,
        minHandDetectionConfidence: 0.5,
        minHandPresenceConfidence: 0.5,
        minTrackingConfidence: 0.5,
      });
      this.delegate = 'CPU';
    }

    return this;
  }

  detect(video, timestampMs) {
    if (!this.landmarker || video.readyState < 2 || this.inFlight) return null;

    // MediaPipe VIDEO mode requires strictly increasing timestamps.
    const safeTimestamp = Number.isFinite(timestampMs)
      ? Math.max(timestampMs, this.lastUsedTimestampMs + 1)
      : this.lastUsedTimestampMs + 1;

    this.inFlight = true;
    const startedAt = performance.now();
    try {
      const result = this.landmarker.detectForVideo(video, safeTimestamp);
      this.lastInferenceMs = performance.now() - startedAt;
      this.lastUsedTimestampMs = safeTimestamp;
      if (result) {
        // Carry the exact frame instant through the pipeline: nothing downstream
        // may quietly substitute "now" for the timestamp of the video frame.
        result.frameTimestampMs = safeTimestamp;
        result.inferenceDurationMs = this.lastInferenceMs;
        result.inferenceCompletedAtMs = performance.now();
        this.lastResultTimestampMs = safeTimestamp;
        this.inferenceCount += 1;
      }
      return result;
    } finally {
      this.inFlight = false;
    }
  }

  close() {
    this.landmarker?.close();
    this.landmarker = null;
    this.initializationPromise = null;
    this.inFlight = false;
    this.lastUsedTimestampMs = -Infinity;
  }
}
