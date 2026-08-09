import { describe, expect, it } from 'vitest';
import { groundVelocity, velocityMadeGood } from '../src/core/environment.js';

describe('environment vectors', () => {
  it('adds current as a ground-velocity vector', () => {
    const velocity = groundVelocity({
      headingDegrees: 0,
      boatSpeedKnots: 5,
      trueWindDirection: 90,
      currentSetDegrees: 90,
      currentDriftKnots: 2,
    });
    expect(velocity.courseDegrees).toBeCloseTo(21.801, 2);
    expect(velocity.speedKnots).toBeCloseTo(Math.hypot(5, 2), 5);
    expect(velocityMadeGood(velocity, 0)).toBeCloseTo(5, 5);
  });

  it('applies leeway away from the wind on both tacks', () => {
    const starboard = groundVelocity({
      headingDegrees: 45,
      boatSpeedKnots: 5,
      trueWindDirection: 0,
      leewayDegrees: 4,
    });
    const port = groundVelocity({
      headingDegrees: 315,
      boatSpeedKnots: 5,
      trueWindDirection: 0,
      leewayDegrees: 4,
    });
    expect(starboard.tackSide).toBe('port');
    expect(starboard.waterTrackDegrees).toBe(49);
    expect(port.tackSide).toBe('stbd');
    expect(port.waterTrackDegrees).toBe(311);
  });
});
