'use strict';

const { MotionEvidenceIndex } = require('./motion-evidence');

const indexes = new WeakMap();

/** Keep history separate from causal decision windows and current expiry. */
function travelEvidenceAt(fixes, source, slotEnd) {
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
  const epoch = indexesByEpoch.find(([start]) => start < slotEnd);
  return epoch ? epoch[1].at(slotEnd) : null;
}

module.exports = {
  travelEvidenceAt,
};
