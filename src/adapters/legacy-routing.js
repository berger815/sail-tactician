import { midpoint } from '../core/geo.js';
import { solveCourse } from '../core/routing.js';
import { fixedWindModel, oscillatingWindModel, zonedWindModel } from '../core/wind.js';

export function legacyPolarToCore(polarTable, windSpeeds = [6, 10, 15, 20, 25]) {
  const result = {};
  for (let speedIndex = 0; speedIndex < windSpeeds.length; speedIndex += 1) {
    const speed = windSpeeds[speedIndex];
    result[speed] = {};
    for (const [angle, values] of Object.entries(polarTable ?? {})) {
      const value = Number(Array.isArray(values) ? values[speedIndex] : values?.[speed]);
      if (Number.isFinite(value)) result[speed][Number(angle)] = value;
    }
  }
  return result;
}

export function legacyWindToCore({ mode = 'fixed', live = {}, fixed = {}, oscillating = {}, zones = [], pinA, pinB } = {}) {
  if (mode === 'osc') {
    return oscillatingWindModel({
      meanDirection: oscillating.meanDirection,
      speed: oscillating.speed,
      amplitudeDegrees: oscillating.amplitudeDegrees,
      periodSeconds: oscillating.periodSeconds,
      phase: oscillating.phase,
    });
  }
  if (mode === 'zones') {
    return zonedWindModel({
      reference: pinA && pinB ? midpoint(pinA, pinB) : pinA ?? pinB,
      base: {
        direction: Number.isFinite(live.direction) ? live.direction : fixed.direction,
        speed: Number.isFinite(live.speed) ? live.speed : fixed.speed,
      },
      zones,
    });
  }
  if (mode === 'fetch') return fixedWindModel({ ...live, source: live.source ?? 'fetched' });
  return fixedWindModel({ ...fixed, source: 'plan-fixed' });
}

export function solveLegacyCourse({
  origin,
  targets,
  polarTable,
  windSpeeds,
  windModel,
  currentSetDegrees = 0,
  currentDriftKnots = 0,
  leewayDegrees = 0,
  tackPenaltySeconds = 20,
  gybePenaltySeconds = 12,
  beamWidth = 24,
} = {}) {
  return solveCourse({
    origin,
    targets,
    polar: legacyPolarToCore(polarTable, windSpeeds),
    windModel,
    current: { setDegrees: currentSetDegrees, driftKnots: currentDriftKnots },
    options: { leewayDegrees, tackPenaltySeconds, gybePenaltySeconds, beamWidth },
  });
}
