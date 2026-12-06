'use strict';

const { effectiveNative, latestNativeAt, strongCandidates } =
  require('./activity-native');
const { currentVehicleMotionAt, cyclingEvidenceAt, travelEvidenceAt,
  VEHICLE_GPS_MAX_AGE_MS } = require('./travel-evidence');

const MOVEMENT_ALGORITHM = 'phone-movement-v4';
const CONNECTION_MS = 180_000;
const NATIVE_TRAVEL_MAX_AGE_MS = 30_000;
const CONTEXT_SLOTS = 12;
const GAIT = ['walk', 'run'];
const TRAVEL = ['vehicle', 'bicycle'];
const LEVELS = [
  ['motion_high', 6], ['motion_moderate', 2], ['motion_low', 0.2],
];

function movementBand(rows) {
  const recent = rows.slice(-4);
  if (recent.length !== 4) return null;
  const amplitude = recent.map(({ raw, slot }) => {
    const accel = raw.accelerometer;
    const features = accel?.features;
    const magnitude = features?.magnitudeMeanMps2;
    if (raw.quality !== 'complete' || raw.measuredAt === undefined ||
        raw.nativeDroppedCount || slot.reason === 'conflict' ||
        !(accel?.coverageRatio >= 0.8) ||
        !(magnitude >= 7 && magnitude <= 30)) return NaN;
    const rms = features.centeredRmsMps2;
    return magnitude <= 12 || rms >= 2 ? rms : NaN;
  });
  if (!amplitude.every(Number.isFinite)) return null;
  return LEVELS.find(([, minimum]) => amplitude.at(-1) >= minimum &&
    amplitude.filter((rms) => rms >= minimum).length >= 3)?.[0] ?? null;
}

function gaitContext(rows, family) {
  let bouts = 0;
  let consecutive = 0;
  for (const { slot } of rows) {
    if (slot.activity === family) {
      if (++consecutive === 2) bouts++;
    } else if (slot.activity !== 'unknown') {
      consecutive = 0;
    } else {
      // An ambiguous interval cannot prove a pause between bouts.
      consecutive = 0;
      bouts = 0;
    }
  }
  if (bouts >= 2 && consecutive >= 2) return family + '_irregular';
  return consecutive >= 2 ? family : null;
}

class MovementProfile {
  rows = [];
  lastTravel = null;

  reset() {
    this.rows = [];
    this.lastTravel = null;
  }

  classify(raw, slot, fixes, source) {
    if (this.rows.at(-1)?.raw.end !== raw.start ||
        slot.reason === 'conflict') this.rows = [];
    this.rows.push({ raw, slot });
    if (this.rows.length > CONTEXT_SLOTS) this.rows.shift();
    if (raw.measuredAt === undefined || slot.reason === 'conflict') {
      return 'unknown';
    }

    const band = movementBand(this.rows);
    const gait = GAIT.includes(slot.activity) &&
      gaitContext(this.rows, slot.activity);
    const travel = this.travel(raw.end, fixes, source,
      slot.context === 'transport' || !!band || !!this.lastTravel);
    if (travel) return travel;
    if (gait) {
      this.lastTravel = null;
      return gait;
    }
    if (slot.context === 'transport') return 'unknown';
    if (this.lastTravel && raw.end - this.lastTravel.end <= 120_000) {
      return 'unknown';
    }
    if (slot.context === 'phone_resting') return 'phone_resting';
    if (band && slot.activity !== 'stationary') return band;
    return slot.activity === 'stationary' ? 'stationary' : 'unknown';
  }

  travel(end, fixes, source, considerGps) {
    const recent = this.rows.filter(({ raw }) =>
      end - raw.end < NATIVE_TRAVEL_MAX_AGE_MS);
    const observations = recent.flatMap(({ raw }) => raw.native);
    const fence = Math.max(latestNativeAt(observations, GAIT),
      latestNativeAt(observations, ['on_foot', 'still', 'unknown']),
      latestNativeAt(observations, TRAVEL, true));
    const positive = effectiveNative(observations).filter(({ measuredAt }) =>
      measuredAt > fence);
    const modes = TRAVEL.filter((kind) =>
      Number.isFinite(latestNativeAt(positive, [kind])));
    if (!considerGps && !modes.length) return null;

    const gps = currentVehicleMotionAt(fixes, source, end);
    const stoppedAt = gps?.stoppedAt ?? -Infinity;
    if (this.lastTravel && stoppedAt >= this.lastTravel.measuredAt) {
      this.lastTravel = null;
    }
    const after = Math.max(stoppedAt, fence);
    if (modes.length === 1) {
      const [mode] = modes;
      const votes = recent.filter(({ raw }) => raw.native.some((event) =>
        event.transition !== 'exit' && event.measuredAt > after &&
        strongCandidates(event).some(({ kind }) => kind === mode)));
      const entered = positive.some((event) => event.transition === 'enter' &&
        event.measuredAt > after &&
        strongCandidates(event).some(({ kind }) => kind === mode));
      const nativeAt = latestNativeAt(positive, [mode]);
      const prior = this.lastTravel;
      const retained = prior?.mode === 'vehicle' && gps?.epoch === prior.epoch &&
        end - prior.measuredAt <= VEHICLE_GPS_MAX_AGE_MS &&
        nativeAt > prior.measuredAt ? prior.measuredAt : -Infinity;
      const evidenceAt = mode === 'bicycle'
        ? cyclingEvidenceAt(fixes, source, end, after)
        : Math.max(gps?.movingAt ?? -Infinity, retained);
      if (evidenceAt > after && (votes.length >= 2 || entered)) {
        this.lastTravel = { end, measuredAt: evidenceAt, mode, epoch: gps?.epoch };
        return mode;
      }
    }

    const travelAt = travelEvidenceAt(fixes, source, end) ?? -Infinity;
    if (travelAt > after) {
      this.lastTravel = { end, measuredAt: travelAt, epoch: gps?.epoch };
      return 'transport';
    }
    return modes.length ? 'unknown' : null;
  }
}

module.exports = {
  MovementProfile, MOVEMENT_ALGORITHM, CONNECTION_MS
};
