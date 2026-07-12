// =============================================================================
// AR Stability Test — app.js
// A WebXR tracking diagnostic tool: hit-test noise, stabilization, anchors.
// Plain ES modules + Three.js (CDN). No build step.
// =============================================================================

import * as THREE from 'https://unpkg.com/three@0.160.0/build/three.module.js';

// -----------------------------------------------------------------------------
// Tunable constants — the knobs that shape stabilization behaviour.
// -----------------------------------------------------------------------------
const CONFIG = {
  // How many consecutive "consistent" hit-test frames are required before
  // the reticle is considered STABLE and placement is allowed.
  STABLE_FRAMES_REQUIRED: 20,

  // Frame-to-frame movement below this (metres) is treated as noise and
  // ignored when deciding whether tracking is "consistent".
  POSITION_DEADZONE_M: 0.004,

  // Frame-to-frame rotation below this (radians) is treated as noise.
  ROTATION_DEADZONE_RAD: 0.017, // ~1 degree

  // A single frame moving further than this instantly resets the stable count
  // (a real jump/re-detection, not noise).
  POSITION_JUMP_RESET_M: 0.06,
  ROTATION_JUMP_RESET_RAD: 0.35, // ~20 degrees

  // Exponential smoothing factors applied to the *displayed* reticle pose.
  // Lower = smoother / laggier. Higher = snappier / more raw.
  POSITION_SMOOTHING: 0.18,
  ROTATION_SMOOTHING: 0.18,

  // How many frames without a hit-test result before we drop back to SEARCHING.
  LOST_AFTER_MISSING_FRAMES: 10,
};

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
const debugPanel = $('debugPanel');
const debugToggle = $('debugToggle');
const resetBtn = $('resetBtn');
const exitARBtn = $('exitAR');
const placeHint = $('placeHint');

const dbg = {
  webxr: $('dbg-webxr'),
  hittest: $('dbg-hittest'),
  anchors: $('dbg-anchors'),
  trackingstate: $('dbg-trackingstate'),
  stableframes: $('dbg-stableframes'),
  confidence: $('dbg-confidence'),
  fps: $('dbg-fps'),
  rendertime: $('dbg-rendertime'),
  currentmode: $('dbg-currentmode'),
  rawhit: $('dbg-rawhit'),
  stabilized: $('dbg-stabilized'),
  xranchor: $('dbg-xranchor'),
  position: $('dbg-position'),
  rotation: $('dbg-rotation'),
  browser: $('dbg-browser'),
  device: $('dbg-device'),
};

// -----------------------------------------------------------------------------
// Device / browser info (used both on the landing screen and debug overlay)
// -----------------------------------------------------------------------------
function getDeviceSummary() {
  const ua = navigator.userAgent;
  const uaData = navigator.userAgentData;
  const platform = (uaData && uaData.platform) || navigator.platform || 'unknown';
  const mem = navigator.deviceMemory ? `${navigator.deviceMemory} GB RAM` : 'RAM: unknown';
  const cores = navigator.hardwareConcurrency ? `${navigator.hardwareConcurrency} cores` : 'cores: unknown';
  const dpr = `DPR ${window.devicePixelRatio || 1}`;
  const viewport = `${window.screen.width}×${window.screen.height}`;

  // Lightweight browser name/version parse — good enough for diagnostics,
  // not a full UA-parsing library.
  let browser = 'Unknown browser';
  const m = ua.match(/(Chrome|CriOS|Firefox|FxiOS|Samsung|SamsungBrowser|Edg|OPR)\/([\d.]+)/);
  if (m) browser = `${m[1]} ${m[2]}`;

  return { ua, platform, mem, cores, dpr, viewport, browser };
}

function renderDeviceInfo() {
  const d = getDeviceSummary();
  deviceInfoEl.textContent =
    `Browser:   ${d.browser}\n` +
    `Platform:  ${d.platform}\n` +
    `CPU:       ${d.cores}\n` +
    `Memory:    ${d.mem}\n` +
    `Display:   ${d.viewport} @ ${d.dpr}\n` +
    `UA:        ${d.ua}`;
  dbg.browser.textContent = d.browser;
  dbg.device.textContent = `${d.platform} · ${d.cores}`;
}

// -----------------------------------------------------------------------------
// Landing-screen capability detection
// -----------------------------------------------------------------------------
function setCapability(key, state, valueText) {
  // state: 'ok' | 'no' | 'pending'
  const dot = document.querySelector(`[data-dot="${key}"]`);
  const value = document.querySelector(`[data-value="${key}"]`);
  dot.classList.remove('ok', 'no', 'pending');
  dot.classList.add(state);
  if (valueText !== undefined) value.textContent = valueText;
}

async function detectCapabilities() {
  renderDeviceInfo();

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
      landingNote.textContent = 'Hit-test and anchor support are confirmed once the AR session starts.';
    } else {
      setCapability('ar', 'no', 'Unsupported');
      landingNote.textContent = 'This device/browser reports no immersive-ar support.';
    }
  } catch (err) {
    setCapability('ar', 'no', 'Check failed');
    landingNote.textContent = `Support check failed: ${err.message}`;
  }
}

// =============================================================================
// TrackingStabilizer
// Consumes raw per-frame hit-test poses and produces:
//  - a smoothed pose safe for rendering / placement
//  - a confidence classification (searching / initializing / stabilizing / stable / lost)
//  - a running "stable frame" counter
// All math objects are allocated once and reused — no per-frame GC pressure.
// =============================================================================
class TrackingStabilizer {
  constructor(config) {
    this.cfg = config;

    // Reusable math objects (performance: never allocate per-frame)
    this._rawPos = new THREE.Vector3();
    this._rawQuat = new THREE.Quaternion();
    this._prevRawPos = new THREE.Vector3();
    this._prevRawQuat = new THREE.Quaternion();

    this.smoothedPos = new THREE.Vector3();
    this.smoothedQuat = new THREE.Quaternion();

    this._deltaPos = new THREE.Vector3();
    this._tmpQuat = new THREE.Quaternion();

    this.reset();
  }

  reset() {
    this.hasPrev = false;
    this.hasSmoothed = false;
    this.stableFrames = 0;
    this.missingFrames = 0;
    this.confidence = 'searching'; // searching | initializing | stabilizing | stable | lost
    this.lastRawValid = false;
  }

  /** Feed one XRPose (from a hit-test result) for this frame. */
  update(xrPose) {
    if (!xrPose) {
      this.missingFrames++;
      this.lastRawValid = false;
      if (this.missingFrames === 1 && this.stableFrames > 0) {
        // brief tracking hiccup — don't immediately nuke progress
      }
      if (this.missingFrames >= this.cfg.LOST_AFTER_MISSING_FRAMES) {
        this.hasPrev = false;
        this.stableFrames = 0;
        this.confidence = this.hasSmoothed ? 'lost' : 'searching';
      }
      return;
    }

    this.missingFrames = 0;
    this.lastRawValid = true;

    const p = xrPose.transform.position;
    const o = xrPose.transform.orientation;
    this._rawPos.set(p.x, p.y, p.z);
    this._rawQuat.set(o.x, o.y, o.z, o.w);

    if (!this.hasPrev) {
      // First sample after (re)acquiring tracking.
      this._prevRawPos.copy(this._rawPos);
      this._prevRawQuat.copy(this._rawQuat);
      this.hasPrev = true;
      this.stableFrames = 0;
      this.confidence = 'initializing';
    } else {
      const posDelta = this._rawPos.distanceTo(this._prevRawPos);
      const rotDelta = this._angleBetween(this._prevRawQuat, this._rawQuat);

      if (posDelta > this.cfg.POSITION_JUMP_RESET_M || rotDelta > this.cfg.ROTATION_JUMP_RESET_RAD) {
        // Real jump (surface re-detected elsewhere) — restart stabilization.
        this.stableFrames = 0;
        this.confidence = 'initializing';
      } else if (posDelta <= this.cfg.POSITION_DEADZONE_M && rotDelta <= this.cfg.ROTATION_DEADZONE_RAD) {
        // Within noise floor — counts toward stability.
        this.stableFrames++;
        this.confidence = this.stableFrames >= this.cfg.STABLE_FRAMES_REQUIRED ? 'stable' : 'stabilizing';
      } else {
        // Real but modest movement — still tracking, but reset the streak.
        this.stableFrames = Math.max(0, this.stableFrames - 2);
        this.confidence = this.stableFrames > 0 ? 'stabilizing' : 'initializing';
      }

      this._prevRawPos.copy(this._rawPos);
      this._prevRawQuat.copy(this._rawQuat);
    }

    // Smooth the *displayed* pose via exponential interpolation, independent
    // of the confidence state machine above (so the reticle never jumps even
    // while we're still deciding how confident to be).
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
    // angle of rotation encoded in a quaternion: 2 * acos(|w|)
    const w = THREE.MathUtils.clamp(Math.abs(this._tmpQuat.w), -1, 1);
    return 2 * Math.acos(w);
  }

  get isStable() {
    return this.confidence === 'stable';
  }
}

// =============================================================================
// ARSession — owns the Three.js scene, XR session lifecycle, render loop,
// reticle, placed object, and anchor management.
// =============================================================================
class ARSession {
  constructor() {
    this.renderer = null;
    this.scene = null;
    this.camera = null;
    this.reticle = null;
    this.placedObject = null;

    this.session = null;
    this.referenceSpace = null;   // 'local' space used for rendering
    this.viewerSpace = null;      // 'viewer' space used as hit-test origin
    this.hitTestSource = null;

    this.hitTestSupported = false;
    this.anchorsSupported = false;
    this.anchorsRequested = false;

    this.activeAnchor = null;     // XRAnchor currently attached to placedObject
    this.currentXRFrame = null;

    this.stabilizer = new TrackingStabilizer(CONFIG);

    // Reusable objects to avoid per-frame allocation
    this._matrix = new THREE.Matrix4();
    this._reticlePos = new THREE.Vector3();
    this._reticleQuat = new THREE.Quaternion();
    this._reticleScale = new THREE.Vector3(1, 1, 1);
    this._lastRawPoseText = '—';

    // FPS / timing
    this._frameCount = 0;
    this._fpsWindowStart = performance.now();
    this._fps = 0;
    this._renderStart = 0;

    this._debugCollapsed = false;

    this._onSelect = this._onSelect.bind(this);
    this._onSessionEnd = this._onSessionEnd.bind(this);
    this._render = this._render.bind(this);
  }

  async start() {
    this._buildScene();

    const sessionInit = {
      requiredFeatures: ['hit-test'],
      optionalFeatures: ['anchors', 'dom-overlay', 'local-floor'],
      domOverlay: { root: arOverlay },
    };

    let session;
    try {
      session = await navigator.xr.requestSession('immersive-ar', sessionInit);
    } catch (err) {
      // Hit-test truly unsupported (requiredFeatures failed) — surface this
      // clearly rather than throwing an opaque error.
      landingNote.textContent = `Could not start AR session: ${err.message}`;
      setCapability('hitTest', 'no', 'Unsupported');
      return;
    }

    this.session = session;
    this.hitTestSupported = true; // session succeeded with hit-test required
    this.anchorsRequested = true;
    // enabledFeatures is the reliable, spec-defined way to confirm an
    // optional feature actually made it into the session.
    this.anchorsSupported = !!(session.enabledFeatures && session.enabledFeatures.includes('anchors'));

    setCapability('hitTest', 'ok', 'Supported');
    setCapability('anchors', this.anchorsSupported ? 'ok' : 'no', this.anchorsSupported ? 'Supported' : 'Unsupported');

    dbg.webxr.textContent = 'Active';
    dbg.hittest.textContent = 'Supported';
    dbg.anchors.textContent = this.anchorsSupported ? 'Supported' : 'Unsupported (fallback)';
    dbg.currentmode.textContent = this.anchorsSupported ? 'Anchor-tracked' : 'Stabilized hit-test';
    modePill.textContent = this.anchorsSupported ? 'ANCHOR MODE' : 'HIT-TEST MODE';

    this.renderer.xr.setReferenceSpaceType('local');
    await this.renderer.xr.setSession(session);

    this.referenceSpace = this.renderer.xr.getReferenceSpace();
    this.viewerSpace = await session.requestReferenceSpace('viewer');

    try {
      this.hitTestSource = await session.requestHitTestSource({ space: this.viewerSpace });
    } catch (err) {
      // Extremely rare given hit-test was a required feature, but handle
      // gracefully: fall back to "no reticle" rather than crashing.
      this.hitTestSource = null;
      dbg.hittest.textContent = 'Source failed';
    }

    session.addEventListener('select', this._onSelect);
    session.addEventListener('end', this._onSessionEnd);

    // Swap UI: landing -> AR overlay
    landing.classList.add('hidden');
    glcanvas.style.display = 'block';
    arOverlay.classList.remove('hidden');

    this.renderer.setAnimationLoop(this._render);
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

    // Reticle: a ring + small inner dot so orientation is visible.
    const ring = new THREE.RingGeometry(0.045, 0.06, 40).rotateX(-Math.PI / 2);
    const dot = new THREE.CircleGeometry(0.012, 24).rotateX(-Math.PI / 2);
    this.reticleMat = new THREE.MeshBasicMaterial({ color: 0xe8583d, side: THREE.DoubleSide, transparent: true, opacity: 0.95 });
    const ringMesh = new THREE.Mesh(ring, this.reticleMat);
    const dotMesh = new THREE.Mesh(dot, this.reticleMat);
    this.reticle = new THREE.Group();
    this.reticle.add(ringMesh, dotMesh);
    this.reticle.visible = false;
    this.reticle.matrixAutoUpdate = true;
    this.scene.add(this.reticle);

    window.addEventListener('resize', () => {
      if (!this.renderer) return;
      this.camera.aspect = window.innerWidth / window.innerHeight;
      this.camera.updateProjectionMatrix();
      this.renderer.setSize(window.innerWidth, window.innerHeight);
    });
  }

  // ---------------------------------------------------------------- render
  _render(timestamp, frame) {
    this._renderStart = performance.now();
    this.currentXRFrame = frame || null;

    if (frame && this.hitTestSource) {
      const results = frame.getHitTestResults(this.hitTestSource);

      let pose = null;
      let hitResult = null;
      if (results.length > 0) {
        hitResult = results[0];
        pose = hitResult.getPose(this.referenceSpace);
      }

      this.stabilizer.update(pose);
      this._lastHitResult = hitResult;

      this._updateReticle();
      this._updateAnchor(frame);
      this._updateDebugOverlay(pose);
      this._updatePlacementAvailability();
    }

    this.renderer.render(this.scene, this.camera);
    this._tickFps();
  }

  _updateReticle() {
    const s = this.stabilizer;

    // Hidden while we have no tracking data at all.
    if (!s.hasSmoothed || s.confidence === 'searching' || s.confidence === 'lost') {
      this.reticle.visible = false;
      return;
    }

    this.reticle.visible = true;
    this.reticle.position.copy(s.smoothedPos);
    this.reticle.quaternion.copy(s.smoothedQuat);

    // Colour by confidence: red (searching, handled above by hiding) /
    // amber (initializing/stabilizing) / green (stable).
    if (s.confidence === 'stable') {
      this.reticleMat.color.setHex(0x59d17c);
    } else {
      this.reticleMat.color.setHex(0xe8a33d);
    }
  }

  _updatePlacementAvailability() {
    const stable = this.stabilizer.isStable;
    placeHint.textContent = stable
      ? 'Tap anywhere to place the cube'
      : `Hold steady — stabilizing (${this.stabilizer.stableFrames}/${CONFIG.STABLE_FRAMES_REQUIRED})`;

    const key = this.stabilizer.confidence;
    statePill.dataset.state = key;
    stateLabel.textContent = key.toUpperCase();
  }

  _updateAnchor(frame) {
    if (!this.placedObject || !this.activeAnchor) return;
    // Anchors self-correct for drift as the system refines its map — pull
    // the latest pose every frame and apply it directly (already authoritative,
    // no additional smoothing needed).
    const anchorPose = frame.getPose(this.activeAnchor.anchorSpace, this.referenceSpace);
    if (anchorPose) {
      const p = anchorPose.transform.position;
      const o = anchorPose.transform.orientation;
      this.placedObject.position.set(p.x, p.y, p.z);
      this.placedObject.quaternion.set(o.x, o.y, o.z, o.w);
    }
  }

  async _onSelect() {
    if (!this.stabilizer.isStable) return; // ignore taps until placement is safe
    if (this.placedObject) return; // one object at a time; use Reset first

    const geo = new THREE.BoxGeometry(0.08, 0.08, 0.08);
    const mat = new THREE.MeshStandardMaterial({ color: 0x4fd1c5, metalness: 0.15, roughness: 0.35 });
    const cube = new THREE.Mesh(geo, mat);
    cube.position.copy(this.stabilizer.smoothedPos);
    cube.quaternion.copy(this.stabilizer.smoothedQuat);
    this.scene.add(cube);
    this.placedObject = cube;

    // Try to anchor it, if the feature is available, using the *stabilized*
    // pose rather than raw noisy hit-test data.
    if (this.anchorsSupported && this._lastHitResult && typeof this._lastHitResult.createAnchor === 'function') {
      try {
        const anchorPoseInit = {
          position: this.stabilizer.smoothedPos,
          orientation: this.stabilizer.smoothedQuat,
        };
        // Prefer anchoring at the stabilized pose relative to our reference space.
        const rigidTransform = new XRRigidTransform(
          { x: anchorPoseInit.position.x, y: anchorPoseInit.position.y, z: anchorPoseInit.position.z },
          { x: anchorPoseInit.orientation.x, y: anchorPoseInit.orientation.y, z: anchorPoseInit.orientation.z, w: anchorPoseInit.orientation.w }
        );
        this.activeAnchor = await this.currentXRFrame.createAnchor(rigidTransform, this.referenceSpace);
        dbg.xranchor.textContent = 'Attached';
      } catch (err) {
        this.activeAnchor = null;
        dbg.xranchor.textContent = `Unavailable (${err.name || 'error'})`;
      }
    } else {
      dbg.xranchor.textContent = this.anchorsSupported ? 'No hit result to anchor' : 'Not supported — fallback active';
    }

    // Once placed, hide the reticle until a Reset happens.
    this.reticle.visible = false;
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
    dbg.xranchor.textContent = '—';
    this.stabilizer.reset();
  }

  async end() {
    if (this.session) {
      try { await this.session.end(); } catch (e) { /* already ended */ }
    }
  }

  _onSessionEnd() {
    this.renderer.setAnimationLoop(null);
    this.hitTestSource = null;
    this.session = null;

    glcanvas.style.display = 'none';
    arOverlay.classList.add('hidden');
    landing.classList.remove('hidden');

    this.reset();
  }

  // ---------------------------------------------------------------- debug
  _tickFps() {
    this._frameCount++;
    const now = performance.now();
    const elapsed = now - this._fpsWindowStart;
    if (elapsed >= 500) {
      this._fps = Math.round((this._frameCount * 1000) / elapsed);
      this._frameCount = 0;
      this._fpsWindowStart = now;
      dbg.fps.textContent = String(this._fps);
    }
    const renderMs = performance.now() - this._renderStart;
    dbg.rendertime.textContent = `${renderMs.toFixed(2)} ms`;
  }

  _updateDebugOverlay(pose) {
    const s = this.stabilizer;

    dbg.trackingstate.textContent = s.hasPrev ? 'Tracking' : (s.confidence === 'lost' ? 'Lost' : 'Acquiring');
    dbg.stableframes.textContent = `${s.stableFrames} / ${CONFIG.STABLE_FRAMES_REQUIRED}`;
    dbg.confidence.textContent = s.confidence.charAt(0).toUpperCase() + s.confidence.slice(1);

    if (pose) {
      const p = pose.transform.position;
      this._lastRawPoseText = `x:${p.x.toFixed(3)} y:${p.y.toFixed(3)} z:${p.z.toFixed(3)}`;
    } else {
      this._lastRawPoseText = 'no hit';
    }
    dbg.rawhit.textContent = this._lastRawPoseText;

    if (s.hasSmoothed) {
      const sp = s.smoothedPos;
      dbg.stabilized.textContent = `x:${sp.x.toFixed(3)} y:${sp.y.toFixed(3)} z:${sp.z.toFixed(3)}`;
      dbg.position.textContent = `${sp.x.toFixed(3)}, ${sp.y.toFixed(3)}, ${sp.z.toFixed(3)}`;

      const e = new THREE.Euler().setFromQuaternion(s.smoothedQuat, 'YXZ');
      dbg.rotation.textContent =
        `${THREE.MathUtils.radToDeg(e.x).toFixed(1)}°, ${THREE.MathUtils.radToDeg(e.y).toFixed(1)}°, ${THREE.MathUtils.radToDeg(e.z).toFixed(1)}°`;
    } else {
      dbg.stabilized.textContent = '—';
      dbg.position.textContent = '—';
      dbg.rotation.textContent = '—';
    }

    dbg.currentmode.textContent = this.activeAnchor
      ? 'Anchor-tracked'
      : (this.anchorsSupported ? 'Stabilized hit-test (no anchor yet)' : 'Stabilized hit-test (fallback)');
  }
}

// -----------------------------------------------------------------------------
// Wiring: landing screen + AR session lifecycle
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

debugToggle.addEventListener('click', () => {
  debugPanel.classList.toggle('collapsed');
  $('debugCaret').textContent = debugPanel.classList.contains('collapsed') ? '▸' : '▾';
});

detectCapabilities();
