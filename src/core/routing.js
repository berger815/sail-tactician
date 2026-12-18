import { angleDifference, absoluteAngleDifference, normalizeAngle } from './angles.js';
import { groundVelocity, tackSide } from './environment.js';
import {
  bearingDegrees,
  distanceMeters,
  EARTH_RADIUS_METERS,
  isCoordinate,
  localMeters,
  midpoint,
} from './geo.js';
import { polarSpeed } from './polars.js';
import { windAt } from './wind.js';

export const ROUTING_ENGINE_VERSION = 'trust-core-2';

const radians = (degrees) => degrees * Math.PI / 180;

function offsetCoordinate(origin, eastMeters, northMeters) {
  const latitude = origin.lat + northMeters / EARTH_RADIUS_METERS * 180 / Math.PI;
  const meanLatitude = radians((origin.lat + latitude) / 2);
  return {
    lat: latitude,
    lon: origin.lon + eastMeters / (EARTH_RADIUS_METERS * Math.cos(meanLatitude)) * 180 / Math.PI,
  };
}

function maneuverTypeForLeg(bearing, windDirection) {
  const twa = absoluteAngleDifference(bearing, windDirection);
  if (twa === null) return 'tack';
  return twa > 110 ? 'gybe' : twa < 70 ? 'tack' : 'turn';
}

function maneuverPenalty(type, options) {
  if (type === 'gybe') return Math.max(0, options.gybePenaltySeconds ?? 12);
  if (type === 'tack') return Math.max(0, options.tackPenaltySeconds ?? 20);
  return Math.max(0, Math.min(options.tackPenaltySeconds ?? 20, options.gybePenaltySeconds ?? 12));
}

function headingStates({ wind, polar, current, leewayDegrees, headingStepDegrees }) {
  const states = [];
  const step = Math.max(1, Math.min(10, headingStepDegrees ?? 2));
  function sample(heading) {
    const twa = absoluteAngleDifference(heading, wind.direction);
    const boatSpeedKnots = polarSpeed(polar, wind.speed, twa);
    if (!Number.isFinite(boatSpeedKnots) || boatSpeedKnots <= 0.05) return null;
    const velocity = groundVelocity({
      headingDegrees: heading, boatSpeedKnots, trueWindDirection: wind.direction,
      leewayDegrees, currentSetDegrees: current?.setDegrees ?? 0,
      currentDriftKnots: current?.driftKnots ?? 0,
    });
    if (!Number.isFinite(velocity?.courseDegrees) || velocity.speedMps <= 0.02) return null;
    return { heading, boatSpeedKnots, velocity, side: tackSide(heading, wind.direction) };
  }
  for (let heading = 0; heading < 360; heading += step) {
    const state = sample(heading);
    if (state) states.push(state);
  }
  return { states, sample, step };
}

// Solve for zero cross-track velocity, including current and leeway. Never
// interpolate a fictitious course across a no-go zone or a change of tack.
function directCandidate(origin, target, grid, bearing, distance) {
  const {states, sample, step} = grid;
  const cross = s => Math.sin(radians(s.velocity.courseDegrees - bearing)) * s.velocity.speedMps;
  const roots = [];
  for (let i=0; i<states.length; i++) {
    const left=states[i], right=states[(i+1)%states.length];
    let lo=left.heading, hi=right.heading+(i===states.length-1?360:0);
    const sign=cross(left);
    if (Math.abs(sign)<1e-10) roots.push(left);
    if (hi-lo>step+1e-8 || sign*cross(right)>=0) continue;
    for (let k=0;k<32;k++) {
      const mid=(lo+hi)/2;
      const state=sample(mid%360);
      if (!state) break;
      const residual=cross(state);
      if (Math.abs(residual)<1e-9) { roots.push(state); break; }
      if (sign*residual>0) lo=mid;
      else hi=mid;
    }
  }
  let best = null;
  for (const state of roots) {
    const error = absoluteAngleDifference(state.velocity.courseDegrees, bearing);
    // Prefer the state whose ground track actually intersects the mark. Faster
    // nearby headings are not direct routes if they sail past it.
    if (!Number.isFinite(error) || error > 0.00001) continue;
    const progressMps = state.velocity.speedMps * Math.cos(radians(error));
    if (progressMps <= 0.02) continue;
    const etaSeconds = distance / progressMps;
    if (!best || etaSeconds < best.etaSeconds) {
      best = {
        label: `${String(state.side ?? 'direct').toUpperCase()} DIRECT`,
        type: 'direct',
        path: [{ ...origin, type: 'start' }, { ...target, type: 'mark' }],
        etaSeconds,
        distanceMeters: distance,
        maneuverCount: 0,
        firstHeading: state.heading,
        lastHeading: state.heading,
        firstCourse: state.velocity.courseDegrees,
        lastCourse: state.velocity.courseDegrees,
        minBoardMeters: distance,
      };
    }
  }
  return best;
}

function oneManeuverCandidates(origin, target, states, bearing, directDistance, options) {
  const displacement = localMeters(origin, target);
  if (!displacement) return [];
  const type = maneuverTypeForLeg(bearing, options.wind.direction);
  if (type === 'turn') return [];
  const penalty = maneuverPenalty(type, options);
  const minBoard = directDistance > 926 ? 90 : 30;
  const maximumDistance = Math.max(directDistance * 2.8, directDistance + 3704);
  const candidates = [];
  for (let firstIndex = 0; firstIndex < states.length; firstIndex += 1) {
    const first = states[firstIndex];
    if (!first.side) continue;
    const a = {
      east: Math.sin(radians(first.velocity.courseDegrees)),
      north: Math.cos(radians(first.velocity.courseDegrees)),
    };
    for (let secondIndex = 0; secondIndex < states.length; secondIndex += 1) {
      const second = states[secondIndex];
      if (!second.side || first.side === second.side) continue;
      const b = {
        east: Math.sin(radians(second.velocity.courseDegrees)),
        north: Math.cos(radians(second.velocity.courseDegrees)),
      };
      const determinant = a.east * b.north - b.east * a.north;
      if (Math.abs(determinant) < 1e-7) continue;
      const firstDistance = (displacement.east * b.north - b.east * displacement.north) / determinant;
      const secondDistance = (a.east * displacement.north - displacement.east * a.north) / determinant;
      if (firstDistance < minBoard || secondDistance < minBoard) continue;
      if (firstDistance + secondDistance > maximumDistance) continue;
      const etaSeconds = firstDistance / first.velocity.speedMps
        + secondDistance / second.velocity.speedMps
        + penalty;
      if (!Number.isFinite(etaSeconds)) continue;
      const maneuver = offsetCoordinate(
        origin,
        a.east * firstDistance,
        a.north * firstDistance,
      );
      candidates.push({
        label: `${first.side.toUpperCase()} 1 ${type.toUpperCase()}`,
        type,
        path: [
          { ...origin, type: 'start' },
          { ...maneuver, type, side: first.side },
          { ...target, type: 'mark' },
        ],
        etaSeconds,
        distanceMeters: firstDistance + secondDistance,
        maneuverCount: 1,
        firstHeading: first.heading,
        lastHeading: second.heading,
        firstCourse: first.velocity.courseDegrees,
        lastCourse: second.velocity.courseDegrees,
        minBoardMeters: Math.min(firstDistance, secondDistance),
      });
    }
  }
  return candidates;
}

function deduplicateCandidates(candidates, limit) {
  const seen = new Set();
  const output = [];
  for (const candidate of candidates.sort((a, b) => a.etaSeconds - b.etaSeconds)) {
    const key = [
      candidate.type,
      Math.round(candidate.firstHeading / 2) * 2,
      Math.round(candidate.lastHeading / 2) * 2,
      Math.round(candidate.etaSeconds / 5),
    ].join(':');
    if (seen.has(key)) continue;
    seen.add(key);
    output.push(candidate);
    if (output.length >= limit) break;
  }
  return output;
}

export function solveLeg({ origin, target, wind, polar, current = {}, options = {} } = {}) {
  if (!isCoordinate(origin) || !isCoordinate(target) || !wind || !polar) return { candidates: [], reason: 'invalid-input' };
  const distance = distanceMeters(origin, target);
  const bearing = bearingDegrees(origin, target);
  if (!Number.isFinite(distance) || distance < 1 || !Number.isFinite(bearing)) return { candidates: [], reason: 'invalid-leg' };
  const grid = headingStates({
    wind,
    polar,
    current,
    leewayDegrees: options.leewayDegrees ?? 0,
    headingStepDegrees: options.headingStepDegrees ?? 2,
  });
  const {states} = grid;
  if (!states.length) return { candidates: [], reason: 'no-sailable-headings' };
  const direct = directCandidate(origin, target, grid, bearing, distance);
  const turns = oneManeuverCandidates(origin, target, states, bearing, distance, { ...options, wind });
  const candidates = deduplicateCandidates([direct, ...turns].filter(Boolean), options.candidateLimit ?? 16);
  return {
    candidates,
    recommended: candidates[0] ?? null,
    reason: candidates.length ? 'ok' : 'no-route',
    bearing,
    distanceMeters: distance,
    wind,
    engineVersion: ROUTING_ENGINE_VERSION,
  };
}

/**
 * At a point mark, model the short turn from inbound to outbound track.
 * North to west turns to port. This checks turn sense, not hull clearance.
 */
export function roundingConstraintSatisfied({ approach, mark, departure, rounding = 'none', toleranceMeters = 1 } = {}) {
  if (rounding === 'none' || !rounding) return true;
  if (!isCoordinate(approach) || !isCoordinate(mark) || !isCoordinate(departure)) return false;
  const inbound = localMeters(approach, mark);
  const outbound = localMeters(mark, departure);
  const cross = inbound.east * outbound.north - inbound.north * outbound.east;
  const scale = Math.max(1, Math.hypot(inbound.east + outbound.east, inbound.north + outbound.north));
  if (Math.abs(cross) / scale <= toleranceMeters) return false;
  return rounding === 'port' ? cross > 0 : (rounding === 'stbd' || rounding === 'starboard') && cross < 0;
}

function targetPoint(target) {
  if (isCoordinate(target)) return target;
  return target?.point;
}

function pathWithoutDuplicateStart(existing, addition) {
  if (!existing.length) return addition.map((point) => ({ ...point }));
  return [...existing, ...addition.slice(1).map((point) => ({ ...point }))];
}

export function solveCourse({
  origin,
  targets,
  windModel,
  polar,
  current = {},
  options = {},
} = {}) {
  if (!isCoordinate(origin) || !Array.isArray(targets) || !targets.length || !windModel || !polar) {
    return { solution: null, reason: 'invalid-input', engineVersion: ROUTING_ENGINE_VERSION };
  }
  const beamWidth = Math.max(2, Math.min(64, options.beamWidth ?? 24));
  let beam = [{
    point: origin,
    path: [{ ...origin, type: 'start' }],
    legs: [],
    totalEtaSeconds: 0,
    maneuverCount: 0,
    previousApproach: null,
    previousTarget: null,
  }];

  for (let index = 0; index < targets.length; index += 1) {
    const targetSpec = targets[index];
    const target = targetPoint(targetSpec);
    if (!isCoordinate(target)) return { solution: null, reason: `invalid-target-${index}`, engineVersion: ROUTING_ENGINE_VERSION };
    const expanded = [];
    const legCache = new Map();
    for (const state of beam) {
      const samplePosition = midpoint(state.point, target);
      const wind = windAt(windModel, { position: samplePosition, timeSeconds: state.totalEtaSeconds });
      // All paths to this mark share the same endpoints. Oscillating
      // wind can still yield distinct leg inputs for different arrival times.
      const key = JSON.stringify(wind);
      if (!legCache.has(key)) legCache.set(key, solveLeg({ origin: state.point, target, wind, polar, current, options }));
      const leg = legCache.get(key);
      for (const candidate of leg.candidates) {
        let roundingTurnDegrees = null;
        if (state.previousTarget?.rounding && state.previousTarget.rounding !== 'none') {
          const departure = candidate.path[1];
          const natural = roundingConstraintSatisfied({
            approach: state.previousApproach,
            mark: targetPoint(state.previousTarget),
            departure,
            rounding: state.previousTarget.rounding,
            toleranceMeters: options.roundingToleranceMeters ?? 1,
          });
          const previous = state.legs.at(-1);
          const side = state.previousTarget.rounding;
          const turn = angleDifference(candidate.firstCourse, previous.lastCourse);
          // Reciprocal reaches have no alternative board. An out-and-back
          // requires a U-turn on the specified side, even just past 180°.
          const reversal = previous.type === 'direct' && candidate.type === 'direct'
            && Math.abs(turn) >= 160 && ['port','stbd','starboard'].includes(side);
          if (!natural && !reversal) continue;
          roundingTurnDegrees = side === 'port' ? -normalizeAngle(-turn) : normalizeAngle(turn);
        }
        const path = pathWithoutDuplicateStart(state.path, candidate.path);
        const annotatedCandidate = {
          ...candidate,
          roundingTurnDegrees,
          target: { ...targetSpec, point: target },
          wind,
        };
        expanded.push({
          point: target,
          path,
          legs: [...state.legs, annotatedCandidate],
          totalEtaSeconds: state.totalEtaSeconds + candidate.etaSeconds,
          maneuverCount: state.maneuverCount + candidate.maneuverCount,
          previousApproach: candidate.path[candidate.path.length - 2],
          previousTarget: { ...targetSpec, point: target },
        });
      }
    }
    if (!expanded.length) {
      return { solution: null, reason: `no-legal-route-${index}`, engineVersion: ROUTING_ENGINE_VERSION };
    }
    beam = expanded
      .sort((a, b) => a.totalEtaSeconds - b.totalEtaSeconds || a.maneuverCount - b.maneuverCount)
      .slice(0, beamWidth);
  }

  const best = beam[0];
  const alternatives = beam.slice(1, 6).map((state) => ({
    totalEtaSeconds: state.totalEtaSeconds,
    maneuverCount: state.maneuverCount,
    firstHeading: state.legs[0]?.firstHeading ?? null,
  }));
  return {
    solution: {
      ...best,
      alternatives,
      engineVersion: ROUTING_ENGINE_VERSION,
      inputSummary: {
        targetCount: targets.length,
        currentSetDegrees: normalizeAngle(current.setDegrees ?? 0),
        currentDriftKnots: Math.max(0, current.driftKnots ?? 0),
        leewayDegrees: Math.max(0, options.leewayDegrees ?? 0),
      },
    },
    reason: 'ok',
    engineVersion: ROUTING_ENGINE_VERSION,
  };
}
