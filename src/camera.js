export class CameraError extends Error {
  constructor(message, cause) {
    super(message, { cause });
    this.name = 'CameraError';
  }
}

/**
 * Ideal-only constraints. `facingMode: user` is a preference, never a hard
 * requirement, so unusual cameras and virtual devices can still be used.
 */
const CAMERA_CONSTRAINTS = Object.freeze([
  // Highest native 16:9 mode first (MacBook FaceTime HD supports 1080p on
  // recent models). These are ideals, not exact: if the device tops out at
  // 720p the browser grants its maximum and getCameraInfo reports the actual
  // granted mode - we never claim an upscaled mode as native.
  { width: { ideal: 1920 }, height: { ideal: 1080 }, frameRate: { ideal: 30 }, facingMode: 'user' },
  { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 }, facingMode: 'user' },
  { width: { ideal: 960 }, height: { ideal: 540 }, frameRate: { ideal: 30 }, facingMode: 'user' },
  { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 }, facingMode: 'user' },
  { facingMode: 'user' },
]);

function constraintsFor(profile, deviceId) {
  const video = { ...profile };
  if (deviceId) video.deviceId = { exact: deviceId };
  return { audio: false, video };
}

/** Try progressively simpler modes; stop any stream that arrives too late. */
async function requestStream(deviceId) {
  let lastError;
  for (const profile of CAMERA_CONSTRAINTS) {
    let timer;
    let timedOut = false;
    const attempt = navigator.mediaDevices.getUserMedia(constraintsFor(profile, deviceId));
    try {
      const stream = await Promise.race([
        attempt,
        new Promise((_, reject) => {
          timer = window.setTimeout(() => {
            timedOut = true;
            reject(new DOMException('Camera request timed out', 'TimeoutError'));
          }, 12000);
        }),
      ]);
      window.clearTimeout(timer);
      return stream;
    } catch (error) {
      window.clearTimeout(timer);
      if (timedOut) {
        attempt.then((stream) => stream.getTracks().forEach((track) => track.stop())).catch(() => {});
      }
      lastError = error;
    }
  }
  throw lastError ?? new Error('No camera configuration was accepted.');
}

function stopStream(video, stream) {
  if (stream) {
    for (const track of stream.getTracks()) track.stop();
  }
  if (video) video.srcObject = null;
}

export async function startCamera(video, { deviceId = null } = {}) {
  if (!navigator.mediaDevices?.getUserMedia) {
    throw new CameraError('This browser does not expose a camera API.');
  }

  stopStream(video, video.srcObject);

  let stream;
  try {
    stream = await requestStream(deviceId);
  } catch (error) {
    const message =
      error?.name === 'NotAllowedError'
        ? 'Camera permission was denied. Allow camera access, then enter the experience again.'
        : error?.name === 'NotFoundError' || error?.name === 'OverconstrainedError'
          ? 'The selected camera was not found. Choose another camera in settings.'
          : `The camera could not start: ${error?.message ?? 'unknown error'}`;
    throw new CameraError(message, error);
  }

  video.srcObject = stream;
  video.muted = true;
  video.playsInline = true;
  video.autoplay = true;

  try {
    await Promise.all([
      video.play(),
      new Promise((resolve, reject) => {
        if (video.readyState >= 1) {
          resolve();
          return;
        }
        video.addEventListener('loadedmetadata', resolve, { once: true });
        video.addEventListener('error', () => reject(new CameraError('The camera stream ended unexpectedly.')), {
          once: true,
        });
      }),
    ]);
  } catch (error) {
    stopStream(video, stream);
    throw error;
  }

  return {
    stream,
    stop() {
      stopStream(video, stream);
    },
  };
}

export async function listCameras() {
  if (!navigator.mediaDevices?.enumerateDevices) return [];
  const devices = await navigator.mediaDevices.enumerateDevices();
  return devices
    .filter((device) => device.kind === 'videoinput')
    .map((device, index) => ({
      deviceId: device.deviceId,
      label: device.label || `Camera ${index + 1}`,
    }));
}

/**
 * Contain-fit geometry. A card-style cover crop hides hands on 4:3 and 16:10
 * feeds, so the stage now preserves the complete camera image and exposes the
 * exact rect to both the video element and the calibration guide.
 */
export function getVideoLayout(video, mirror = true, viewport = null) {
  const width = Math.max(viewport?.width ?? window.innerWidth, 1);
  const height = Math.max(viewport?.height ?? window.innerHeight, 1);
  const videoWidth = Math.max(video?.videoWidth || 1280, 1);
  const videoHeight = Math.max(video?.videoHeight || 720, 1);
  const scale = Math.min(width / videoWidth, height / videoHeight);
  const renderedWidth = videoWidth * scale;
  const renderedHeight = videoHeight * scale;
  const offsetX = (width - renderedWidth) * 0.5;
  const offsetY = (height - renderedHeight) * 0.5;

  return {
    fitMode: 'contain',
    mirror: Boolean(mirror),
    videoWidth,
    videoHeight,
    viewportWidth: width,
    viewportHeight: height,
    renderedWidth,
    renderedHeight,
    offsetX,
    offsetY,
  };
}

/** Backwards-compatible name used by older integration scripts. */
export const getVideoMetrics = getVideoLayout;

/** Map raw MediaPipe coordinates to the displayed, mirrored camera stage. */
export function normalizedToViewport(point, video, mirror = true) {
  const layout = getVideoLayout(video, mirror);
  return {
    x: layout.offsetX + (layout.mirror ? 1 - point.x : point.x) * layout.renderedWidth,
    y: layout.offsetY + point.y * layout.renderedHeight,
  };
}

/** Keep the element, guide and landmark mapping driven by one geometry. */
export function applyCameraLayout(video, mirror = true, stage = null) {
  const layout = getVideoLayout(video, mirror);
  video.style.left = `${layout.offsetX}px`;
  video.style.top = `${layout.offsetY}px`;
  video.style.width = `${layout.renderedWidth}px`;
  video.style.height = `${layout.renderedHeight}px`;
  video.style.objectFit = 'fill';
  video.style.transform = layout.mirror ? 'scaleX(-1)' : 'none';

  if (stage) {
    stage.style.setProperty('--camera-left', `${layout.offsetX}px`);
    stage.style.setProperty('--camera-top', `${layout.offsetY}px`);
    stage.style.setProperty('--camera-width', `${layout.renderedWidth}px`);
    stage.style.setProperty('--camera-height', `${layout.renderedHeight}px`);
  }
  return layout;
}

export function getCameraInfo(handle, video, mirror = true) {
  const track = handle?.stream?.getVideoTracks?.()[0];
  const settings = track?.getSettings?.() ?? {};
  return {
    width: video?.videoWidth || settings.width || 1280,
    height: video?.videoHeight || settings.height || 720,
    frameRate: settings.frameRate ?? null,
    deviceId: settings.deviceId ?? null,
    label: track?.label ?? null,
    mirror: Boolean(mirror),
    fitMode: 'contain',
    layout: getVideoLayout(video, mirror),
  };
}
