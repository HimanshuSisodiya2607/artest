// =============================================================================
// AR Health Analyzer — app.js
// A WebXR tracking diagnostic tool that explains WHY tracking is (or isn't)
// stable, not just what state it's in. Plain ES modules + Three.js (CDN).
// =============================================================================

import * as THREE from 'https://unpkg.com/three@0.160.0/build/three.module.js';

// -----------------------------------------------------------------------------
// Tunable constants. Every threshold below is a heuristic, not a spec value —
// WebXR does not define "noise" or "motion speed" categories, so these are
// reasonable defaults for a handheld phone and are documented in the README.
// -----------------------------------------------------------------------------
const CONFIG = {
  STABLE_FRAMES_REQUIRED: 20,
  POSITION_DEADZONE_M: 0.004,
  ROTATION_DEADZONE_RAD: 0.017,
  POSITION_JUMP_RESET_M: 0.06,
  ROTATION_JUMP_RESET_RAD: 0.35,
  POSITION_SMOOTHING: 0.18,
  ROTATION_SMOOTHING: 0.18,
  LOST_AFTER_MISSING_FRAMES: 10,

  // Camera motion categories, in metres/second of viewer-position change.
  MOTION_THRESHOLDS: { still: 0.02, slow: 0.08, normal: 0.25, fast: 0.6 },

  // Pose noise categories (mean absolute frame-to-frame hit-test delta).
  NOISE_POSITION_MM: { green: 2.0, amber: 6.0 },
  NOISE_ROTATION_DEG: { green: 0.5, amber: 1.5 },

  // Lighting luminance categories (relative units from XRLightEstimate).
  LIGHT_THRESHOLDS: { excellent: 0.6, good: 0.3, dim: 0.1 },

  // Gaze pitch beyond this (degrees above horizontal) reads as "looking up".
  CEILING_GAZE_DEG: 55,

  DIAGNOSTIC_TICK_MS: 1000,
  ROLLING_WINDOW: 60, // ~1s of samples at 60fps, used for hit-rate / noise
  TIMELINE_MAX_ENTRIES: 40,
  REJECT_LOG_MAX_ENTRIES: 6,
};

const SURFACE_TIPS_NO_PLANE = [
  'Try a wooden table.',
  'Try a tiled or textured floor.',
  'Avoid shiny or reflective surfaces.',
  'Avoid glass and mirrors.',
  'Avoid moving objects in view.',
  'Avoid beds, blankets, and other soft/plain surfaces.',
  'Avoid reflective marble or polished stone.',
];

// -----------------------------------------------------------------------------
// DOM references
// -----------------------------------------------------------------------------
const $ = (id) => document.getElementById(id);

const landing = $('landing');
const enterARBtn = $('enterAR');
const landingNote = $('landingNote');
const deviceInfoEl = $('deviceInfo');

const arOverlay = $('arOverlay');
const glcanvas = $('glcanvas');
const statePill = $('statePill');
const stateLabel = $('stateLabel');
const modePill = $('modePill');
const whyBanner = $('whyBanner');
const whyText = $('whyText');
const healthSheet = $('healthSheet');
const sheetToggle = $('sheetToggle');
const resetBtn = $('resetBtn');
const exitARBtn = $('exitAR');
const placeHint = $('placeHint');

const D = {
  session: $('d-session'), sessionReason: $('d-session-reason'),
  camera: $('d-camera'), cameraReason: $('d-camera-reason'),
  hittest: $('d-hittest'), hittestReason: $('d-hittest-reason'),
  planes: $('d-planes'), planesReason: $('d-planes-reason'),
  quality: $('d-quality'), qualityBar: $('d-quality-bar'),
  stableframes: $('d-stableframes'), stabilityscore: $('d-stabilityscore'),
  rejectlog: $('d-rejectlog'),
  motion: $('d-motion'), motionReason: $('d-motion-reason'),
  posnoise: $('d-posnoise'), rotnoise: $('d-rotnoise'),
  lighting: $('d-lighting'), lightingReason: $('d-lighting-reason'),
  surfacetips: $('d-surfacetips'),
  devicecaps: $('d-devicecaps'),
  fps: $('d-fps'), cpuframe: $('d-cpuframe'), gpuframe: $('d-gpuframe'),
  memory: $('d-memory'), tris: $('d-tris'), drawcalls: $('d-drawcalls'),
  timeline: $('d-timeline'),
  posdrift: $('d-posdrift'), rotdrift: $('d-rotdrift'),
  driftrate: $('d-driftrate'), maxdrift: $('d-maxdrift'), avgdrift: $('d-avgdrift'),
  healthValue: $('healthScoreValue'), healthBadge: $('healthScoreBadge'),
  healthSub: $('healthScoreSub'), healthReasons: $('healthReasons'),
};

// -----------------------------------------------------------------------------
// Small utilities
// -----------------------------------------------------------------------------
function setTag(el, cls, text) {
  el.classList.remove('tag-green', 'tag-amber', 'tag-red');
  if (cls) el.classList.add(cls);
  if (text !== undefined) el.textContent = text;
}

function formatClock(msElapsed) {
  const totalSec = Math.floor(msElapsed / 1000);
  const mm = String(Math.floor(totalSec / 60)).padStart(2, '0');
  const ss = String(totalSec % 60).padStart(2, '0');
  return `${mm}:${ss}`;
}

/** Fixed-capacity ring buffer of numbers with mean/absolute-mean helpers. */
class RollingBuffer {
  constructor(capacity) {
    this.capacity = capacity;
    this.values = [];
  }
  push(v) {
    this.values.push(v);
    if (this.values.length > this.capacity) this.values.shift();
  }
  clear() { this.values.length = 0; }
  get length() { return this.values.length; }
  mean() {
    if (!this.values.length) return 0;
    return this.values.reduce((a, b) => a + b, 0) / this.values.length;
  }
  meanAbs() {
    if (!this.values.length) return 0;
    return this.values.reduce((a, b) => a + Math.abs(b), 0) / this.values.length;
  }
  max() {
    if (!this.values.length) return 0;
    return Math.max(...this.values);
  }
  ratioTrue() {
    if (!this.values.length) return 0;
    return this.values.filter(Boolean).length / this.values.length;
  }
}

// -----------------------------------------------------------------------------
// Device / browser info
// -----------------------------------------------------------------------------
function parseUA() {
  const ua = navigator.userAgent;
  const chromeMatch = ua.match(/(Chrome|CriOS)\/([\d.]+)/);
  const androidMatch = ua.match(/Android\s([\d.]+)/);
  let browser = 'Unknown browser';
  const bMatch = ua.match(/(Chrome|CriOS|Firefox|FxiOS|SamsungBrowser|Edg|OPR)\/([\d.]+)/);
  if (bMatch) browser = `${bMatch[1]} ${bMatch[2]}`;
  return {
    ua,
    browser,
    chromeVersion: chromeMatch ? chromeMatch[2] : 'Not detected',
    androidVersion: androidMatch ? androidMatch[1] : 'Not Android / not detected',
  };
}

async function getHighEntropyDeviceInfo() {
  // User-Agent Client Hints — Chrome-on-Android only, requires a secure
  // context, and may still omit fields depending on permission policy.
  if (!navigator.userAgentData || typeof navigator.userAgentData.getHighEntropyValues !== 'function') {
    return { model: 'Not exposed by browser', platformVersion: null };
  }
  try {
    const hints = await navigator.userAgentData.getHighEntropyValues(['model', 'platformVersion']);
    return {
      model: hints.model || 'Not exposed by browser',
      platformVersion: hints.platformVersion || null,
    };
  } catch (err) {
    return { model: 'Not exposed by browser', platformVersion: null };
  }
}

function getDeviceSummary() {
  const ua = navigator.userAgent;
  const cores = navigator.hardwareConcurrency ? `${navigator.hardwareConcurrency} cores` : 'cores: unknown';
  const mem = navigator.deviceMemory ? `${navigator.deviceMemory} GB RAM` : 'RAM: unknown';
  const dpr = `DPR ${window.devicePixelRatio || 1}`;
  const viewport = `${window.screen.width}×${window.screen.height}`;
  const { browser } = parseUA();
  return { ua, cores, mem, dpr, viewport, browser };
}

async function renderDeviceInfo() {
  const d = getDeviceSummary();
  deviceInfoEl.textContent =
    `Browser:   ${d.browser}\n` +
    `CPU:       ${d.cores}\n` +
    `Memory:    ${d.mem}\n` +
    `Display:   ${d.viewport} @ ${d.dpr}\n` +
    `UA:        ${d.ua}`;
}

// -----------------------------------------------------------------------------
// Landing-screen capability detection
// -----------------------------------------------------------------------------
function setCapability(key, state, valueText) {
  const dot = document.querySelector(`[data-dot="${key}"]`);
  const value = document.querySelector(`[data-value="${key}"]`);
  if (dot) { dot.classList.remove('ok', 'no', 'pending'); dot.classList.add(state); }
  if (value && valueText !== undefined) value.textContent = valueText;
}

async function checkCameraPermission() {
  if (!navigator.permissions || !navigator.permissions.query) {
    setCapability('camera', 'pending', 'Not exposed by browser');
    return;
  }
  try {
    const status = await navigator.permissions.query({ name: 'camera' });
    const map = { granted: ['ok', 'Granted'], denied: ['no', 'Camera permission denied'], prompt: ['pending', 'Will prompt on session start'] };
    const [cls, text] = map[status.state] || ['pending', status.state];
    setCapability('camera', cls, text);
    status.onchange = () => {
      const [c, t] = map[status.state] || ['pending', status.state];
      setCapability('camera', c, t);
    };
  } catch (err) {
    // Some browsers don't recognise 'camera' as a queryable permission name.
    setCapability('camera', 'pending', 'Not queryable — inferred from session start');
  }
}

async function detectCapabilities() {
  await renderDeviceInfo();
  checkCameraPermission();

  if (!('xr' in navigator)) {
    setCapability('xr', 'no', 'Not present');
    setCapability('ar', 'no', 'N/A');
    landingNote.textContent = 'This browser does not expose the WebXR API. Try Chrome on Android.';
    return;
  }
  setCapability('xr', 'ok', 'Present');

  try {
    const supported = await navigator.xr.isSessionSupported('immersive-ar');
    if (supported) {
      setCapability('ar', 'ok', 'Supported');
      enterARBtn.disabled = false;
      landingNote.textContent = 'Hit-test, plane, anchor, and lighting support are confirmed once the session starts.';
    } else {
      setCapability('ar', 'no', 'Unsupported');
      landingNote.textContent = 'This device/browser reports no immersive-ar support.';
    }
  } catch (err) {
    setCapability('ar', 'no', 'Check failed');
    landingNote.textContent = `Support check failed: ${err.message}`;
  }
}

/** Turn a WebXR session-start error into a specific, human explanation. */
function explainSessionError(err) {
  const name = err && err.name;
  switch (name) {
    case 'NotSupportedError':
      return 'Device or browser does not support immersive-ar (missing ARCore or unsupported browser).';
    case 'SecurityError':
      return 'Blocked by a security restriction — the page must be served over HTTPS or localhost.';
    case 'NotAllowedError':
      return 'Camera permission was denied, or the session request was blocked by a user-activation requirement.';
    case 'InvalidStateError':
      return 'A session is already active, or the XR device is in an invalid state.';
    default:
      return err && err.message ? err.message : 'Unknown failure starting the WebXR session.';
  }
}

// =============================================================================
// TrackingStabilizer — raw hit-test poses in, smoothed pose + confidence out.
// Emits a rejection reason every time the stable-frame streak resets, so the
// UI can say *why* (not just that) the counter dropped.
// =============================================================================
class TrackingStabilizer {
  constructor(config, onReject) {
    this.cfg = config;
    this.onReject = onReject || (() => {});
    this.frameIndex = 0;

    this._rawPos = new THREE.Vector3();
    this._rawQuat = new THREE.Quaternion();
    this._prevRawPos = new THREE.Vector3();
    this._prevRawQuat = new THREE.Quaternion();

    this.smoothedPos = new THREE.Vector3();
    this.smoothedQuat = new THREE.Quaternion();
    this._tmpQuat = new THREE.Quaternion();

    // Most recent frame-to-frame deltas, exposed for noise analysis.
    this.lastPosDeltaM = 0;
    this.lastRotDeltaRad = 0;

    this.reset();
  }

  reset() {
    this.hasPrev = false;
    this.hasSmoothed = false;
    this.stableFrames = 0;
    this.missingFrames = 0;
    this.confidence = 'searching';
  }

  update(xrPose) {
    this.frameIndex++;

    if (!xrPose) {
      this.missingFrames++;
      if (this.missingFrames >= this.cfg.LOST_AFTER_MISSING_FRAMES) {
        if (this.hasPrev) {
          this.onReject(this.frameIndex, 'Tracking lost');
        }
        this.hasPrev = false;
        this.stableFrames = 0;
        this.confidence = this.hasSmoothed ? 'lost' : 'searching';
      }
      return;
    }

    this.missingFrames = 0;
    const p = xrPose.transform.position;
    const o = xrPose.transform.orientation;
    this._rawPos.set(p.x, p.y, p.z);
    this._rawQuat.set(o.x, o.y, o.z, o.w);

    if (!this.hasPrev) {
      this._prevRawPos.copy(this._rawPos);
      this._prevRawQuat.copy(this._rawQuat);
      this.hasPrev = true;
      this.stableFrames = 0;
      this.confidence = 'initializing';
      this.lastPosDeltaM = 0;
      this.lastRotDeltaRad = 0;
    } else {
      const posDelta = this._rawPos.distanceTo(this._prevRawPos);
      const rotDelta = this._angleBetween(this._prevRawQuat, this._rawQuat);
      this.lastPosDeltaM = posDelta;
      this.lastRotDeltaRad = rotDelta;

      if (posDelta > this.cfg.POSITION_JUMP_RESET_M || rotDelta > this.cfg.ROTATION_JUMP_RESET_RAD) {
        this.onReject(this.frameIndex, 'Movement too large');
        this.stableFrames = 0;
        this.confidence = 'initializing';
      } else if (posDelta <= this.cfg.POSITION_DEADZONE_M && rotDelta <= this.cfg.ROTATION_DEADZONE_RAD) {
        this.stableFrames++;
        this.confidence = this.stableFrames >= this.cfg.STABLE_FRAMES_REQUIRED ? 'stable' : 'stabilizing';
      } else {
        if (this.stableFrames > 0) this.onReject(this.frameIndex, 'Movement too large');
        this.stableFrames = Math.max(0, this.stableFrames - 2);
        this.confidence = this.stableFrames > 0 ? 'stabilizing' : 'initializing';
      }

      this._prevRawPos.copy(this._rawPos);
      this._prevRawQuat.copy(this._rawQuat);
    }

    if (!this.hasSmoothed) {
      this.smoothedPos.copy(this._rawPos);
      this.smoothedQuat.copy(this._rawQuat);
      this.hasSmoothed = true;
    } else {
      this.smoothedPos.lerp(this._rawPos, this.cfg.POSITION_SMOOTHING);
      this.smoothedQuat.slerp(this._rawQuat, this.cfg.ROTATION_SMOOTHING);
    }
  }

  _angleBetween(qa, qb) {
    this._tmpQuat.copy(qa).invert().multiply(qb);
    const w = THREE.MathUtils.clamp(Math.abs(this._tmpQuat.w), -1, 1);
    return 2 * Math.acos(w);
  }

  get isStable() { return this.confidence === 'stable'; }
}

// =============================================================================
// MotionAnalyzer — camera (viewer) velocity from consecutive XRViewerPoses.
// =============================================================================
class MotionAnalyzer {
  constructor(cfg) {
    this.cfg = cfg;
    this._prevPos = new THREE.Vector3();
    this._hasPrev = false;
    this._prevTime = 0;
    this.speedMps = 0;
    this.forwardY = 0; // +1 = looking straight up, -1 = straight down
  }

  update(viewerPose, timestampMs) {
    if (!viewerPose) return;
    const view = viewerPose.views[0];
    if (!view) return;
    const p = view.transform.position;
    const pos = new THREE.Vector3(p.x, p.y, p.z);

    if (this._hasPrev) {
      const dt = Math.max(1, timestampMs - this._prevTime) / 1000;
      this.speedMps = pos.distanceTo(this._prevPos) / dt;
    }
    this._prevPos.copy(pos);
    this._prevTime = timestampMs;
    this._hasPrev = true;

    // Forward vector (camera looks down -Z) to detect "looking at ceiling".
    const o = view.transform.orientation;
    const q = new THREE.Quaternion(o.x, o.y, o.z, o.w);
    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(q);
    this.forwardY = forward.y;
  }

  get category() {
    const t = this.cfg.MOTION_THRESHOLDS;
    if (this.speedMps < t.still) return 'still';
    if (this.speedMps < t.slow) return 'slow';
    if (this.speedMps < t.normal) return 'normal';
    if (this.speedMps < t.fast) return 'fast';
    return 'very fast';
  }

  get gazePitchDeg() {
    return THREE.MathUtils.radToDeg(Math.asin(THREE.MathUtils.clamp(this.forwardY, -1, 1)));
  }
}

// =============================================================================
// DriftMeter — tracks a placed object's pose relative to where it was placed.
// =============================================================================
class DriftMeter {
  constructor() { this.reset(); }

  reset() {
    this.active = false;
    this.initialPos = null;
    this.initialQuat = null;
    this.placedAt = 0;
    this.lastSampleAt = 0;
    this.lastSampleDriftMm = 0;
    this.maxDriftMm = 0;
    this.samples = [];
    this.currentPosDriftMm = 0;
    this.currentRotDriftDeg = 0;
    this.driftPerSecondMm = 0;
  }

  begin(position, quaternion) {
    this.active = true;
    this.initialPos = position.clone();
    this.initialQuat = quaternion.clone();
    this.placedAt = performance.now();
    this.lastSampleAt = this.placedAt;
    this.lastSampleDriftMm = 0;
    this.maxDriftMm = 0;
    this.samples = [];
  }

  sample(currentPos, currentQuat) {
    if (!this.active) return;
    const posDriftMm = currentPos.distanceTo(this.initialPos) * 1000;
    const rotDriftDeg = THREE.MathUtils.radToDeg(2 * Math.acos(
      THREE.MathUtils.clamp(Math.abs(this.initialQuat.dot(currentQuat)), -1, 1)
    ));
    this.currentPosDriftMm = posDriftMm;
    this.currentRotDriftDeg = rotDriftDeg;
    this.maxDriftMm = Math.max(this.maxDriftMm, posDriftMm);

    const now = performance.now();
    if (now - this.lastSampleAt >= 1000) {
      this.driftPerSecondMm = posDriftMm - this.lastSampleDriftMm;
      this.lastSampleDriftMm = posDriftMm;
      this.lastSampleAt = now;
      this.samples.push(posDriftMm);
    }
  }

  get averageDriftMm() {
    if (!this.samples.length) return 0;
    return this.samples.reduce((a, b) => a + b, 0) / this.samples.length;
  }
}

// =============================================================================
// ARSession — owns the Three.js scene, XR lifecycle, render loop, and every
// diagnostic subsystem feeding the AR Health sheet.
// =============================================================================
class ARSession {
  constructor() {
    this.renderer = null;
    this.scene = null;
    this.camera = null;
    this.reticle = null;
    this.placedObject = null;

    this.session = null;
    this.referenceSpace = null;
    this.viewerSpace = null;
    this.hitTestSource = null;
    this.planeDetectionSupported = false;
    this.lightProbe = null;
    this.lightingSupported = false;
    this.depthSupported = false;

    this.hitTestSupported = false;
    this.anchorsSupported = false;
    this.activeAnchor = null;
    this.currentXRFrame = null;

    this.rejectLog = [];
    this.timeline = [];
    this._lastTimelineState = null;
    this.sessionStartTime = 0;

    this.stabilizer = new TrackingStabilizer(CONFIG, (frameIdx, reason) => this._onReject(frameIdx, reason));
    this.motion = new MotionAnalyzer(CONFIG);
    this.drift = new DriftMeter();

    // Rolling buffers reduced once per second by _diagnosticTick().
    this.hitBuffer = new RollingBuffer(CONFIG.ROLLING_WINDOW);       // booleans: got a hit this frame?
    this.posNoiseBuffer = new RollingBuffer(CONFIG.ROLLING_WINDOW);  // metres
    this.rotNoiseBuffer = new RollingBuffer(CONFIG.ROLLING_WINDOW);  // radians

    this._matrix = new THREE.Matrix4();
    this._lastRawPose = null;
    this._lastHitResult = null;
    this._planeCount = { horizontal: 0, vertical: 0, unknown: 0 };

    this._frameCount = 0;
    this._fpsWindowStart = performance.now();
    this._fps = 0;
    this._renderStart = 0;
    this._lastRenderMs = 0;

    this._deviceCapsRendered = false;
    this._diagnosticTimer = null;

    this._onSelect = this._onSelect.bind(this);
    this._onSessionEnd = this._onSessionEnd.bind(this);
    this._render = this._render.bind(this);
  }

  // ---------------------------------------------------------------- lifecycle
  async start() {
    this._buildScene();

    const sessionInit = {
      requiredFeatures: ['hit-test'],
      optionalFeatures: ['anchors', 'dom-overlay', 'local-floor', 'plane-detection', 'light-estimation', 'depth-sensing'],
      domOverlay: { root: arOverlay },
      depthSensingConfig: { usagePreference: ['cpu-optimized', 'gpu-optimized'], dataFormatPreference: ['luminance-alpha', 'float32'] },
    };

    let session;
    try {
      session = await navigator.xr.requestSession('immersive-ar', sessionInit);
    } catch (err) {
      const reason = explainSessionError(err);
      landingNote.textContent = `Could not start AR session: ${reason}`;
      setCapability('hitTest', 'no', 'Unsupported');
      D.session.textContent = '✗ Failed';
      D.sessionReason.textContent = reason;
      if (err && err.name === 'NotAllowedError') {
        setCapability('camera', 'no', 'Camera permission denied');
      }
      return;
    }

    this.session = session;
    this.sessionStartTime = performance.now();
    this.hitTestSupported = true;
    this.anchorsSupported = !!(session.enabledFeatures && session.enabledFeatures.includes('anchors'));
    this.planeDetectionSupported = !!(session.enabledFeatures && session.enabledFeatures.includes('plane-detection'));
    this.lightingSupported = !!(session.enabledFeatures && session.enabledFeatures.includes('light-estimation'));
    this.depthSupported = !!(session.enabledFeatures && session.enabledFeatures.includes('depth-sensing'));

    setCapability('hitTest', 'ok', 'Supported');
    setCapability('anchors', this.anchorsSupported ? 'ok' : 'no', this.anchorsSupported ? 'Supported' : 'Unsupported');
    setCapability('camera', 'ok', 'Granted');

    D.session.textContent = '✓ Running';
    D.sessionReason.textContent = '';
    D.camera.textContent = 'Granted';
    D.cameraReason.textContent = '';
    modePill.textContent = this.anchorsSupported ? 'ANCHOR MODE' : 'HIT-TEST MODE';

    this.renderer.xr.setReferenceSpaceType('local');
    await this.renderer.xr.setSession(session);
    this.referenceSpace = this.renderer.xr.getReferenceSpace();
    this.viewerSpace = await session.requestReferenceSpace('viewer');

    try {
      this.hitTestSource = await session.requestHitTestSource({ space: this.viewerSpace });
    } catch (err) {
      this.hitTestSource = null;
    }

    if (this.lightingSupported) {
      try { this.lightProbe = await session.requestLightProbe(); }
      catch (err) { this.lightingSupported = false; }
    }

    session.addEventListener('select', this._onSelect);
    session.addEventListener('end', this._onSessionEnd);

    this._renderDeviceCapabilities();
    this._pushTimeline('Session started');

    landing.classList.add('hidden');
    glcanvas.style.display = 'block';
    arOverlay.classList.remove('hidden');

    this.renderer.setAnimationLoop(this._render);
    this._diagnosticTimer = setInterval(() => this._diagnosticTick(), CONFIG.DIAGNOSTIC_TICK_MS);
  }

  _buildScene() {
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera();

    this.renderer = new THREE.WebGLRenderer({ canvas: glcanvas, alpha: true, antialias: true });
    this.renderer.setPixelRatio(window.devicePixelRatio);
    this.renderer.setSize(window.innerWidth, window.innerHeight);
    this.renderer.xr.enabled = true;

    const hemi = new THREE.HemisphereLight(0xffffff, 0x2a2a2a, 1.1);
    this.scene.add(hemi);
    const dir = new THREE.DirectionalLight(0xffffff, 0.9);
    dir.position.set(0.5, 1, 0.25);
    this.scene.add(dir);

    const ring = new THREE.RingGeometry(0.045, 0.06, 40).rotateX(-Math.PI / 2);
    const dot = new THREE.CircleGeometry(0.012, 24).rotateX(-Math.PI / 2);
    this.reticleMat = new THREE.MeshBasicMaterial({ color: 0xe8583d, side: THREE.DoubleSide, transparent: true, opacity: 0.95 });
    const ringMesh = new THREE.Mesh(ring, this.reticleMat);
    const dotMesh = new THREE.Mesh(dot, this.reticleMat);
    this.reticle = new THREE.Group();
    this.reticle.add(ringMesh, dotMesh);
    this.reticle.visible = false;
    this.scene.add(this.reticle);

    window.addEventListener('resize', () => {
      if (!this.renderer) return;
      this.camera.aspect = window.innerWidth / window.innerHeight;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(window.innerWidth, window.innerHeight);
    });
  }

  // ---------------------------------------------------------------- render loop
  _render(timestamp, frame) {
    this._renderStart = performance.now();
    this.currentXRFrame = frame || null;

    if (frame) {
      const viewerPose = frame.getViewerPose(this.referenceSpace);
      this.motion.update(viewerPose, timestamp);

      if (this.hitTestSource) {
        const results = frame.getHitTestResults(this.hitTestSource);
        let pose = null;
        let hitResult = null;
        if (results.length > 0) {
          hitResult = results[0];
          pose = hitResult.getPose(this.referenceSpace);
        }
        this._lastHitResult = hitResult;
        this._lastRawPose = pose;
        this.hitBuffer.push(!!pose);
        if (pose) {
          this.posNoiseBuffer.push(this.stabilizer.lastPosDeltaM);
          this.rotNoiseBuffer.push(this.stabilizer.lastRotDeltaRad);
        }
        this.stabilizer.update(pose);
      }

      if (this.planeDetectionSupported && frame.detectedPlanes) {
        this._countPlanes(frame);
      }

      this._updateReticle();
      this._updateAnchor(frame);

      if (this.placedObject) {
        this.drift.sample(this.placedObject.position, this.placedObject.quaternion);
      }

      this._updateStatePillAndHint();
    }

    this.renderer.render(this.scene, this.camera);
    this._tickFps();
  }

  _countPlanes(frame) {
    let h = 0, v = 0, u = 0;
    frame.detectedPlanes.forEach((plane) => {
      const o = plane.orientation; // 'Horizontal' | 'Vertical' | undefined
      if (o === 'Horizontal') h++;
      else if (o === 'Vertical') v++;
      else u++;
    });
    this._planeCount = { horizontal: h, vertical: v, unknown: u };
  }

  _updateReticle() {
    const s = this.stabilizer;
    if (!s.hasSmoothed || s.confidence === 'searching' || s.confidence === 'lost') {
      this.reticle.visible = false;
      return;
    }
    this.reticle.visible = true;
    this.reticle.position.copy(s.smoothedPos);
    this.reticle.quaternion.copy(s.smoothedQuat);
    this.reticleMat.color.setHex(s.confidence === 'stable' ? 0x59d17c : 0xe8a33d);
  }

  _updateStatePillAndHint() {
    const s = this.stabilizer;
    const key = s.confidence;
    statePill.dataset.state = key;
    stateLabel.textContent = key.toUpperCase();

    placeHint.textContent = s.isStable
      ? 'Tap anywhere to place the cube'
      : `Hold steady — stabilizing (${s.stableFrames}/${CONFIG.STABLE_FRAMES_REQUIRED})`;

    this._pushTimeline(this._timelineLabelFor(key));
  }

  _timelineLabelFor(key) {
    switch (key) {
      case 'searching': return 'Searching';
      case 'initializing': return 'Plane Found';
      case 'stabilizing': return 'Stabilizing';
      case 'stable': return this._lastTimelineState === 'stable' ? null : 'Stable';
      case 'lost': return 'Tracking Lost';
      default: return null;
    }
  }

  _updateAnchor(frame) {
    if (!this.placedObject || !this.activeAnchor) return;
    const anchorPose = frame.getPose(this.activeAnchor.anchorSpace, this.referenceSpace);
    if (anchorPose) {
      const p = anchorPose.transform.position;
      const o = anchorPose.transform.orientation;
      this.placedObject.position.set(p.x, p.y, p.z);
      this.placedObject.quaternion.set(o.x, o.y, o.z, o.w);
    }
  }

  async _onSelect() {
    if (!this.stabilizer.isStable) return;
    if (this.placedObject) return;

    const geo = new THREE.BoxGeometry(0.08, 0.08, 0.08);
    const mat = new THREE.MeshStandardMaterial({ color: 0x4fd1c5, metalness: 0.15, roughness: 0.35 });
    const cube = new THREE.Mesh(geo, mat);
    cube.position.copy(this.stabilizer.smoothedPos);
    cube.quaternion.copy(this.stabilizer.smoothedQuat);
    this.scene.add(cube);
    this.placedObject = cube;
    this.drift.begin(cube.position, cube.quaternion);

    if (this.anchorsSupported && this._lastHitResult && typeof this._lastHitResult.createAnchor === 'function') {
      try {
        const rigidTransform = new XRRigidTransform(
          { x: cube.position.x, y: cube.position.y, z: cube.position.z },
          { x: cube.quaternion.x, y: cube.quaternion.y, z: cube.quaternion.z, w: cube.quaternion.w }
        );
        this.activeAnchor = await this.currentXRFrame.createAnchor(rigidTransform, this.referenceSpace);
      } catch (err) {
        this.activeAnchor = null;
      }
    }

    this.reticle.visible = false;
    this._pushTimeline('Object placed');
  }

  reset() {
    if (this.placedObject) {
      this.scene.remove(this.placedObject);
      this.placedObject.geometry.dispose();
      this.placedObject.material.dispose();
      this.placedObject = null;
    }
    if (this.activeAnchor) {
      try { this.activeAnchor.delete(); } catch (e) { /* no-op */ }
      this.activeAnchor = null;
    }
    this.drift.reset();
    this.stabilizer.reset();
    this.rejectLog = [];
    this._renderRejectLog();
    this._pushTimeline('Reset');
  }

  async end() {
    if (this.session) {
      try { await this.session.end(); } catch (e) { /* already ended */ }
    }
  }

  _onSessionEnd() {
    this.renderer.setAnimationLoop(null);
    if (this._diagnosticTimer) clearInterval(this._diagnosticTimer);
    this.hitTestSource = null;
    this.session = null;

    glcanvas.style.display = 'none';
    arOverlay.classList.add('hidden');
    landing.classList.remove('hidden');

    this.reset();
  }

  // ---------------------------------------------------------------- events
  _onReject(frameIdx, reason) {
    this.rejectLog.push({ frame: frameIdx, reason });
    if (this.rejectLog.length > CONFIG.REJECT_LOG_MAX_ENTRIES) this.rejectLog.shift();
    this._renderRejectLog();
  }

  _pushTimeline(label) {
    if (!label) return;
    if (label === this._lastTimelineState) return;
    this._lastTimelineState = label;
    const entry = { t: performance.now() - this.sessionStartTime, label };
    this.timeline.push(entry);
    if (this.timeline.length > CONFIG.TIMELINE_MAX_ENTRIES) this.timeline.shift();
  }

  // ---------------------------------------------------------------- fps/perf
  _tickFps() {
    this._frameCount++;
    const now = performance.now();
    const elapsed = now - this._fpsWindowStart;
    if (elapsed >= 500) {
      this._fps = Math.round((this._frameCount * 1000) / elapsed);
      this._frameCount = 0;
      this._fpsWindowStart = now;
    }
    this._lastRenderMs = performance.now() - this._renderStart;
  }

  // ---------------------------------------------------------------- device caps
  async _renderDeviceCapabilities() {
    const ua = parseUA();
    const hint = await getHighEntropyDeviceInfo();

    const rows = [
      ['Phone Model', hint.model, hint.model.startsWith('Not') ? 'unk' : 'yes'],
      ['Android Version', ua.androidVersion, ua.androidVersion.startsWith('Not') ? 'unk' : 'yes'],
      ['Chrome Version', ua.chromeVersion, ua.chromeVersion.startsWith('Not') ? 'unk' : 'yes'],
      ['WebXR Spec Version', 'Not exposed via API', 'unk'],
      ['ARCore Available', this.hitTestSupported ? 'Likely (inferred from session)' : 'Unknown', this.hitTestSupported ? 'yes' : 'unk'],
      ['ARCore Version', 'Not exposed via API', 'unk'],
      ['Anchors Supported', this.anchorsSupported ? 'Yes' : 'No', this.anchorsSupported ? 'yes' : 'no'],
      ['Depth API Supported', this.depthSupported ? 'Yes' : 'No', this.depthSupported ? 'yes' : 'no'],
      ['DOM Overlay Supported', (this.session && this.session.domOverlayState) ? 'Yes' : 'Unknown', (this.session && this.session.domOverlayState) ? 'yes' : 'unk'],
      ['Local Floor Supported', (this.session && this.session.enabledFeatures && this.session.enabledFeatures.includes('local-floor')) ? 'Yes' : 'No', 'unk'],
      ['Viewer Space Supported', 'Yes (baseline reference space)', 'yes'],
    ];

    D.devicecaps.innerHTML = `<div class="caps-grid">${rows.map(([k, v, cls]) =>
      `<div class="k">${k}</div><div class="v ${cls}">${v}</div>`
    ).join('')}</div>`;
  }

  _renderRejectLog() {
    if (!this.rejectLog.length) {
      D.rejectlog.innerHTML = '<li class="empty">No rejections yet.</li>';
      return;
    }
    D.rejectlog.innerHTML = this.rejectLog.slice().reverse().map(
      (r) => `<li><span>Frame ${r.frame}</span>rejected — ${r.reason}</li>`
    ).join('');
  }

  _renderTimeline() {
    if (!this.timeline.length) {
      D.timeline.innerHTML = '<li class="empty">No events yet.</li>';
      return;
    }
    D.timeline.innerHTML = this.timeline.slice().reverse().map(
      (e) => `<li><span>${formatClock(e.t)}</span>${e.label}</li>`
    ).join('');
  }

  // ---------------------------------------------------------------- 1Hz diagnostics
  _diagnosticTick() {
    const s = this.stabilizer;
    const hitRate = this.hitBuffer.ratioTrue();
    const posNoiseMm = this.posNoiseBuffer.meanAbs() * 1000;
    const rotNoiseDeg = THREE.MathUtils.radToDeg(this.rotNoiseBuffer.meanAbs());

    // ---- 3. Hit test status + reason -------------------------------------
    const hasHitThisWindow = this.hitBuffer.values.length ? this.hitBuffer.values[this.hitBuffer.values.length - 1] : false;
    if (hasHitThisWindow) {
      D.hittest.textContent = 'Receiving hit test results';
      D.hittestReason.textContent = '';
    } else {
      D.hittest.textContent = 'No hit test results';
      D.hittestReason.textContent = this._diagnoseNoHit();
    }

    // ---- 4. Plane detection -------------------------------------------
    const { horizontal, vertical } = this._planeCount;
    const totalPlanes = horizontal + vertical;
    if (!this.planeDetectionSupported) {
      D.planes.textContent = 'Not supported';
      D.planesReason.textContent = 'This browser/device did not enable the plane-detection feature — falling back to raw hit-test only.';
    } else if (totalPlanes === 0) {
      D.planes.textContent = 'No Plane Found';
      D.planesReason.textContent = this._diagnoseNoHit();
    } else {
      D.planes.textContent = `${horizontal} Horizontal · ${vertical} Vertical (${totalPlanes} total)`;
      D.planesReason.textContent = '';
    }
    document.getElementById('surfaceRecoSection').classList.toggle('hidden', totalPlanes > 0 && this.planeDetectionSupported);

    // ---- 5. Feature point quality ---------------------------------------
    const noiseFactor = 1 - THREE.MathUtils.clamp(posNoiseMm / (CONFIG.NOISE_POSITION_MM.amber * 2), 0, 1);
    const qualityPct = Math.round(THREE.MathUtils.clamp(hitRate * 100 * (0.5 + 0.5 * noiseFactor), 0, 100));
    const qualityLabel = qualityPct >= 90 ? 'Excellent' : qualityPct >= 75 ? 'Good' : qualityPct >= 55 ? 'Medium' : qualityPct >= 35 ? 'Poor' : 'Very Poor';
    D.quality.textContent = `${qualityLabel} — ${qualityPct}%`;
    D.qualityBar.style.width = `${qualityPct}%`;
    D.qualityBar.style.background = qualityPct >= 75 ? 'var(--accent-green)' : qualityPct >= 45 ? 'var(--accent-amber)' : 'var(--accent-red)';

    // ---- 6. Stable frames -------------------------------------------
    D.stableframes.textContent = `${s.stableFrames} / ${CONFIG.STABLE_FRAMES_REQUIRED}`;
    const stabilityScore = Math.round(THREE.MathUtils.clamp((s.stableFrames / CONFIG.STABLE_FRAMES_REQUIRED) * 100, 0, 100));
    D.stabilityscore.textContent = `${stabilityScore}%`;

    // ---- 7. Camera motion -------------------------------------------
    const motionCat = this.motion.category;
    D.motion.textContent = `${motionCat[0].toUpperCase()}${motionCat.slice(1)} (${this.motion.speedMps.toFixed(2)} m/s)`;
    D.motionReason.textContent = (motionCat === 'fast' || motionCat === 'very fast')
      ? 'Move slower for better tracking.'
      : '';

    // ---- 8. Pose noise -------------------------------------------
    const posNoiseTag = posNoiseMm <= CONFIG.NOISE_POSITION_MM.green ? 'tag-green' : posNoiseMm <= CONFIG.NOISE_POSITION_MM.amber ? 'tag-amber' : 'tag-red';
    const rotNoiseTag = rotNoiseDeg <= CONFIG.NOISE_ROTATION_DEG.green ? 'tag-green' : rotNoiseDeg <= CONFIG.NOISE_ROTATION_DEG.amber ? 'tag-amber' : 'tag-red';
    setTag(D.posnoise, posNoiseTag, `${posNoiseMm.toFixed(1)} mm`);
    setTag(D.rotnoise, rotNoiseTag, `${rotNoiseDeg.toFixed(1)}°`);

    // ---- 9. Lighting -------------------------------------------
    const lighting = this._readLighting();
    D.lighting.textContent = lighting.label;
    D.lightingReason.textContent = lighting.reason;

    // ---- 10. Surface recommendation -------------------------------------------
    D.surfacetips.innerHTML = SURFACE_TIPS_NO_PLANE.map((t) => `<li class="tip">${t}</li>`).join('');

    // ---- 12. Performance -------------------------------------------
    D.fps.textContent = String(this._fps);
    D.cpuframe.textContent = `${this._lastRenderMs.toFixed(2)} ms`;
    D.gpuframe.textContent = 'Not exposed by WebXR/WebGL in this browser';
    D.memory.textContent = (performance.memory)
      ? `${(performance.memory.usedJSHeapSize / 1048576).toFixed(1)} MB / ${(performance.memory.jsHeapSizeLimit / 1048576).toFixed(0)} MB`
      : 'Not exposed (non-Chromium browser)';
    const info = this.renderer.info;
    D.tris.textContent = String(info.render.triangles);
    D.drawcalls.textContent = String(info.render.calls);

    // ---- 13. Timeline -------------------------------------------
    this._renderTimeline();

    // ---- 14. Drift meter -------------------------------------------
    if (this.drift.active) {
      D.posdrift.textContent = `${this.drift.currentPosDriftMm.toFixed(1)} mm`;
      D.rotdrift.textContent = `${this.drift.currentRotDriftDeg.toFixed(2)}°`;
      D.driftrate.textContent = `${this.drift.driftPerSecondMm.toFixed(1)} mm/s`;
      D.maxdrift.textContent = `${this.drift.maxDriftMm.toFixed(1)} mm`;
      D.avgdrift.textContent = `${this.drift.averageDriftMm.toFixed(1)} mm`;
    } else {
      D.posdrift.textContent = '—';
      D.rotdrift.textContent = '—';
      D.driftrate.textContent = '—';
      D.maxdrift.textContent = '—';
      D.avgdrift.textContent = '—';
    }

    // ---- WHY banner -------------------------------------------
    this._updateWhyBanner(motionCat, totalPlanes, hasHitThisWindow, lighting);

    // ---- 15. Health score -------------------------------------------
    this._updateHealthScore({ lighting, motionCat, posNoiseMm, rotNoiseDeg, qualityPct, stateConfidence: s.confidence });
  }

  _diagnoseNoHit() {
    const motionCat = this.motion.category;
    if (motionCat === 'fast' || motionCat === 'very fast') {
      return 'Camera moving too fast — hold the phone steadier.';
    }
    if (this.motion.gazePitchDeg > CONFIG.CEILING_GAZE_DEG) {
      return 'Looking at the ceiling — point the camera at a surface like a floor or table.';
    }
    if (this._planeCount.horizontal + this._planeCount.vertical === 0 && !this.stabilizer.hasPrev) {
      return 'Surface not detected — pan slowly across a textured, well-lit surface.';
    }
    if (!this.stabilizer.hasSmoothed) {
      return 'Plane still initializing — keep the surface in view and hold steady.';
    }
    return 'Surface momentarily out of view.';
  }

  _readLighting() {
    if (!this.lightingSupported || !this.lightProbe || !this.currentXRFrame) {
      return { label: 'Unavailable', reason: 'This browser/device did not enable the light-estimation feature.', luminance: null };
    }
    const estimate = this.currentXRFrame.getLightEstimate ? this.currentXRFrame.getLightEstimate(this.lightProbe) : null;
    if (!estimate) {
      return { label: 'Unavailable', reason: 'No light estimate returned this frame.', luminance: null };
    }
    const [r, g, b] = estimate.primaryLightIntensity ? [estimate.primaryLightIntensity.x, estimate.primaryLightIntensity.y, estimate.primaryLightIntensity.z] : [0, 0, 0];
    const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
    const t = CONFIG.LIGHT_THRESHOLDS;
    let label, reason = '';
    if (luminance >= t.excellent) label = 'Excellent';
    else if (luminance >= t.good) label = 'Good';
    else if (luminance >= t.dim) { label = 'Dim'; reason = 'Increase room lighting.'; }
    else { label = 'Very Dark'; reason = 'Increase room lighting.'; }
    return { label: `${label} (${luminance.toFixed(2)})`, reason, luminance };
  }

  _updateWhyBanner(motionCat, totalPlanes, hasHit, lighting) {
    const s = this.stabilizer;
    let text = '';
    let cls = '';

    if (s.confidence === 'stable') {
      text = 'Tracking is stable — safe to place an object.';
      cls = 'ok';
    } else if (motionCat === 'fast' || motionCat === 'very fast') {
      text = 'Camera moving too fast — hold the phone steadier to let tracking catch up.';
      cls = 'bad';
    } else if (this.motion.gazePitchDeg > CONFIG.CEILING_GAZE_DEG) {
      text = 'Looking at the ceiling — point the camera down toward a floor or table.';
      cls = 'bad';
    } else if (lighting.luminance !== null && lighting.luminance < CONFIG.LIGHT_THRESHOLDS.dim) {
      text = 'Room is too dark for reliable feature tracking — increase lighting.';
      cls = 'bad';
    } else if (!hasHit && totalPlanes === 0) {
      text = 'No surface detected yet — pan slowly across a textured surface like a wooden table.';
      cls = '';
    } else if (s.confidence === 'initializing' || s.confidence === 'stabilizing') {
      text = `Surface found, stabilizing — hold steady (${s.stableFrames}/${CONFIG.STABLE_FRAMES_REQUIRED} consistent frames).`;
      cls = '';
    } else if (s.confidence === 'lost') {
      text = 'Tracking lost — return to a previously scanned area or re-scan a surface.';
      cls = 'bad';
    } else {
      text = 'Searching for a surface — move the phone slowly over a textured area.';
      cls = '';
    }

    whyText.textContent = text;
    whyBanner.classList.remove('ok', 'bad');
    if (cls) whyBanner.classList.add(cls);
  }

  _updateHealthScore({ lighting, motionCat, posNoiseMm, rotNoiseDeg, qualityPct, stateConfidence }) {
    const reasons = [];
    let score = 0;

    // Lighting — 15 pts
    let lightPts = 8; // neutral if unavailable
    if (lighting.luminance !== null) {
      if (lighting.luminance >= CONFIG.LIGHT_THRESHOLDS.excellent) { lightPts = 15; reasons.push(['good', 'Excellent lighting']); }
      else if (lighting.luminance >= CONFIG.LIGHT_THRESHOLDS.good) { lightPts = 11; reasons.push(['good', 'Good lighting']); }
      else if (lighting.luminance >= CONFIG.LIGHT_THRESHOLDS.dim) { lightPts = 5; reasons.push(['bad', 'Dim lighting']); }
      else { lightPts = 0; reasons.push(['bad', 'Low light']); }
    }
    score += lightPts;

    // Tracking stability — 30 pts
    const stabilityMap = { stable: 30, stabilizing: 18, initializing: 8, searching: 2, lost: 0 };
    const stabilityPts = stabilityMap[stateConfidence] ?? 2;
    score += stabilityPts;
    if (stateConfidence === 'stable') reasons.push(['good', 'Stable tracking']);
    else if (stateConfidence === 'lost') reasons.push(['bad', 'Tracking lost']);
    else if (stateConfidence === 'searching') reasons.push(['bad', 'No surface found yet']);

    // Pose noise — 20 pts (position + rotation averaged)
    const posNoisePts = posNoiseMm <= CONFIG.NOISE_POSITION_MM.green ? 10 : posNoiseMm <= CONFIG.NOISE_POSITION_MM.amber ? 5 : 0;
    const rotNoisePts = rotNoiseDeg <= CONFIG.NOISE_ROTATION_DEG.green ? 10 : rotNoiseDeg <= CONFIG.NOISE_ROTATION_DEG.amber ? 5 : 0;
    score += posNoisePts + rotNoisePts;
    if (posNoisePts + rotNoisePts >= 15) reasons.push(['good', 'Low pose noise']);
    else if (posNoisePts + rotNoisePts <= 5) reasons.push(['bad', 'High pose noise']);

    // Feature quality — 20 pts
    const qualityPts = Math.round((qualityPct / 100) * 20);
    score += qualityPts;
    if (qualityPct >= 75) reasons.push(['good', 'High feature quality']);
    else if (qualityPct < 40) reasons.push(['bad', 'Poor feature points']);

    // FPS — 15 pts
    const fpsPts = this._fps >= 50 ? 15 : this._fps >= 30 ? 10 : this._fps >= 20 ? 5 : 0;
    score += fpsPts;
    if (this._fps >= 50) reasons.push(['good', 'Good FPS']);
    else if (this._fps < 25 && this._fps > 0) reasons.push(['bad', 'Low FPS']);

    if (motionCat === 'fast' || motionCat === 'very fast') reasons.push(['bad', 'Camera moving too fast']);

    score = Math.round(THREE.MathUtils.clamp(score, 0, 100));

    D.healthValue.textContent = String(score);
    D.healthBadge.classList.remove('warn', 'bad');
    if (score < 50) D.healthBadge.classList.add('bad');
    else if (score < 75) D.healthBadge.classList.add('warn');
    D.healthSub.textContent = score >= 85 ? 'Diagnostics look healthy' : score >= 60 ? 'Some issues detected' : 'Multiple issues detected';

    D.healthReasons.innerHTML = reasons.slice(0, 6).map(([cls, text]) => `<li class="${cls}">${text}</li>`).join('')
      || '<li class="tip">Collecting data…</li>';
  }
}

// -----------------------------------------------------------------------------
// Wiring
// -----------------------------------------------------------------------------
const arSession = new ARSession();

enterARBtn.addEventListener('click', async () => {
  enterARBtn.disabled = true;
  enterARBtn.querySelector('span:last-child').textContent = 'Starting…';
  try {
    await arSession.start();
  } catch (err) {
    landingNote.textContent = `AR session failed to start: ${err.message}`;
  } finally {
    enterARBtn.disabled = false;
    enterARBtn.querySelector('span:last-child').textContent = 'View in AR';
  }
});

resetBtn.addEventListener('click', () => arSession.reset());
exitARBtn.addEventListener('click', () => arSession.end());

sheetToggle.addEventListener('click', () => {
  healthSheet.classList.toggle('collapsed');
});

detectCapabilities();