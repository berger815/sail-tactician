import { angleDifference, normalizeAngle } from './angles.js';
import { KNOTS_TO_METERS_PER_SECOND } from './geo.js';

const radians = (degrees) => degrees * Math.PI / 180;

export function tackSide(headingDegrees, trueWindDirection) {
  if (!Number.isFinite(headingDegrees) || !Number.isFinite(trueWindDirection)) return null;
  const signedTwa = angleDifference(headingDegrees, trueWindDirection);
  if (!Number.isFinite(signedTwa) || Math.abs(signedTwa) < 1e-9) return null;
  return signedTwa < 0 ? 'stbd' : 'port';
}

/**
 * Resolve boat-through-water speed and current into a ground vector.
 * Leeway is applied away from the wind: counter-clockwise on starboard tack,
 * clockwise on port tack.
 */
export function groundVelocity({
  headingDegrees,
  boatSpeedKnots,
  trueWindDirection,
  leewayDegrees = 0,
  currentSetDegrees = 0,
  currentDriftKnots = 0,
} = {}) {
  if (!Number.isFinite(headingDegrees) || !Number.isFinite(boatSpeedKnots) || boatSpeedKnots < 0) return null;
  const side = tackSide(headingDegrees, trueWindDirection);
  const leeway = Number.isFinite(leewayDegrees) ? Math.max(0, leewayDegrees) : 0;
  const leewaySign = side === 'stbd' ? -1 : side === 'port' ? 1 : 0;
  const waterTrackDegrees = normalizeAngle(headingDegrees + leewaySign * leeway);
  const boatMps = boatSpeedKnots * KNOTS_TO_METERS_PER_SECOND;
  const currentKnots = Number.isFinite(currentDriftKnots) ? Math.max(0, currentDriftKnots) : 0;
  const currentSet = Number.isFinite(currentSetDegrees) ? normalizeAngle(currentSetDegrees) : 0;
  const currentMps = currentKnots * KNOTS_TO_METERS_PER_SECOND;

  const east = boatMps * Math.sin(radians(waterTrackDegrees))
    + currentMps * Math.sin(radians(currentSet));
  const north = boatMps * Math.cos(radians(waterTrackDegrees))
    + currentMps * Math.cos(radians(currentSet));
  const speedMps = Math.hypot(east, north);
  const courseDegrees = speedMps > 1e-9
    ? normalizeAngle(Math.atan2(east, north) * 180 / Math.PI)
    : null;

  return {
    headingDegrees: normalizeAngle(headingDegrees),
    waterTrackDegrees,
    courseDegrees,
    speedMps,
    speedKnots: speedMps / KNOTS_TO_METERS_PER_SECOND,
    eastMps: east,
    northMps: north,
    tackSide: side,
  };
}

export function velocityMadeGood(velocity, bearingDegrees) {
  if (!velocity || !Number.isFinite(velocity.courseDegrees) || !Number.isFinite(bearingDegrees)) return null;
  return velocity.speedKnots
    * Math.cos(angleDifference(velocity.courseDegrees, bearingDegrees) * Math.PI / 180);
}
