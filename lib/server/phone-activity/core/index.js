'use strict';

const {
  ActivityClassifier,
  ACTIVITY_ALGORITHM,
  ACTIVITY_BASELINE,
  unclassifiedActivitySlot,
} = require('./activity-classifier');
const { travelEvidenceAt } = require('./travel-evidence');
const {
  isMotionEvidenceFix,
  MOTION_HISTORY_MS,
  MOTION_HISTORY_LIMIT,
} = require('./motion-facts');

const {
  analyseCurrentActivity,
  normalizeCurrentFacts,
  CURRENT_ACTIVITY_POLICY,
} = require('./current');
const {
  RetrospectiveActivity,
  RETROSPECTIVE_ACTIVITY_POLICY,
} = require('./retrospective');
const { factKey } = require('./fact-key');

module.exports = {
  ActivityClassifier,
  ACTIVITY_ALGORITHM,
  ACTIVITY_BASELINE,
  unclassifiedActivitySlot,
  travelEvidenceAt,
  isMotionEvidenceFix,
  MOTION_HISTORY_MS,
  MOTION_HISTORY_LIMIT,
  analyseCurrentActivity,
  normalizeCurrentFacts,
  CURRENT_ACTIVITY_POLICY,
  RetrospectiveActivity,
  RETROSPECTIVE_ACTIVITY_POLICY,
  factKey,
};
