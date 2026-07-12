# AR Health Analyzer

A standalone WebXR diagnostic tool for evaluating **AR tracking quality** on
Android phones. It doesn't just report "Searching" or "Lost" — it explains
*why* tracking is behaving the way it is, and what to do about it, so you can
debug and compare WebXR tracking quality across devices like an engineer,
not a demo user.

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

WebXR requires a **secure context** (HTTPS, or `localhost`).

```bash
python3 -m http.server 8443      # or: npx serve .   /   php -S localhost:8443
```

To test on an Android phone, either tunnel the local server (`ngrok http
8443` or similar and open the `https://` URL on the phone), or connect via
USB and use `chrome://inspect#devices` port forwarding so the phone can open
`http://localhost:8443` as a secure context.

Open the URL in **Chrome for Android**, tap **View in AR**, grant the camera
prompt, and the health sheet at the bottom of the screen starts reporting.

---

## 2. What "every second" means here

Placement, the reticle, and hit-testing all run every XR frame (60 fps) so
the visuals stay smooth. But the **health sheet re-evaluates once a second**
(`CONFIG.DIAGNOSTIC_TICK_MS`), exactly as a diagnostic tool should: it
reduces a rolling one-second window of raw per-frame samples (hit/miss,
pose deltas, camera speed) into the numbers and verdicts you see. This keeps
the UI readable instead of a wall of numbers flickering 60 times a second.

---

## 3. The 15 diagnostic panels, and how each one is computed

**1. WebXR Session** — `✓ Running` or `✗ Failed`. On failure, the specific
`DOMException.name` from `navigator.xr.requestSession()` is mapped to a
plain-English cause (missing ARCore, non-HTTPS origin, camera permission
denied, session already active, etc.) rather than a generic error.

**2. Camera** — Checked via the Permissions API (`navigator.permissions.query
({name:'camera'})`) on the landing screen where supported, and confirmed
definitively by whether the session actually starts (a `NotAllowedError` on
session start is reported as "Camera permission denied").

**3. Hit Test** — "Receiving hit test results" vs. "No hit test results."
When there are no results, the reason is diagnosed in priority order:
camera moving too fast → looking at the ceiling (steep upward gaze pitch,
computed from the viewer pose's forward vector) → surface never detected →
plane still initializing.

**4. Plane Detection** — Uses the optional `plane-detection` WebXR feature.
Each `XRPlane.orientation` (`"Horizontal"` / `"Vertical"`) from
`frame.detectedPlanes` is counted directly; if the feature isn't enabled on
this browser/device, that's stated explicitly rather than silently showing
zero planes.

**5. Feature Point Quality** — A heuristic percentage combining the
hit-test hit-rate over the last second with how noisy those hits were
(noisier hits count against quality). Labelled Excellent/Good/Medium/Poor/
Very Poor with a percentage and a bar.

**6. Stable Frames** — Shows `N / 20` and a stability score percentage, plus
a **live rejection log**: every time the consecutive-stable-frame streak
resets, the exact frame index and reason ("Movement too large" or "Tracking
lost") is logged, not just the counter dropping silently.

**7. Camera Motion** — Viewer-pose position delta per second, in m/s,
bucketed into Still / Slow / Normal / Fast / Very Fast. Fast or Very Fast
always surfaces "Move slower for better tracking."

**8. Pose Noise** — Mean absolute frame-to-frame change in the raw hit-test
pose over the last second, shown as Position Noise (mm) and Rotation Noise
(°), each colour-coded green/amber/red against configurable thresholds.

**9. Lighting Estimation** — Uses the optional `light-estimation` WebXR
feature and `XRLightProbe` / `frame.getLightEstimate()`. Luminance is
derived from `primaryLightIntensity` (relative units) and bucketed into
Excellent/Good/Dim/Very Dark. If the feature isn't available, this is stated
plainly rather than guessing brightness from the camera feed (which the
WebXR DOM-overlay context does not expose).

**10. Surface Recommendation** — Static, practical tips (wooden table, tiled
floor; avoid glass, shiny/reflective surfaces, moving objects, beds/blankets,
polished marble) shown whenever no plane is currently tracked.

**11. Device Capability** — Phone model and platform version via the
User-Agent Client Hints high-entropy API where the browser exposes it
(Chrome/Android only); Android and Chrome versions parsed from the user
agent as a fallback; and live feature flags (Anchors / Depth API / DOM
Overlay / Local Floor / Viewer Space) read from `session.enabledFeatures`
after the session starts. Anything the platform genuinely doesn't expose
(WebXR spec version, ARCore version) is labelled "Not exposed via API"
rather than fabricated.

**12. Performance** — FPS and CPU frame time are measured directly
(`performance.now()` around each render call). Triangle count and draw
calls come from `renderer.info.render`. Memory uses the non-standard
`performance.memory` where Chromium exposes it. **GPU frame time is
reported as unavailable** — there is no standard way to query GPU timing
from a WebXR session in-browser, and this tool prefers an honest "not
available" over a fabricated number.

**13. Tracking Timeline** — A running, timestamped log of state
transitions (Searching → Plane Found → Stabilizing → Stable → Tracking
Lost → Stable Again), so you can see the shape of a session at a glance
instead of only its current state.

**14. Drift Meter** — Active once an object is placed. Tracks the placed
object's position/rotation delta from its placement pose every second:
current Position/Rotation Drift, Drift/Second (rate over the last second),
Maximum Drift, and Average Drift. In anchor mode this measures real
platform drift-correction; in fallback (no-anchor) mode the object is fixed
in local space, so near-zero drift is expected and simply confirms no
anchor-based correction is occurring — the `Current Mode` context elsewhere
in the app tells you which case you're in.

**15. Final Health Score** — A 0–100 composite: Lighting (15 pts),
Tracking Stability (30 pts), Pose Noise (20 pts), Feature Quality (20 pts),
FPS (15 pts). Below the score, a reasons list explains what pulled the
score up or down (`✓ Excellent lighting`, `✗ Camera moving too fast`, etc.),
generated from the same threshold checks used in the individual panels
above — nothing in the score is a black box.

---

## 4. The "always explain why" banner

Above the health sheet, a banner permanently states the single most
relevant reason for the current tracking state — never just the state word
itself. Priority order: stable → camera too fast → looking at the ceiling →
room too dark → no surface detected → stabilizing (with a live frame count)
→ tracking lost → searching. This is the same diagnosis engine driving the
Hit Test panel, so the banner and the detailed panel are always consistent.

---

## 5. Comparing multiple phones

Run the identical scan (same room, same surface, same lighting) on each
device and record: time-to-Stable, Feature Point Quality %, Pose Noise
(mm/°), whether Plane Detection / Anchors / Light Estimation / Depth are
supported at all, Drift/Second and Average Drift after placement, and the
Final Health Score. Because every phone is scored with the same thresholds
(`CONFIG` at the top of `app.js`), differences in the numbers reflect real
differences in each device's tracking stack, not the test methodology.

---

## 6. Tuning thresholds

Every heuristic threshold lives in one place — `CONFIG` at the top of
`app.js` — including motion-speed buckets, noise colour bands, lighting
luminance bands, the ceiling-gaze angle, and the diagnostic tick rate.

---

## Browser support notes

- Built and tested against Chrome for Android with ARCore.
- `plane-detection`, `light-estimation`, `anchors`, and `depth-sensing` are
  all requested as **optional** features — the session still starts fine
  without them, and every panel that depends on one explicitly says so when
  it's unavailable rather than showing misleading data.
- iOS Safari does not support WebXR `immersive-ar`; the landing screen
  reports this rather than failing silently.
- Desktop browsers generally fail the `immersive-ar` support check (no
  camera-based AR) — expected, since this tool targets phone testing.# AR Health Analyzer

A standalone WebXR diagnostic tool for evaluating **AR tracking quality** on
Android phones. It doesn't just report "Searching" or "Lost" — it explains
*why* tracking is behaving the way it is, and what to do about it, so you can
debug and compare WebXR tracking quality across devices like an engineer,
not a demo user.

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

WebXR requires a **secure context** (HTTPS, or `localhost`).

```bash
python3 -m http.server 8443      # or: npx serve .   /   php -S localhost:8443
```

To test on an Android phone, either tunnel the local server (`ngrok http
8443` or similar and open the `https://` URL on the phone), or connect via
USB and use `chrome://inspect#devices` port forwarding so the phone can open
`http://localhost:8443` as a secure context.

Open the URL in **Chrome for Android**, tap **View in AR**, grant the camera
prompt, and the health sheet at the bottom of the screen starts reporting.

---

## 2. What "every second" means here

Placement, the reticle, and hit-testing all run every XR frame (60 fps) so
the visuals stay smooth. But the **health sheet re-evaluates once a second**
(`CONFIG.DIAGNOSTIC_TICK_MS`), exactly as a diagnostic tool should: it
reduces a rolling one-second window of raw per-frame samples (hit/miss,
pose deltas, camera speed) into the numbers and verdicts you see. This keeps
the UI readable instead of a wall of numbers flickering 60 times a second.

---

## 3. The 15 diagnostic panels, and how each one is computed

**1. WebXR Session** — `✓ Running` or `✗ Failed`. On failure, the specific
`DOMException.name` from `navigator.xr.requestSession()` is mapped to a
plain-English cause (missing ARCore, non-HTTPS origin, camera permission
denied, session already active, etc.) rather than a generic error.

**2. Camera** — Checked via the Permissions API (`navigator.permissions.query
({name:'camera'})`) on the landing screen where supported, and confirmed
definitively by whether the session actually starts (a `NotAllowedError` on
session start is reported as "Camera permission denied").

**3. Hit Test** — "Receiving hit test results" vs. "No hit test results."
When there are no results, the reason is diagnosed in priority order:
camera moving too fast → looking at the ceiling (steep upward gaze pitch,
computed from the viewer pose's forward vector) → surface never detected →
plane still initializing.

**4. Plane Detection** — Uses the optional `plane-detection` WebXR feature.
Each `XRPlane.orientation` (`"Horizontal"` / `"Vertical"`) from
`frame.detectedPlanes` is counted directly; if the feature isn't enabled on
this browser/device, that's stated explicitly rather than silently showing
zero planes.

**5. Feature Point Quality** — A heuristic percentage combining the
hit-test hit-rate over the last second with how noisy those hits were
(noisier hits count against quality). Labelled Excellent/Good/Medium/Poor/
Very Poor with a percentage and a bar.

**6. Stable Frames** — Shows `N / 20` and a stability score percentage, plus
a **live rejection log**: every time the consecutive-stable-frame streak
resets, the exact frame index and reason ("Movement too large" or "Tracking
lost") is logged, not just the counter dropping silently.

**7. Camera Motion** — Viewer-pose position delta per second, in m/s,
bucketed into Still / Slow / Normal / Fast / Very Fast. Fast or Very Fast
always surfaces "Move slower for better tracking."

**8. Pose Noise** — Mean absolute frame-to-frame change in the raw hit-test
pose over the last second, shown as Position Noise (mm) and Rotation Noise
(°), each colour-coded green/amber/red against configurable thresholds.

**9. Lighting Estimation** — Uses the optional `light-estimation` WebXR
feature and `XRLightProbe` / `frame.getLightEstimate()`. Luminance is
derived from `primaryLightIntensity` (relative units) and bucketed into
Excellent/Good/Dim/Very Dark. If the feature isn't available, this is stated
plainly rather than guessing brightness from the camera feed (which the
WebXR DOM-overlay context does not expose).

**10. Surface Recommendation** — Static, practical tips (wooden table, tiled
floor; avoid glass, shiny/reflective surfaces, moving objects, beds/blankets,
polished marble) shown whenever no plane is currently tracked.

**11. Device Capability** — Phone model and platform version via the
User-Agent Client Hints high-entropy API where the browser exposes it
(Chrome/Android only); Android and Chrome versions parsed from the user
agent as a fallback; and live feature flags (Anchors / Depth API / DOM
Overlay / Local Floor / Viewer Space) read from `session.enabledFeatures`
after the session starts. Anything the platform genuinely doesn't expose
(WebXR spec version, ARCore version) is labelled "Not exposed via API"
rather than fabricated.

**12. Performance** — FPS and CPU frame time are measured directly
(`performance.now()` around each render call). Triangle count and draw
calls come from `renderer.info.render`. Memory uses the non-standard
`performance.memory` where Chromium exposes it. **GPU frame time is
reported as unavailable** — there is no standard way to query GPU timing
from a WebXR session in-browser, and this tool prefers an honest "not
available" over a fabricated number.

**13. Tracking Timeline** — A running, timestamped log of state
transitions (Searching → Plane Found → Stabilizing → Stable → Tracking
Lost → Stable Again), so you can see the shape of a session at a glance
instead of only its current state.

**14. Drift Meter** — Active once an object is placed. Tracks the placed
object's position/rotation delta from its placement pose every second:
current Position/Rotation Drift, Drift/Second (rate over the last second),
Maximum Drift, and Average Drift. In anchor mode this measures real
platform drift-correction; in fallback (no-anchor) mode the object is fixed
in local space, so near-zero drift is expected and simply confirms no
anchor-based correction is occurring — the `Current Mode` context elsewhere
in the app tells you which case you're in.

**15. Final Health Score** — A 0–100 composite: Lighting (15 pts),
Tracking Stability (30 pts), Pose Noise (20 pts), Feature Quality (20 pts),
FPS (15 pts). Below the score, a reasons list explains what pulled the
score up or down (`✓ Excellent lighting`, `✗ Camera moving too fast`, etc.),
generated from the same threshold checks used in the individual panels
above — nothing in the score is a black box.

---

## 4. The "always explain why" banner

Above the health sheet, a banner permanently states the single most
relevant reason for the current tracking state — never just the state word
itself. Priority order: stable → camera too fast → looking at the ceiling →
room too dark → no surface detected → stabilizing (with a live frame count)
→ tracking lost → searching. This is the same diagnosis engine driving the
Hit Test panel, so the banner and the detailed panel are always consistent.

---

## 5. Comparing multiple phones

Run the identical scan (same room, same surface, same lighting) on each
device and record: time-to-Stable, Feature Point Quality %, Pose Noise
(mm/°), whether Plane Detection / Anchors / Light Estimation / Depth are
supported at all, Drift/Second and Average Drift after placement, and the
Final Health Score. Because every phone is scored with the same thresholds
(`CONFIG` at the top of `app.js`), differences in the numbers reflect real
differences in each device's tracking stack, not the test methodology.

---

## 6. Tuning thresholds

Every heuristic threshold lives in one place — `CONFIG` at the top of
`app.js` — including motion-speed buckets, noise colour bands, lighting
luminance bands, the ceiling-gaze angle, and the diagnostic tick rate.

---

## Browser support notes

- Built and tested against Chrome for Android with ARCore.
- `plane-detection`, `light-estimation`, `anchors`, and `depth-sensing` are
  all requested as **optional** features — the session still starts fine
  without them, and every panel that depends on one explicitly says so when
  it's unavailable rather than showing misleading data.
- iOS Safari does not support WebXR `immersive-ar`; the landing screen
  reports this rather than failing silently.
- Desktop browsers generally fail the `immersive-ar` support check (no
  camera-based AR) — expected, since this tool targets phone testing.