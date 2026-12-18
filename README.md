# Sail Tactician — trust core

The PREP → START → RACE interface is backed by one deterministic sailing core. Plan and
pre-gun Race use the selected Plan wind model; after the gun, Race uses the latest live
wind observation. The core resolves boat-through-water speed, leeway, and current into
a ground vector before scoring complete-course routes.

## Run

```bash
npm install
npm test
npm run build
```

## Current structure

- `index.html`: product markup and external asset references
- `src/styles/legacy.css`: behavior-preserving extraction of existing styles
- `src/legacy/app-*.js`: ordered UI/runtime scripts and the adapter to the trust core
- `src/core`: pure, deterministic sailing calculations and route selection
- `src/adapters`: legacy polar/wind input conversion
- `src/generated/tactician-core.js`: checked browser bundle consumed by the legacy runtime
- `src/services` and `src/state`: browser boundaries and application state

## Recommendation trust

The UI labels steering output as `COMMAND`, `ESTIMATE`, or `NO RELIABLE SOLUTION`.
Missing, poor, or stale critical inputs suppress the heading rather than leaving an old
command on screen. Preset polar data is treated as estimated until it is replaced by
measured boat telemetry.

## Routing invariants

- current is a ground-velocity vector; leeway changes boat-through-water direction
- maneuver costs are explicit seconds
- wind direction uses circular math, including 359°/0°/1°
- mark rounding is a hard full-course constraint
- identical serialized inputs produce identical serialized solutions
- the versioned service worker uses network-first refresh with a complete offline shell

## Race day

Open the app over HTTPS. Try Little River starts an isolated simulation. Exit
practice reloads the saved session. Simulation motion is illustrative.

1. Enable GPS outdoors. Set the line ends and add the ordered RC marks, including
   repeated visits. Confirm rounding sides. Finish defaults to the starting line.
2. Check the boat polar and enter observed wind in Wind. Update it as conditions
   change. After five minutes the steering estimate requires fresh wind.
3. Use Timer to count down or start now. Sync rounds to the nearest minute,
   including zero. Keep the app visible. The clock resumes from the stored gun
   time after reload. Re-enable sensors for a fresh fix.
4. Tap Rounded after each rounding, then Finish after crossing. Undo corrects
   a mistaken tap. Record the leg times before New race clears the results.
   Times reflect taps. No crossing or rounding legality is inferred.

The cached shell works after a successful online load. External tiles and wind
feeds need connectivity. Guidance is an estimate with no obstacle, depth,
traffic or right-of-way checks. Verify on the boat before relying on the display.

Run the browser regression from the repository root with Python Playwright and
Chromium installed via `python scripts/race-day-smoke.py`. Set CHROMIUM to a
local browser executable if needed.

## From the brief to the helm

Analyze freezes the chosen start, model wind, finish and ordered boards for
the pre-gun preview. GPS and custom starts are scenarios and may be off the
line. Verify the intended crossing yourself. Wind bias measures upwind distance
between ends. The selected start can differ from the wind-favored end.

HDG is the modeled true heading to steer. TRACK is the expected course over
ground with current and leeway. The start target bearing is geometric. The
timer shows estimated time to the selected point only while closing on it.
No crossing, acceleration, traffic or right-of-way prediction is implied.

At the gun, routing switches to GPS and observed wind. Marks and finish remain
fixed. Use PREP to review the original course. Course and model edits invalidate
the preview. Run `python scripts/routing-smoke.py` for the six start scenarios,
cross-current heading, reload, timer cancellation and live handoff tests.
