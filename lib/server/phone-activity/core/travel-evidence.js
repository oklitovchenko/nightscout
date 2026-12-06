'use strict';

const { MotionEvidenceIndex } = require('./motion-evidence');

const indexes = new WeakMap();

const VEHICLE_GPS_MAX_AGE_MS = 75_000;

function motionEpochAt(fixes, source, slotEnd) {
  if (source === null) return null;
  let devices = indexes.get(fixes);
  if (!devices) indexes.set(fixes, (devices = new Map()));
  let indexesByEpoch = devices.get(source);
  if (!indexesByEpoch) {
    const epochs = new Map();
    for (const fix of fixes) {
      if (fix.device !== source) continue;
      const start = fix.continuity ?? -Infinity;
      if (!epochs.has(start)) epochs.set(start, []);
      epochs.get(start).push(fix);
    }
    indexesByEpoch = [...epochs].sort(([a], [b]) => b - a)
      .map(([start, points]) => [start, new MotionEvidenceIndex(points)]);
    devices.set(source, indexesByEpoch);
  }
  return indexesByEpoch.find(([start]) => start < slotEnd) ?? null;
}

/** Keep history separate from causal decision windows and current expiry. */
function travelEvidenceAt(fixes, source, slotEnd) {
  const epoch = motionEpochAt(fixes, source, slotEnd);
  return epoch ? epoch[1].at(slotEnd) : null;
}

function currentVehicleMotionAt(fixes, source, slotEnd, stopSince) {
  const epoch = motionEpochAt(fixes, source, slotEnd);
  return epoch && {
    epoch: epoch[0], ...epoch[1].vehicleContext(slotEnd, stopSince)
  };
}

function cyclingEvidenceAt(fixes, source, slotEnd, after) {
  const epoch = motionEpochAt(fixes, source, slotEnd);
  return epoch ? epoch[1].cyclingAt(slotEnd, after) : -Infinity;
}

module.exports = {
  currentVehicleMotionAt,
  cyclingEvidenceAt,
  travelEvidenceAt,
  VEHICLE_GPS_MAX_AGE_MS,
};
