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
    // Inference-only downsample. The displayed webcam stays at native
    // capture resolution (up to 1080p); MediaPipe receives a <=640px-wide
    // copy, which is all hand landmarks need and keeps inference cheap.
    this.inferenceCanvas = null;
    this.inferenceContext = null;
  }

  /** Video, or a downscaled canvas copy when the capture exceeds 640px wide. */
  inferenceSource(video) {
    const width = video.videoWidth || 0;
    const height = video.videoHeight || 0;
    if (!width || !height || width <= 640 || typeof document === 'undefined') return video;
    if (!this.inferenceCanvas) {
      this.inferenceCanvas = document.createElement('canvas');
      this.inferenceContext = this.inferenceCanvas.getContext('2d', { alpha: false });
    }
    const targetWidth = 640;
    const targetHeight = Math.max(1, Math.round((height * targetWidth) / width));
    if (this.inferenceCanvas.width !== targetWidth || this.inferenceCanvas.height !== targetHeight) {
      this.inferenceCanvas.width = targetWidth;
      this.inferenceCanvas.height = targetHeight;
    }
    this.inferenceContext.drawImage(video, 0, 0, targetWidth, targetHeight);
    return this.inferenceCanvas;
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
      const result = this.landmarker.detectForVideo(this.inferenceSource(video), safeTimestamp);
      this.lastInferenceMs = performance.now() - startedAt;
      this.lastUsedTimestampMs = safeTimestamp;
      if (result) {
        // Carry the exact frame instant through the pipeline: nothing downstream
        // may quietly substitute "now" for the timestamp of the video frame.
        result.imageWidth = video.videoWidth || 0;
        result.imageHeight = video.videoHeight || 0;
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
