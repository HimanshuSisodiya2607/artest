# AR Stability Test

A standalone WebXR diagnostic tool for evaluating **AR tracking quality** on
Android phones — not an AR viewer, but an instrument for measuring hit-test
noise, stabilization behaviour, and anchor support so you can compare devices
side by side.

No build step. No framework. No Node.js. Just `index.html`, `style.css`,
`app.js` (ES modules), and Three.js loaded from a CDN.

```
AR-Stability-Test/
├── index.html
├── style.css
├── app.js
└── README.md
```

---

## 1. Running the project

WebXR requires a **secure context** (HTTPS, or `localhost`). Any static file
server works — pick whichever is easiest:

```bash
# Python
python3 -m http.server 8443

# Node (no install needed)
npx serve .

# PHP
php -S localhost:8443
```

If you serve over plain `http://` on your computer, your Android phone won't
be able to open it directly (browsers only allow WebXR on secure origins).
Two easy ways around this:

- **Recommended:** use a tunnel such as `ngrok http 8443` or Cloudflare
  Tunnel, and open the resulting `https://` URL on your phone.
- **Chrome DevTools port forwarding:** connect the phone via USB, enable USB
  debugging, then in desktop Chrome go to `chrome://inspect#devices` and
  set up port forwarding for `localhost:8443`. You can then open
  `http://localhost:8443` **on the phone** and Chrome will treat it as a
  secure context.

Open the served URL on an Android phone in **Chrome** (or another
ARCore-backed WebXR browser). On the landing screen you'll see live checks
for WebXR, immersive-ar, hit-test, and anchors, then a **View in AR** button.

---

## 2. Testing tracking on one phone

1. Tap **View in AR** and grant the camera permission prompt.
2. Slowly pan the phone across a textured, well-lit surface (a table or
   floor works well). The status pill top-left moves through:
   - **SEARCHING** (red) — no surface found yet, reticle hidden.
   - **INITIALIZING / STABILIZING** (amber) — a surface was found, the
     tracker is collecting consecutive consistent frames.
   - **STABLE** (green) — enough consistent frames have passed; placement is
     now allowed.
3. Once green, tap the screen to place the cube. Placement always uses the
   **stabilized** pose, never a single raw hit-test sample.
4. Open the **DIAGNOSTICS** panel (bottom-right, tap the header to
   collapse/expand) to watch the numbers behind the state machine:
   - `Raw Hit Test` — the unfiltered pose returned by the WebXR hit-test API
     this frame (jumps around — that's expected, it's the noise floor).
   - `Stabilized` — the exponentially-smoothed pose actually used for the
     reticle and for placement.
   - `Stable Frame Count` — consecutive frames within the noise deadzone;
     placement unlocks at 20/20 by default.
   - `Tracking Confidence`, `Tracking State`, `FPS`, `Render Time`.
5. Walk around the placed cube. A device with good tracking keeps the cube
   visually locked to the real surface; a device with drift will show it
   sliding or swimming.
6. Use **Reset** to remove the cube and re-run the test without leaving the
   session; **Exit** ends the AR session and returns to the landing screen.

---

## 3. Comparing multiple phones

Run the identical steps above on each device, in the same physical spot with
the same lighting/surface, and record from the diagnostics panel:

| Metric | What it tells you |
|---|---|
| Time / frames to reach STABLE | How quickly the tracker converges on a surface |
| `Raw Hit Test` jitter (watch the numbers scroll) | Noise floor of that device's underlying ARCore session |
| Whether `Anchors` shows Supported | Whether the OS/browser combo can hand off long-term drift correction to the platform |
| `Current Mode` (Anchor-tracked vs Stabilized hit-test) | Which strategy is actually keeping the object in place |
| Visual drift while walking around the cube | Real-world tracking quality — the metric that actually matters to a user |
| FPS / Render Time | Whether performance itself is a contributing factor |

Because placement always goes through the same stabilization thresholds
(`CONFIG` at the top of `app.js`), differences you observe between phones
reflect differences in their underlying tracking, not in the test itself.

---

## 4. How XR Anchors are detected

Anchor support is never assumed. The flow in `app.js`:

1. `anchors` is requested as an **optional** feature when creating the
   session (`optionalFeatures: ['anchors']`), so the session still starts
   fine on devices without anchor support.
2. After the session starts, the code checks
   `session.enabledFeatures.includes('anchors')` — the spec-correct way to
   confirm an optional feature actually activated, rather than assuming it
   did.
3. If active, placing an object calls `frame.createAnchor(rigidTransform,
   referenceSpace)` using the **stabilized** pose (not the raw hit-test
   sample) and attaches the resulting `XRAnchor` to the cube.
4. Every frame, the cube's transform is refreshed from
   `frame.getPose(anchor.anchorSpace, referenceSpace)`, so if the platform
   later refines its understanding of the world, the object gets the
   correction automatically.

## 5. How fallback mode works

If `anchors` is unsupported, or an individual `createAnchor` call fails (both
are treated as expected, non-error conditions — no exceptions leak to the
console):

- The app silently continues in **"Stabilized hit-test" mode**.
- The placed object simply keeps the world-space transform it was given at
  placement time — the stabilized pose at the moment of the tap — and does
  not move afterward, since there's no anchor to correct it.
- The debug overlay's `XR Anchor` and `Current Mode` rows make it obvious
  which mode is active at all times, so a phone lacking anchor support is
  still fully testable; you're just measuring hit-test stabilization alone
  rather than anchor-assisted correction.

---

## 6. Tuning the stabilizer

All thresholds live in one place — the `CONFIG` object at the top of
`app.js`:

```js
const CONFIG = {
  STABLE_FRAMES_REQUIRED: 20,   // consecutive good frames needed for STABLE
  POSITION_DEADZONE_M: 0.004,   // per-frame movement ignored as noise
  ROTATION_DEADZONE_RAD: 0.017,
  POSITION_JUMP_RESET_M: 0.06,  // movement large enough to restart stabilizing
  ROTATION_JUMP_RESET_RAD: 0.35,
  POSITION_SMOOTHING: 0.18,     // lerp factor for the displayed pose
  ROTATION_SMOOTHING: 0.18,
  LOST_AFTER_MISSING_FRAMES: 10,
};
```

Lower `*_SMOOTHING` values make the reticle laggier but steadier; raising
`STABLE_FRAMES_REQUIRED` makes placement take longer to unlock but increases
confidence that the surface reading is genuinely settled.

---

## Browser support notes

- Tested against Chrome for Android with ARCore. Other Chromium-based
  Android browsers with WebXR + ARCore support should work equivalently.
- iOS Safari does not support WebXR `immersive-ar` at the time of writing;
  the landing screen will correctly report this rather than failing
  silently.
- Desktop browsers will generally fail the `immersive-ar` support check
  (no camera-based AR), which is expected — this tool is built for phone
  testing.
