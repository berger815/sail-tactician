import { normalizeAngle } from './angles.js';
import { localMeters, METERS_PER_NAUTICAL_MILE } from './geo.js';

const finiteOr = (value, fallback) => Number.isFinite(Number(value)) ? Number(value) : fallback;

export function fixedWindModel({ direction, speed, source = 'fixed' } = {}) {
  return {
    type: 'fixed',
    source,
    direction: normalizeAngle(finiteOr(direction, 0)),
    speed: Math.max(0, finiteOr(speed, 0)),
  };
}

export function oscillatingWindModel({
  meanDirection,
  speed,
  amplitudeDegrees = 0,
  periodSeconds = 480,
  phase = 'mid',
  source = 'oscillating',
} = {}) {
  return {
    type: 'oscillating',
    source,
    meanDirection: normalizeAngle(finiteOr(meanDirection, 0)),
    speed: Math.max(0, finiteOr(speed, 0)),
    amplitudeDegrees: Math.max(0, finiteOr(amplitudeDegrees, 0)),
    periodSeconds: Math.max(1, finiteOr(periodSeconds, 480)),
    phase,
  };
}

export function zonedWindModel({ reference, base, zones = [], source = 'zones' } = {}) {
  return {
    type: 'zones',
    source,
    reference,
    base: fixedWindModel(base),
    zones: zones.map((zone) => ({
      distanceUpwindNm: finiteOr(zone.distanceUpwindNm ?? zone.distUpwindNm, 0),
      halfWidthNm: Math.max(0.01, finiteOr(zone.halfWidthNm, 0.3)),
      direction: normalizeAngle(finiteOr(zone.direction ?? zone.twd, 0)),
      speed: Math.max(0, finiteOr(zone.speed ?? zone.tws, 0)),
      blendRadiusNm: Math.max(0.05, finiteOr(zone.blendRadiusNm, 0.5)),
    })),
  };
}

function phaseRadians(phase) {
  if (phase === 'lift') return -Math.PI / 2;
  if (phase === 'head') return Math.PI / 2;
  return 0;
}

function weightedDirection(entries) {
  let east = 0;
  let north = 0;
  let weight = 0;
  for (const entry of entries) {
    if (!Number.isFinite(entry.direction) || !Number.isFinite(entry.weight) || entry.weight <= 0) continue;
    const radians = entry.direction * Math.PI / 180;
    east += Math.sin(radians) * entry.weight;
    north += Math.cos(radians) * entry.weight;
    weight += entry.weight;
  }
  if (!weight || (Math.abs(east) < 1e-12 && Math.abs(north) < 1e-12)) return null;
  return normalizeAngle(Math.atan2(east, north) * 180 / Math.PI);
}

export function windAt(model, { position = null, timeSeconds = 0 } = {}) {
  if (!model) return null;
  if (model.type === 'oscillating') {
    const phase = 2 * Math.PI * finiteOr(timeSeconds, 0) / model.periodSeconds + phaseRadians(model.phase);
    return {
      direction: normalizeAngle(model.meanDirection + model.amplitudeDegrees * Math.sin(phase)),
      speed: model.speed,
      source: model.source,
    };
  }
  if (model.type === 'zones' && model.reference && position) {
    const local = localMeters(model.reference, position);
    if (!local) return { ...model.base, source: model.source };
    const upwindRadians = model.base.direction * Math.PI / 180;
    const eastNm = local.east / METERS_PER_NAUTICAL_MILE;
    const northNm = local.north / METERS_PER_NAUTICAL_MILE;
    const upwindDistance = eastNm * Math.sin(upwindRadians) + northNm * Math.cos(upwindRadians);
    const crossDistance = Math.abs(eastNm * Math.cos(upwindRadians) - northNm * Math.sin(upwindRadians));
    const active = [];
    for (const zone of model.zones) {
      const alongGap = Math.abs(upwindDistance - zone.distanceUpwindNm);
      const crossGap = Math.max(0, crossDistance - zone.halfWidthNm);
      const distance = Math.hypot(alongGap, crossGap);
      const weight = Math.max(0, 1 - distance / zone.blendRadiusNm);
      if (weight > 0) active.push({ ...zone, weight });
    }
    if (!active.length) return { ...model.base, source: model.source };
    const totalWeight = active.reduce((sum, zone) => sum + zone.weight, 0);
    return {
      direction: weightedDirection(active),
      speed: active.reduce((sum, zone) => sum + zone.speed * zone.weight, 0) / totalWeight,
      source: model.source,
    };
  }
  return {
    direction: normalizeAngle(finiteOr(model.direction, 0)),
    speed: Math.max(0, finiteOr(model.speed, 0)),
    source: model.source ?? model.type ?? 'unknown',
  };
}

/** Parse NDBC latest-observation column tables, including station-specific files. */
export function parseNdbcLatestObservation(text, stationId = null) {
  if (typeof text !== 'string') return null;
  const lines = text.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  let headers = null;
  for (const line of lines) {
    const tokens = line.replace(/^#/, '').trim().split(/\s+/);
    if (!headers && tokens.includes('WDIR') && tokens.includes('WSPD')) {
      headers = tokens;
      continue;
    }
    if (!headers || line.startsWith('#')) continue;
    const values = line.split(/\s+/);
    if (values.length < headers.length) continue;
    const row = Object.fromEntries(headers.map((header, index) => [header, values[index]]));
    if (stationId && row.STN && row.STN.toUpperCase() !== String(stationId).toUpperCase()) continue;
    const direction = Number(row.WDIR);
    const speedMps = Number(row.WSPD);
    if (!Number.isFinite(direction) || !Number.isFinite(speedMps) || row.WDIR === 'MM' || row.WSPD === 'MM') continue;
    const year = Number(row.YYYY ?? row.YY);
    const fullYear = year < 100 ? 2000 + year : year;
    const month = Number(row.MM);
    const day = Number(row.DD);
    const hour = Number(row.hh);
    const minute = Number(row.mm);
    const observedAt = [fullYear, month, day, hour, minute].every(Number.isFinite)
      ? Date.UTC(fullYear, month - 1, day, hour, minute)
      : null;
    return {
      direction: normalizeAngle(direction),
      speedKnots: speedMps * 1.9438444924406,
      observedAt,
      stationId: row.STN ?? stationId ?? null,
    };
  }
  return null;
}
