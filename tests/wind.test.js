import { describe, expect, it } from 'vitest';
import {
  fixedWindModel,
  oscillatingWindModel,
  parseNdbcLatestObservation,
  windAt,
  zonedWindModel,
} from '../src/core/wind.js';

describe('wind models', () => {
  it.each([0, 359, 1])('preserves circular direction %s', (direction) => {
    expect(windAt(fixedWindModel({ direction, speed: 12 })).direction).toBe(direction);
  });

  it('uses oscillation period and phase deterministically', () => {
    const model = oscillatingWindModel({
      meanDirection: 359,
      speed: 10,
      amplitudeDegrees: 4,
      periodSeconds: 400,
      phase: 'mid',
    });
    expect(windAt(model, { timeSeconds: 0 }).direction).toBe(359);
    expect(windAt(model, { timeSeconds: 100 }).direction).toBe(3);
    expect(windAt(model, { timeSeconds: 300 }).direction).toBe(355);
  });

  it('blends zones around north using circular math', () => {
    const model = zonedWindModel({
      reference: { lat: 0, lon: 0 },
      base: { direction: 0, speed: 10 },
      zones: [
        { distanceUpwindNm: 0, direction: 350, speed: 8, blendRadiusNm: 1 },
        { distanceUpwindNm: 0, direction: 10, speed: 12, blendRadiusNm: 1 },
      ],
    });
    const wind = windAt(model, { position: { lat: 0, lon: 0 } });
    expect(wind.direction).toBeCloseTo(0, 8);
    expect(wind.speed).toBe(10);
  });

  it('parses station-specific NDBC column data and observation time', () => {
    const observation = parseNdbcLatestObservation(`
#YY  MM DD hh mm WDIR WSPD GST WVHT DPD APD MWD PRES ATMP WTMP DEWP VIS TIDE
#yr  mo dy hr mn degT m/s  m/s  m    sec sec degT hPa  degC degC degC nmi ft
2026 08 09 14 20 001  6.2  7.0 MM   MM  MM  MM   1015 29.0 28.0 MM   MM  MM
`, '41024');
    expect(observation).toMatchObject({ direction: 1, stationId: '41024' });
    expect(observation.speedKnots).toBeCloseTo(12.052, 3);
    expect(observation.observedAt).toBe(Date.UTC(2026, 7, 9, 14, 20));
  });
});
