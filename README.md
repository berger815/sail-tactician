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
