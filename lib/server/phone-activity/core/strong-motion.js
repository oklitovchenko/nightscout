'use strict';

const { ACTIVITY_BASELINE } = require('./activity-classifier');

const STRONG_MOTION_SLOTS = 4;

/** Strong phone movement can be supported without identifying gait. */
function strongMotion(recent) {
  if (recent.length !== STRONG_MOTION_SLOTS) return false;
  const { slot: anchor } = recent.at(-1);
  if (anchor.context !== 'unknown' ||
      !['unresolved_motion', 'raw_required'].includes(anchor.reason)) {
    return false;
  }

  const usable = ({ raw, slot }) => {
    const features = raw.accelerometer?.features;
    return raw.quality === 'complete' && raw.measuredAt !== undefined &&
      raw.accelerometer?.coverageRatio >= ACTIVITY_BASELINE.minimumCoverage &&
      raw.nativeDroppedCount === 0 && slot.reason !== 'conflict' &&
      slot.context !== 'transport' &&
      features?.magnitudeMeanMps2 >= ACTIVITY_BASELINE.minimumMagnitude &&
      features.magnitudeMeanMps2 <= 30;
  };
  const strong = ({ raw }) => raw.accelerometer.features.centeredRmsMps2 > 2;
  return recent.every((row, index) => usable(row) &&
    (!index || recent[index - 1].raw.end === row.raw.start)) &&
    strong(recent.at(-1)) && recent.filter(strong).length >= 3;
}

module.exports = { strongMotion, STRONG_MOTION_SLOTS };
