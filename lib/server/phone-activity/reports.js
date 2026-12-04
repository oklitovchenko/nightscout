'use strict';

// Wire validation adapted from Sugar Glass phone-telemetry (MIT).
// Copyright (c) 2026 Quietglass. See core/LICENSE.

const ACTIVITY_PREFIX = 'aaps-activity://';
const LOCATION_PREFIX = 'aaps-location://';
const SLOT_MS = 5000;
const REPORT_MS = 20000;
const LOCATION_MAX_AGE = 120000;
const FUTURE_TOLERANCE_MS = 60000;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const STATUS = ['available', 'unavailable', 'disabled'];
const SESSION_REASONS = [
  'observation_start', 'clock_correction', 'permission_change'
];
const DERIVED_FIELDS = [
  'minute', 'activity', 'context', 'counts', 'percentages', 'reason',
  'measuredAt', 'maxAgeMs'
];
const OBSERVATION_FIELDS = [
  'windowStart', 'windowEnd', 'windowMs', 'samplePeriodMs', 'slots', 'current'
];
const DROP_COUNTERS = [
  'lateNativeDroppedCount', 'lateRawDroppedCount', 'lateStepsDroppedCount'
];
const NATIVE_KINDS = [
  'vehicle', 'bicycle', 'on_foot', 'still', 'unknown', 'tilting',
  undefined, 'walk', 'run'
];

function object (value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function finite (value, min = 0, max = Number.MAX_VALUE) {
  return Number.isFinite(value) && value >= min && value <= max;
}

function integer (value, min = 0, max = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(value) && value >= min && value <= max;
}

function epoch (value, now) {
  return integer(value, 100000000001) && value <= now + FUTURE_TOLERANCE_MS;
}

function inside (time, start, end) {
  return integer(time, start) && time < end;
}

function belongsTo (row, prefix) {
  return object(row) && typeof row.device === 'string'
    && row.device.length <= 256 && row.device.startsWith(prefix)
    && row.device.slice(prefix.length).trim().length > 0;
}

// Null marks missing wire evidence. Undefined marks malformed evidence.
function periodicity (value, start, end) {
  if (value === null) return null;
  if (!object(value)) return undefined;

  const { segmentStartAt, sampleCount, correlations } = value;
  if (!inside(segmentStartAt, start, end) || !integer(sampleCount, 100, 125)
    || value.resamplePeriodMs !== 40 || value.firstLagMs !== 200
    || value.lagStepMs !== 40 || (segmentStartAt - start) % 40 !== 0
    || segmentStartAt + (sampleCount - 1) * 40 >= end
    || !Array.isArray(correlations) || correlations.length !== 36) {
    return undefined;
  }

  // Copy on normalization and reject sparse arrays as malformed input.
  const coefficients = Array.from(correlations);
  const invalid = coefficients.some((coefficient) => {
    if (coefficient === null) return false;
    if (!finite(coefficient, -1, 1)) return true;
    const scaled = coefficient * 1e6;
    return Math.abs(scaled - Math.round(scaled)) > 1e-6;
  });
  if (invalid || !coefficients.some(Number.isFinite)) return undefined;

  return {
    segmentStartAt, sampleCount, resamplePeriodMs: 40, firstLagMs: 200,
    lagStepMs: 40, correlations: coefficients
  };
}

function acceleration (value, start, end) {
  if (value === null) return null;
  if (!object(value)) return undefined;

  const {
    sampleCount, firstAt, lastAt, spanMs, maxGapMs, occupiedBins,
    coverageRatio, resolutionMps2, features: wireFeatures
  } = value;
  if (!integer(sampleCount, 1) || !inside(firstAt, start, end)
    || !inside(lastAt, firstAt, end) || !finite(spanMs)
    || Math.abs(spanMs - (lastAt - firstAt)) >= 1
    || !finite(maxGapMs, 0, spanMs) || value.targetHz !== 25
    || !integer(occupiedBins, 1, Math.min(125, sampleCount))
    || !finite(coverageRatio, 0, 1)
    || Math.abs(coverageRatio - occupiedBins / 125) > 1e-9
    || (Object.hasOwn(value, 'resolutionMps2')
      && !finite(resolutionMps2, Number.MIN_VALUE))) return undefined;

  // The recorder rounds the report's two durations independently.
  if (sampleCount === 1 ? spanMs !== 0 || maxGapMs !== 0
    : maxGapMs === 0
      || maxGapMs * (sampleCount - 1) + sampleCount / 2e6 < spanMs) {
    return undefined;
  }

  const complete = sampleCount >= 90 && spanMs >= 4500
    && firstAt - start <= 500 && end - lastAt <= 500 && maxGapMs <= 250;
  let features = null;
  if (complete) {
    if (!object(wireFeatures)) return undefined;
    const {
      centeredRmsMps2, magnitudeMeanMps2, magnitudeVarianceMps4,
      magnitudeMadMps2
    } = wireFeatures;
    if (!finite(centeredRmsMps2) || !finite(magnitudeMeanMps2)
      || !finite(magnitudeVarianceMps4) || !finite(magnitudeMadMps2)) {
      return undefined;
    }
    const correlations = periodicity(wireFeatures.periodicity, start, end);
    if (correlations === undefined || (correlations && (
      correlations.segmentStartAt < firstAt
      || correlations.segmentStartAt + (correlations.sampleCount - 1) * 40
        > lastAt
    ))) return undefined;
    features = {
      centeredRmsMps2, magnitudeMeanMps2, magnitudeVarianceMps4,
      magnitudeMadMps2, periodicity: correlations
    };
  } else if (wireFeatures !== null) {
    return undefined;
  }

  return {
    sampleCount, firstAt, lastAt, spanMs, maxGapMs, targetHz: 25,
    occupiedBins, coverageRatio, features,
    ...(resolutionMps2 === undefined ? {} : { resolutionMps2 })
  };
}

function steps (value, start, end) {
  if (value === null) return null;
  if (!object(value)) return undefined;

  const { source, complete, count, measuredAt } = value;
  if ((source !== 'step_detector' && source !== 'step_counter')
    || typeof complete !== 'boolean'
    || (complete ? !integer(count) : count !== null)
    || (source === 'step_counter' && complete)
    || (Object.hasOwn(value, 'measuredAt') && !inside(measuredAt, start, end))
    || (count > 0 && measuredAt === undefined)) return undefined;

  return {
    source, complete, count,
    ...(measuredAt === undefined ? {} : { measuredAt })
  };
}

function nativeObservations (value, start, end) {
  if (!Array.isArray(value) || value.length > 16) return null;
  const observations = [];
  for (const item of value) {
    if (!object(item)) return null;
    const { measuredAt, source, transition, candidates } = item;
    if (!inside(measuredAt, start, end)
      || (source !== 'update' && source !== 'transition')
      || !Array.isArray(candidates) || !integer(candidates.length, 1, 8)
      || measuredAt < (observations.at(-1)?.measuredAt ?? start)
      || (source === 'transition'
        ? candidates.length !== 1 || (transition !== 'enter'
          && transition !== 'exit')
        : Object.hasOwn(item, 'transition'))) return null;

    const normalized = [];
    for (const candidate of candidates) {
      if (!object(candidate)) return null;
      const { type, kind, score } = candidate;
      if (!integer(type, -2147483648, 2147483647)
        || kind !== (NATIVE_KINDS[type] ?? 'unknown')
        || normalized.some((existing) => existing.type === type)
        || (Object.hasOwn(candidate, 'score')
          && (source === 'transition' || !integer(score, 0, 100)))) return null;
      normalized.push({
        type, kind, ...(score === undefined ? {} : { score })
      });
    }
    observations.push({
      measuredAt, source, candidates: normalized,
      ...(source === 'transition' ? { transition } : {})
    });
  }
  return observations;
}

function slot (value, start) {
  if (!object(value)) return null;
  const { end, quality, nativeDroppedCount } = value;
  if (value.start !== start || end !== start + SLOT_MS
    || !integer(nativeDroppedCount)) return null;

  const accel = acceleration(value.accelerometer, start, end);
  const step = steps(value.steps, start, end);
  const native = nativeObservations(value.native, start, end);
  if (accel === undefined || step === undefined || native === null) return null;
  const expectedQuality = accel === null ? 'missing'
    : accel.features ? 'complete' : 'partial';
  if (quality !== expectedQuality) return null;

  const latest = Math.max(accel?.lastAt ?? -Infinity,
    step?.measuredAt ?? -Infinity, native.at(-1)?.measuredAt ?? -Infinity);
  if (latest === -Infinity ? Object.hasOwn(value, 'measuredAt')
    : value.measuredAt !== latest) return null;

  return {
    start, end, quality, accelerometer: accel, steps: step, native,
    nativeDroppedCount, ...(latest === -Infinity ? {} : { measuredAt: latest })
  };
}

function parseActivity (row, now = Date.now()) {
  if (!belongsTo(row, ACTIVITY_PREFIX)) return null;
  const value = row.aapsActivity;
  if (!object(value)) return null;
  const {
    reportedAt, status, sessionId, sessionSequence, sessionReason
  } = value;
  if (value.schemaVersion !== 4 || value.source !== 'aaps-phone'
    || value.algorithmVersion !== 'phone-motion-features-v4'
    || value.reportIntervalMs !== REPORT_MS || !epoch(reportedAt, now)
    || !STATUS.includes(status) || !SESSION_REASONS.includes(sessionReason)
    || typeof sessionId !== 'string' || !UUID.test(sessionId)
    || !integer(sessionSequence, 1)
    || DERIVED_FIELDS.some((field) => Object.hasOwn(value, field))) return null;

  const report = {
    device: row.device, reportedAt, status, sessionId, sessionSequence,
    sessionReason
  };
  if (status === 'disabled') {
    if (value.method !== 'none' || [...OBSERVATION_FIELDS, ...DROP_COUNTERS]
      .some((field) => Object.hasOwn(value, field))) return null;
    return report;
  }

  const { windowStart, windowEnd, slots: wireSlots } = value;
  if (value.method !== 'signal_features' || !epoch(windowStart, now)
    || !epoch(windowEnd, now) || windowEnd > now || windowEnd > reportedAt
    || windowEnd % REPORT_MS !== 0 || windowEnd - windowStart !== REPORT_MS
    || value.windowMs !== REPORT_MS || value.samplePeriodMs !== SLOT_MS
    || !DROP_COUNTERS.every((field) => integer(value[field]))
    || !Array.isArray(wireSlots) || wireSlots.length !== 4) return null;

  const slots = Array.from(wireSlots, (wireSlot, index) =>
    slot(wireSlot, windowStart + index * SLOT_MS));
  if (slots.includes(null) || (status === 'available')
    !== slots.some(({ measuredAt }) => measuredAt !== undefined)) return null;

  const current = slot(value.current, windowEnd - SLOT_MS);
  if (!current || value.current.maxAgeMs !== 30000
    || JSON.stringify(current) !== JSON.stringify(slots[3])) return null;

  return { ...report, slots, current: { ...current, maxAgeMs: 30000 } };
}

function parseLocation (row, now = Date.now()) {
  if (!belongsTo(row, LOCATION_PREFIX)) return null;
  const value = row.aapsLocation;
  if (!object(value)) return null;
  const { device } = row;
  const { reportedAt, status, reportIntervalMs, measuredAt, latitude, longitude,
    accuracyM, speedMps, courseDeg, altitudeM } = value;
  if (value.source !== 'aaps-phone' || value.schemaVersion !== 2
    || !epoch(reportedAt, now) || !STATUS.includes(status)
    || (reportIntervalMs !== REPORT_MS && reportIntervalMs !== 30000)
    || value.maxAgeMs !== LOCATION_MAX_AGE) return null;

  const report = { device, reportedAt, status, fix: null };
  if (status !== 'available') return report;
  if (!epoch(measuredAt, now) || measuredAt > reportedAt
    || reportedAt - measuredAt > LOCATION_MAX_AGE
    || !finite(latitude, -90, 90) || !finite(longitude, -180, 180)
    || !finite(accuracyM)) return null;

  report.fix = {
    device, measuredAt, latitude, longitude, accuracyM,
    ...(finite(speedMps) ? { speedMps } : {}),
    ...(finite(courseDeg) && courseDeg < 360 ? { courseDeg } : {}),
    ...(Number.isFinite(altitudeM) ? { altitudeM } : {})
  };
  return report;
}

module.exports = { parseActivity, parseLocation };
