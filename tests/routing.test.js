import { describe, expect, it } from 'vitest';
import { solveCourse, solveLeg, roundingConstraintSatisfied } from '../src/core/routing.js';
import { fixedWindModel } from '../src/core/wind.js';

const polar = {
  10: { 0: 0, 35: 0, 45: 5, 60: 5.5, 90: 6, 120: 6, 150: 5.5, 180: 5 },
};
const origin = { lat: 0, lon: 0 };
const north = { lat: 0.01, lon: 0 };
const east = { lat: 0, lon: 0.01 };

describe('deterministic routing core', () => {
  it('selects a direct route on a sailable reach', () => {
    const result = solveLeg({ origin, target: north, wind: { direction: 90, speed: 10 }, polar });
    expect(result.reason).toBe('ok');
    expect(result.recommended.type).toBe('direct');
    expect(result.recommended.firstHeading).toBeCloseTo(0, 0);
  });

  it('uses a maneuver when the mark is directly upwind', () => {
    const result = solveLeg({ origin, target: north, wind: { direction: 0, speed: 10 }, polar });
    expect(result.reason).toBe('ok');
    expect(result.recommended.type).toBe('tack');
    expect(result.recommended.maneuverCount).toBe(1);
  });

  it('keeps a direct route for a sailable downwind mark', () => {
    const south = { lat: -0.01, lon: 0 };
    const result = solveLeg({ origin, target: south, wind: { direction: 0, speed: 10 }, polar });
    expect(result.reason).toBe('ok');
    expect(result.recommended.type).toBe('direct');
    expect(result.recommended.firstHeading).toBeCloseTo(180, 0);
  });

  it('returns positive boards after an offset past-layline start', () => {
    const pastLayline = { lat: -0.002, lon: 0.008 };
    const result = solveLeg({ origin: pastLayline, target: north, wind: { direction: 0, speed: 10 }, polar });
    expect(result.recommended.type).toBe('tack');
    expect(result.recommended.minBoardMeters).toBeGreaterThan(0);
    expect(result.recommended.path).toHaveLength(3);
  });

  it('changes the commanded heading and ETA for current', () => {
    const still = solveLeg({ origin, target: north, wind: { direction: 90, speed: 10 }, polar });
    const current = solveLeg({
      origin,
      target: north,
      wind: { direction: 90, speed: 10 },
      polar,
      current: { setDegrees: 90, driftKnots: 1.5 },
    });
    expect(current.recommended.firstHeading).toBeGreaterThan(345);
    expect(current.recommended.firstHeading).not.toBe(still.recommended.firstHeading);
    expect(current.recommended.etaSeconds).not.toBeCloseTo(still.recommended.etaSeconds, 2);
  });

  it('changes the commanded heading for leeway', () => {
    const noLeeway = solveLeg({ origin, target: north, wind: { direction: 90, speed: 10 }, polar });
    const leeway = solveLeg({
      origin,
      target: north,
      wind: { direction: 90, speed: 10 },
      polar,
      options: { leewayDegrees: 6 },
    });
    expect(leeway.recommended.firstHeading).not.toBe(noLeeway.recommended.firstHeading);
  });

  it('enforces port and starboard rounding as opposite hard constraints', () => {
    const approach = { lat: -0.001, lon: 0 };
    const mark = { lat: 0, lon: 0 };
    const eastDeparture = { lat: 0.001, lon: 0.001 };
    expect(roundingConstraintSatisfied({ approach, mark, departure: eastDeparture, rounding: 'port' })).toBe(false);
    expect(roundingConstraintSatisfied({ approach, mark, departure: eastDeparture, rounding: 'stbd' })).toBe(true);
  });

  it('chooses the full-course route over the locally fastest first leg when rounding requires it', () => {
    const start = { lat: -0.01, lon: 0 };
    const mark = { lat: 0, lon: 0, rounding: 'stbd' };
    const finish = { lat: -0.012, lon: -0.012 };
    const local = solveLeg({ origin: start, target: mark, wind: { direction: 0, speed: 10 }, polar });
    const course = solveCourse({
      origin: start,
      targets: [mark, finish],
      windModel: fixedWindModel({ direction: 0, speed: 10 }),
      polar,
    });
    expect(course.reason).toBe('ok');
    expect(course.solution.legs[0].firstHeading).not.toBe(local.recommended.firstHeading);
    expect(roundingConstraintSatisfied({
      approach: course.solution.legs[0].path.at(-2),
      mark,
      departure: course.solution.legs[1].path[1],
      rounding: 'stbd',
    })).toBe(true);
  });

  it('replays identical inputs byte-for-byte and records environmental inputs', () => {
    const input = {
      origin,
      targets: [{ ...east, rounding: 'none' }, { ...north, rounding: 'none' }],
      windModel: fixedWindModel({ direction: 0, speed: 10 }),
      polar,
      current: { setDegrees: 180, driftKnots: 0.3 },
      options: { leewayDegrees: 2, tackPenaltySeconds: 21, gybePenaltySeconds: 13 },
    };
    const first = solveCourse(input);
    const replay = solveCourse(structuredClone(input));
    expect(JSON.stringify(replay)).toBe(JSON.stringify(first));
    expect(first.solution.inputSummary).toMatchObject({
      targetCount: 2,
      currentSetDegrees: 180,
      currentDriftKnots: 0.3,
      leewayDegrees: 2,
    });
  });
});

describe('race-course geometry regression checks', () => {
  it.each([['port', -180], ['stbd', 180]])('rounds reciprocal reaches to %s', (rounding, expected) => {
    const result = solveCourse({
      origin, targets: [{ ...north, rounding }, origin],
      windModel: fixedWindModel({ direction: 90, speed: 10 }), polar,
    });
    expect(result.solution.legs[1].roundingTurnDegrees).toBeCloseTo(expected);
  });

  it('solves the heading between grid samples as the track crosses north', () => {
    const {recommended} = solveLeg({
      origin, target: north, wind: {direction: 90, speed: 10}, polar,
      current: {setDegrees: 90, driftKnots: 0.07},
    });
    expect(recommended.firstHeading).toBeGreaterThan(359);
    expect(Math.sin(recommended.firstCourse*Math.PI/180)).toBeCloseTo(0, 7);
  });

  it('returns no route when adverse current exceeds all polar speeds', () => {
    const leg = solveLeg({origin, target: north, wind: {direction: 90, speed: 10},
      polar, current: {setDegrees: 180, driftKnots: 9}});
    expect(leg.recommended).toBeNull();
  });
});
