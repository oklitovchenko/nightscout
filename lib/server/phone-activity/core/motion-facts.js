'use strict';

const MOTION_HISTORY_MS = 3 * 3_600_000;
const MOTION_HISTORY_LIMIT = 600;
const GPS_EVIDENCE_MAX_AGE_MS = 30_000;

/** Original facts only; no WebView, source-client, UI or SDK dependencies. */

/** Only these fixes can enter timestamp grouping for motion evidence. */
function isMotionEvidenceFix(fix) {
  return (
    Number.isSafeInteger(fix.measuredAt) &&
    Number.isFinite(fix.accuracyM) &&
    fix.accuracyM >= 0
  );
}

module.exports = {
  MOTION_HISTORY_MS,
  MOTION_HISTORY_LIMIT,
  GPS_EVIDENCE_MAX_AGE_MS,
  isMotionEvidenceFix,
};
